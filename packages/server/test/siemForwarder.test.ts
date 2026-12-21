import assert from 'node:assert/strict';
import { describe, it, before, after, afterEach } from 'node:test';
import dgram from 'dgram';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import tls from 'tls';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gatwy-siem-test-'));
process.env.DATA_DIR = dataDir;
process.env.JWT_SECRET = 'siem-test-secret';

const { initDb, closeDb } = await import('../src/db/index.js');
const { execute } = await import('../src/db/helpers.js');
const { initJwt, signToken } = await import('../src/services/jwt.js');
const { logAudit } = await import('../src/services/audit.js');
const { ensureTlsCerts } = await import('../src/services/tls.js');
const siem = await import('../src/services/siemForwarder.js');
const { default: settingsRouter } = await import('../src/routes/settings.js');
const { default: express } = await import('express');

let server: Server;
let baseUrl: string;
let adminToken: string;
let userToken: string;

before(async () => {
  await initDb();
  initJwt();
  execute(`INSERT INTO users (id, username, password_hash, display_name, role) VALUES ('u-admin', 'alice', 'x', 'Alice', 'admin')`);
  execute(`INSERT INTO users (id, username, password_hash, display_name, role) VALUES ('u-user', 'bob', 'x', 'Bob', 'user')`);
  adminToken = signToken({ userId: 'u-admin', username: 'alice', role: 'admin' });
  userToken = signToken({ userId: 'u-user', username: 'bob', role: 'user' });

  const app = express();
  app.use(express.json());
  app.use('/api/v1/settings', settingsRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, resolve); });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/settings`;
});

after(() => new Promise<void>((resolve) => server.close(() => {
  siem.saveSiemConfig({ ...siem.loadSiemConfig(), enabled: false });
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
  resolve();
})));

const baseConfig = {
  enabled: true, host: '127.0.0.1', port: 514, transport: 'udp' as const, facility: 16,
  hostname: 'gatwy-test', tlsRejectUnauthorized: true, tlsCa: '',
};

/** Waits until `check` returns a value, polling briefly. */
async function waitFor<T>(check: () => T | undefined, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error('Timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Splits an RFC 6587 octet-counted stream into messages. */
function unframe(data: Buffer): string[] {
  const out: string[] = [];
  let pos = 0;
  while (pos < data.length) {
    const space = data.indexOf(0x20, pos);
    if (space === -1) break;
    const len = Number(data.subarray(pos, space).toString('ascii'));
    if (space + 1 + len > data.length) break;
    out.push(data.subarray(space + 1, space + 1 + len).toString('utf8'));
    pos = space + 1 + len;
  }
  return out;
}

function jsonBody(message: string): Record<string, unknown> {
  return JSON.parse(message.slice(message.indexOf('﻿') + 1)) as Record<string, unknown>;
}

describe('syslog formatting', () => {
  it('builds an RFC 5424 message with structured data and a JSON body', () => {
    const msg = siem.formatSyslogMessage({
      event: { userId: 'u1', eventType: 'auth.login_failed', target: 'web "1"', ipAddress: '10.0.0.5', details: { reason: 'bad password' } },
      username: 'ali]ce',
      timestamp: new Date('2026-12-12T10:00:00.000Z'),
      facility: 16,
      hostname: 'gw host',
      pid: 42,
    });
    // local0 (16) * 8 + warning (4) = 132
    assert.equal(
      msg.slice(0, msg.indexOf('﻿')),
      '<132>1 2026-12-12T10:00:00.000Z gwhost gatwy 42 auth.login_failed '
        + '[gatwy@32473 event="auth.login_failed" user="ali\\]ce" userId="u1" target="web \\"1\\"" ip="10.0.0.5"] ',
    );
    assert.deepEqual(jsonBody(msg).details, { reason: 'bad password' });
    assert.equal(jsonBody(msg).username, 'ali]ce');
  });

  it('maps event types to severities', () => {
    assert.equal(siem.severityFor('db.quarantined'), 3);
    assert.equal(siem.severityFor('security.ip_blocked'), 4);
    assert.equal(siem.severityFor('session.moonlight.denied'), 4);
    assert.equal(siem.severityFor('user.created'), 5);
    assert.equal(siem.severityFor('auth.password_changed'), 5);
    assert.equal(siem.severityFor('session.ssh.connect'), 6);
  });

  it('frames with octet counting and truncates datagrams on a character boundary', () => {
    assert.equal(siem.frameOctetCounted('hé').toString('utf8'), '3 hé');
    assert.equal(siem.truncateUtf8('aé', 2).toString('utf8'), 'a');
    assert.equal(siem.truncateUtf8('abc', 10).toString('utf8'), 'abc');
  });

  it('validates settings', () => {
    assert.equal(siem.validateSiemConfig(baseConfig), null);
    assert.match(siem.validateSiemConfig({ ...baseConfig, host: '' })!, /Host is required/);
    assert.equal(siem.validateSiemConfig({ ...baseConfig, host: '', enabled: false }), null);
    assert.match(siem.validateSiemConfig({ ...baseConfig, host: 'a b' })!, /hostname or IP/);
    assert.match(siem.validateSiemConfig({ ...baseConfig, port: 70000 })!, /Port/);
    assert.match(siem.validateSiemConfig({ ...baseConfig, transport: 'http' as never })!, /Transport/);
    assert.match(siem.validateSiemConfig({ ...baseConfig, facility: 3 })!, /facility/);
    assert.match(siem.validateSiemConfig({ ...baseConfig, tlsCa: 'nope' })!, /PEM/);
    assert.match(siem.validateSiemConfig({ ...baseConfig, tlsCa: '-----BEGIN CERTIFICATE----------END CERTIFICATE-----' })!, /PEM/);
    assert.match(siem.validateSiemConfig({ ...baseConfig, tlsCa: '-----END CERTIFICATE-----\nx\n-----BEGIN CERTIFICATE-----' })!, /PEM/);
    assert.equal(siem.validateSiemConfig({ ...baseConfig, tlsCa: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n' }), null);
  });

  it('rejects an oversized CA certificate quickly, before checking its PEM markers', () => {
    const started = Date.now();
    const result = siem.validateSiemConfig({ ...baseConfig, tlsCa: '-----BEGIN CERTIFICATE-----'.repeat(50_000) });
    assert.match(result!, /too large/);
    assert.ok(Date.now() - started < 1000);
  });
});

describe('forwarding audit events', () => {
  afterEach(() => siem.saveSiemConfig({ ...baseConfig, enabled: false }));

  it('does nothing while disabled', () => {
    siem.saveSiemConfig({ ...baseConfig, enabled: false });
    const before = siem.getSiemStatus().sent;
    logAudit({ userId: 'u-admin', eventType: 'auth.logout' });
    assert.equal(siem.getSiemStatus().sent, before);
  });

  it('sends each event as a UDP datagram', async () => {
    const socket = dgram.createSocket('udp4');
    const received: string[] = [];
    socket.on('message', (m) => received.push(m.toString('utf8')));
    await new Promise<void>((r) => socket.bind(0, '127.0.0.1', r));
    try {
      siem.saveSiemConfig({ ...baseConfig, port: (socket.address() as AddressInfo).port });
      logAudit({ userId: 'u-admin', eventType: 'auth.login_success', ipAddress: '::ffff:10.1.2.3' });
      const msg = await waitFor(() => received[0]);
      assert.match(msg, /^<134>1 \S+ gatwy-test gatwy \d+ auth\.login_success \[gatwy@32473 event="auth\.login_success" user="alice" userId="u-admin" ip="10\.1\.2\.3"\]/);
      assert.equal(jsonBody(msg).username, 'alice');
    } finally {
      socket.close();
    }
  });

  it('sends octet-counted messages over TCP and queues them while the collector is down', async () => {
    const chunks: Buffer[] = [];
    const sockets = new Set<net.Socket>();
    const collector = net.createServer((sock) => { sockets.add(sock); sock.on('data', (d) => chunks.push(d)); });
    await new Promise<void>((r) => collector.listen(0, '127.0.0.1', r));
    const port = (collector.address() as AddressInfo).port;
    try {
      siem.saveSiemConfig({ ...baseConfig, transport: 'tcp', port });
      logAudit({ userId: 'u-admin', eventType: 'user.created', target: 'carol' });
      logAudit({ userId: 'u-admin', eventType: 'user.deleted', target: 'carol' });
      const messages = await waitFor(() => {
        const m = unframe(Buffer.concat(chunks));
        return m.length >= 2 ? m : undefined;
      });
      assert.deepEqual(messages.map((m) => jsonBody(m).eventType), ['user.created', 'user.deleted']);
      assert.equal(siem.getSiemStatus().connected, true);
    } finally {
      // Dropping the connection also exercises the forwarder's reconnect path.
      await new Promise<void>((r) => { collector.close(() => r()); for (const sock of sockets) sock.destroy(); });
    }

    // Nothing listens on a fresh port: events wait in the queue instead of being lost.
    const previousError = siem.getSiemStatus().lastErrorAt;
    siem.saveSiemConfig({ ...baseConfig, transport: 'tcp', port });
    logAudit({ userId: 'u-admin', eventType: 'role.updated' });
    await waitFor(() => (siem.getSiemStatus().lastErrorAt !== previousError ? true : undefined));
    assert.equal(siem.getSiemStatus().queued, 1);
  });

  it('refuses SIEM settings through the generic settings PUT', async () => {
    const res = await fetch(baseUrl, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ 'siem.enabled': 'true', 'siem.host': 'evil host' }),
    });
    assert.equal(res.status, 200);
    assert.equal(siem.loadSiemConfig().host, '127.0.0.1');
  });
});

describe('SIEM settings routes', () => {
  const call = (method: string, pathName: string, body?: unknown, token = adminToken) => fetch(`${baseUrl}${pathName}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  it('requires settings.manage', async () => {
    assert.equal((await call('GET', '/siem', undefined, userToken)).status, 403);
    assert.equal((await call('PUT', '/siem', baseConfig, userToken)).status, 403);
    assert.equal((await call('POST', '/siem/test', baseConfig, userToken)).status, 403);
  });

  it('validates, saves and audits the settings', async () => {
    assert.equal((await call('PUT', '/siem', { ...baseConfig, port: 0 })).status, 400);
    const res = await call('PUT', '/siem', { ...baseConfig, enabled: false, host: 'siem.example.net', port: '6514', transport: 'tls' });
    assert.equal(res.status, 200);
    const body = await res.json() as { config: { host: string; port: number; transport: string } };
    assert.deepEqual([body.config.host, body.config.port, body.config.transport], ['siem.example.net', 6514, 'tls']);
    const got = await (await call('GET', '/siem')).json() as { config: { host: string }; facilities: number[] };
    assert.equal(got.config.host, 'siem.example.net');
    assert.ok(got.facilities.includes(16));
  });

  it('sends a TLS test message and reports certificate failures', async () => {
    const { cert, key } = ensureTlsCerts();
    const chunks: Buffer[] = [];
    const collector = tls.createServer({ cert, key }, (sock) => sock.on('data', (d) => chunks.push(d)));
    collector.on('tlsClientError', () => { /* expected for the verifying attempt */ });
    await new Promise<void>((r) => collector.listen(0, '127.0.0.1', r));
    const port = (collector.address() as AddressInfo).port;
    try {
      const strict = await call('POST', '/siem/test', { ...baseConfig, transport: 'tls', port });
      assert.equal(strict.status, 502);

      const relaxed = await call('POST', '/siem/test', { ...baseConfig, transport: 'tls', port, tlsRejectUnauthorized: false });
      assert.equal(relaxed.status, 200);
      const [msg] = await waitFor(() => {
        const m = unframe(Buffer.concat(chunks));
        return m.length ? m : undefined;
      });
      assert.equal(jsonBody(msg).eventType, 'siem.test');
      assert.equal(jsonBody(msg).username, 'alice');
    } finally {
      await new Promise<void>((r) => collector.close(() => r()));
    }
  });
});
