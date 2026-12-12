import { describe, it, after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { bodyTimeout, clearBodyTimeout } from '../src/middleware/bodyTimeout.js';

const TIMEOUT = 150;

// Sends headers plus a partial body, never completes it, and resolves with whatever the server
// wrote back once it closes the connection (or after `waitMs`).
function trickle(port: number, path: string, waitMs: number): Promise<{ data: string; closed: boolean }> {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1');
    let data = '';
    let done = false;
    const finish = (closed: boolean) => { if (done) return; done = true; sock.destroy(); resolve({ data, closed }); };
    sock.on('data', (c) => { data += c.toString(); });
    sock.on('close', () => finish(true));
    sock.on('error', () => finish(true));
    sock.on('connect', () => {
      sock.write(`POST ${path} HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\nContent-Length: 1000\r\n\r\nabc`);
    });
    setTimeout(() => finish(false), waitMs);
  });
}

describe('bodyTimeout', () => {
  let server: http.Server;
  let port: number;

  before(async () => {
    const app = express();
    app.use(bodyTimeout(TIMEOUT));
    // Reads the body but never gets all of it.
    app.post('/read', (req, res) => { req.on('data', () => {}); req.on('end', () => res.json({ ok: true })); });
    // Answers without reading the body: Node keeps draining it afterwards.
    app.post('/ignore', (_req, res) => { res.json({ ok: true }); });
    // Lifts the deadline (as the authorised SFTP upload route does).
    app.post('/exempt', (req, res) => { clearBodyTimeout(req); req.on('data', () => {}); req.on('end', () => res.json({ ok: true })); });
    app.post('/complete', express.json(), (_req, res) => { res.json({ ok: true }); });
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });

  after(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));

  it('answers 408 and closes the connection when the body is not received in time', async () => {
    const { data, closed } = await trickle(port, '/read', TIMEOUT * 10);
    assert.equal(closed, true);
    assert.match(data, /^HTTP\/1\.1 408/);
  });

  it('closes the connection after the response when an unread body is still trickling in', async () => {
    const { data, closed } = await trickle(port, '/ignore', TIMEOUT * 10);
    assert.equal(closed, true);
    assert.match(data, /^HTTP\/1\.1 200/);
  });

  it('does not apply once a route lifts it with clearBodyTimeout', async () => {
    const { closed } = await trickle(port, '/exempt', TIMEOUT * 4);
    assert.equal(closed, false);
  });

  it('leaves a complete request alone', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/complete`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}',
    });
    assert.equal(res.status, 200);
    await new Promise((r) => setTimeout(r, TIMEOUT * 2));
    const again = await fetch(`http://127.0.0.1:${port}/complete`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":2}',
    });
    assert.equal(again.status, 200);
  });
});
