import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Server } from 'http';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gatwy-command-search-test-'));
process.env.DATA_DIR = dataDir;
process.env.JWT_SECRET = 'command-search-test-secret';

const { initDb, closeDb } = await import('../src/db/index.js');
const { execute } = await import('../src/db/helpers.js');
const { initJwt, signToken } = await import('../src/services/jwt.js');
const { default: sessionsRouter } = await import('../src/routes/sessions.js');
const { default: express } = await import('express');

let server: Server;
let baseUrl: string;
let aliceToken: string;
let adminToken: string;
const castPath = path.join(dataDir, 'alice.cast');

before(async () => {
  await initDb();
  initJwt();

  for (const [id, role] of [['u-alice', 'user'], ['u-bob', 'user'], ['u-admin', 'admin']] as const) {
    execute(`INSERT INTO users (id, username, password_hash, display_name, role) VALUES (?, ?, ?, ?, ?)`, [id, id, 'x', id, role]);
  }
  aliceToken = signToken({ userId: 'u-alice', username: 'u-alice', role: 'user' });
  adminToken = signToken({ userId: 'u-admin', username: 'u-admin', role: 'admin' });

  execute(`INSERT INTO connections (id, user_id, name, protocol, host, port) VALUES ('c-a', 'u-alice', 'alice-box', 'ssh', 'a', 22)`);
  execute(`INSERT INTO connections (id, user_id, name, protocol, host, port) VALUES ('c-b', 'u-bob', 'bob-box', 'telnet', 'b', 23)`);
  fs.writeFileSync(castPath, '{}\n');
  execute(`INSERT INTO sessions (id, user_id, connection_id, protocol, started_at, recording_path) VALUES ('s-a', 'u-alice', 'c-a', 'ssh', '2026-12-01 10:00:00', ?)`, [castPath]);
  execute(`INSERT INTO sessions (id, user_id, connection_id, protocol, started_at, recording_path) VALUES ('s-b', 'u-bob', 'c-b', 'telnet', '2026-12-05 10:00:00', NULL)`);
  const cmd = (id: string, session: string, ts: string, elapsed: number, command: string) =>
    execute(`INSERT INTO ssh_commands (id, session_id, timestamp, elapsed, command) VALUES (?, ?, ?, ?, ?)`, [id, session, ts, elapsed, command]);
  cmd('k1', 's-a', '2026-12-01 10:00:05', 5, 'sudo rm -rf /tmp/build');
  cmd('k2', 's-a', '2026-12-01 10:00:09', 9, 'ls -la');
  cmd('k3', 's-a', '2026-12-01 10:00:12', 12, 'echo 100%_done');
  cmd('k4', 's-b', '2026-12-05 10:00:03', 3, 'RM -RF /var/cache');

  const app = express();
  app.use(express.json());
  app.use('/api/v1/sessions', sessionsRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, resolve); });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}/api/v1/sessions/commands/search`;
});

after(() => new Promise<void>((resolve) => server.close(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
  resolve();
})));

interface Result { id: string; sessionId: string; elapsed: number; command: string; connectionName: string; username: string; hasRecording: boolean }

async function search(params: Record<string, string>, token = aliceToken) {
  const res = await fetch(`${baseUrl}?${new URLSearchParams(params)}`, { headers: { Authorization: `Bearer ${token}` } });
  const body = await res.json() as { results?: Result[]; truncated?: boolean; error?: string };
  return { status: res.status, body };
}

describe('GET /sessions/commands/search', () => {
  it('requires search text', async () => {
    assert.equal((await search({ q: '  ' })).status, 400);
  });

  it('limits a regular user to their own sessions', async () => {
    const { status, body } = await search({ q: 'rm -rf' });
    assert.equal(status, 200);
    assert.deepEqual(body.results!.map((r) => r.id), ['k1']);
    const [hit] = body.results!;
    assert.equal(hit.sessionId, 's-a');
    assert.equal(hit.elapsed, 5);
    assert.equal(hit.connectionName, 'alice-box');
    assert.equal(hit.hasRecording, true);
    assert.equal(body.truncated, false);
  });

  it('lets sessions.view_any search everyone, case-insensitively, newest first', async () => {
    const { body } = await search({ q: 'rm -rf' }, adminToken);
    assert.deepEqual(body.results!.map((r) => r.id), ['k4', 'k1']);
    assert.equal(body.results![0].hasRecording, false);
  });

  it('matches % and _ literally', async () => {
    assert.deepEqual((await search({ q: '100%_' })).body.results!.map((r) => r.id), ['k3']);
    assert.deepEqual((await search({ q: '%' })).body.results!.map((r) => r.id), ['k3']);
  });

  it('filters by protocol, user and date', async () => {
    assert.deepEqual((await search({ q: 'rm', protocol: 'telnet' }, adminToken)).body.results!.map((r) => r.id), ['k4']);
    assert.deepEqual((await search({ q: 'rm', username: 'u-alice' }, adminToken)).body.results!.map((r) => r.id), ['k1']);
    assert.deepEqual((await search({ q: 'rm', from: '2026-12-02' }, adminToken)).body.results!.map((r) => r.id), ['k4']);
    assert.deepEqual((await search({ q: 'rm', to: '2026-12-01' }, adminToken)).body.results!.map((r) => r.id), ['k1']);
    assert.equal((await search({ q: 'rm', from: '12/01/2026' }, adminToken)).status, 400);
  });

  it('ignores the user filter for a regular user', async () => {
    assert.deepEqual((await search({ q: 'rm', username: 'u-bob' })).body.results!.map((r) => r.id), ['k1']);
  });
});
