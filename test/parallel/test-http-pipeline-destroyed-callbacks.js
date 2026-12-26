'use strict';

const common = require('../common');
const assert = require('assert');
const http = require('http');
const net = require('net');

// A destroyed response must not take over a socket already in use.
{
  const owner = new http.ServerResponse({ method: 'GET' });
  const socket = new net.Socket();
  owner.assignSocket(socket);
  const other = new http.ServerResponse({ method: 'GET' });
  other.destroy();
  assert.throws(() => other.assignSocket(socket), { code: 'ERR_HTTP_SOCKET_ASSIGNED' });
  assert.strictEqual(socket.destroyed, false);
  socket.destroy();
}

// Calling end after destruction must not buffer another write.
{
  const res = new http.ServerResponse({ method: 'GET' });
  res.destroy();
  res.end('ignored', common.mustCall((err) => {
    assert.strictEqual(err.code, 'ERR_STREAM_DESTROYED');
    assert.strictEqual(res.writableLength, 0);
  }));
}

// Callbacks on the destroyed response and the ones behind it must all fail.
// The client is still sending the last request when the first response ends.
const body = 'a'.repeat(256 * 1024);
const failure = new Error('destroyed while queued');
let first;
const server = http.createServer(common.mustCall((req, res) => {
  if (req.url === '/1') {
    first = res;
    return;
  }
  assert.strictEqual(res.socket, null);
  res.on('finish', common.mustNotCall());
  res.on('close', common.mustCall(() => {
    assert.strictEqual(res.writableLength, 0);
  }));
  if (req.url === '/2') {
    const onError = common.mustCall((err) => assert.strictEqual(err, failure), 2);
    res.write('second', onError);
    res.end(onError);
    res.destroy(failure);
  } else {
    res.end('third', common.mustCall((err) => {
      assert.strictEqual(err.code, 'ECONNRESET');
    }));
    first.end(body, common.mustSucceed());
  }
}, 3));

server.listen(0, common.mustCall(() => {
  const client = net.connect({ port: server.address().port, allowHalfOpen: true });
  server.once('connection', common.mustCall((socket) => {
    const guard = setTimeout(common.mustNotCall('socket did not close'), common.platformTimeout(5000));
    socket.once('close', common.mustCall(() => {
      clearTimeout(guard);
      client.destroy();
    }));
  }));
  let received = '';
  client.setEncoding('latin1');
  client.on('data', (data) => { received += data; });
  client.on('end', common.mustCall(() => {
    assert.strictEqual(received.slice(received.indexOf('\r\n\r\n') + 4), body);
    // Finish the upload but withhold FIN. The server must bound the drain.
    client.write('x');
  }));
  client.on('close', common.mustCall(() => server.close()));
  client.write(
    'GET /1 HTTP/1.1\r\nHost: localhost\r\n\r\n' +
    'GET /2 HTTP/1.1\r\nHost: localhost\r\n\r\n' +
    'POST /3 HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2\r\n\r\nx',
  );
}));

// A pipelined CONNECT can detach the HTTP parser before the first response
// finishes. A later queued response must still be aborted.
{
  let pending;
  const server = http.createServer(common.mustCall((req, res) => {
    if (req.url === '/1') {
      pending = res;
    } else if (req.url === '/2') {
      res.destroy(new Error('aborted'));
    } else {
      res.end('third', common.mustCall((err) => {
        assert.strictEqual(err.code, 'ECONNRESET');
      }));
    }
  }, 3));
  server.on('connect', common.mustCall(() => pending.end('first')));
  server.listen(0, common.mustCall(() => {
    const client = net.connect(server.address().port);
    client.resume();
    client.on('close', common.mustCall(() => server.close()));
    client.write(
      'GET /1 HTTP/1.1\r\nHost: localhost\r\n\r\n' +
      'GET /2 HTTP/1.1\r\nHost: localhost\r\n\r\n' +
      'GET /3 HTTP/1.1\r\nHost: localhost\r\n\r\n' +
      'CONNECT localhost:80 HTTP/1.1\r\nHost: localhost\r\n\r\n',
    );
  }));
}

// An upgrade also detaches the parser. Drain unread bytes, deliver the whole
// first response and close requests left behind after the socket closes.
{
  let pending;
  const server = http.createServer(common.mustCall((req, res) => {
    if (req.url === '/1') {
      pending = res;
    } else {
      req.on('close', common.mustCall());
      res.destroy();
    }
  }, 2));
  server.on('upgrade', common.mustCall(() => pending.end(body)));
  server.listen(0, common.mustCall(() => {
    const client = net.connect({ port: server.address().port, allowHalfOpen: true });
    let received = '';
    client.setEncoding('latin1');
    client.on('data', (data) => { received += data; });
    client.on('end', common.mustCall(() => {
      assert.strictEqual(received.slice(received.indexOf('\r\n\r\n') + 4), body);
      client.end();
    }));
    client.on('close', common.mustCall(() => server.close()));
    client.write(
      'GET /1 HTTP/1.1\r\nHost: localhost\r\n\r\n' +
      'GET /2 HTTP/1.1\r\nHost: localhost\r\n\r\n' +
      'GET /3 HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n' +
      body,
    );
  }));
}
