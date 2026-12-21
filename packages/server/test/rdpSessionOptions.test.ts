import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Server } from 'http';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gatwy-rdp-options-test-'));
process.env.DATA_DIR = dataDir;
process.env.JWT_SECRET = 'rdp-session-options-test-secret';

const { initDb, closeDb } = await import('../src/db/index.js');
const { execute } = await import('../src/db/helpers.js');
const { initJwt, signToken } = await import('../src/services/jwt.js');
const { default: connectionsRouter } = await import('../src/routes/connections.js');
const { default: express } = await import('express');

const USER = 'u-rdp-options';
let server: Server;
let baseUrl: string;
let token: string;

async function call(method: string, url: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${url}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json() as Record<string, unknown> };
}

before(async () => {
  await initDb();
  initJwt();
  execute(
    `INSERT INTO users (id, username, password_hash, display_name, role) VALUES (?, ?, ?, ?, ?)`,
    [USER, 'rdp-options-user', 'x', 'RDP Options User', 'admin'],
  );
  const add = (id: string, protocol: string, extra: unknown) => execute(
    `INSERT INTO connections (id, user_id, name, protocol, host, port, username, sort_order, shared, extra_config_json)
     VALUES (?, ?, ?, ?, 'host.example', 3389, 'me', 0, 0, ?)`,
    [id, USER, id, protocol, extra === null ? null : JSON.stringify(extra)],
  );
  add('rdp-default', 'rdp', null);
  add('rdp-no-h264', 'rdp', { h264: false, unrelated: 'secret' });
  add('ssh-conn', 'ssh', { h264: false });
  add('rdp-drive', 'rdp', { driveRedirection: true });

  token = signToken({ userId: USER, username: 'rdp-options-user', role: 'admin' });
  const app = express();
  app.use(express.json());
  app.use('/api/v1/connections', connectionsRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, resolve); });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  baseUrl = `http://127.0.0.1:${port}/api/v1/connections`;
});

after(() => new Promise<void>((resolve) => server.close(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
  resolve();
})));

describe('GET /:id/session — RDP options', () => {
  it('returns defaults for an RDP connection without stored options', async () => {
    const { json } = await call('GET', '/rdp-default/session');
    assert.deepEqual(json.rdpOptions, { h264: true, performanceFlags: 0x86, monitors: 1, drive: false, keyboardLayout: 0, audio: true, hiDpi: false });
  });

  it('returns only the validated fields', async () => {
    const { json } = await call('GET', '/rdp-no-h264/session');
    assert.deepEqual(json.rdpOptions, { h264: false, performanceFlags: 0x86, monitors: 1, drive: false, keyboardLayout: 0, audio: true, hiDpi: false });
    assert.equal(JSON.stringify(json).includes('secret'), false);
  });

  it('never returns RDP options for other protocols', async () => {
    const { json } = await call('GET', '/ssh-conn/session');
    assert.equal('rdpOptions' in json, false);
  });
});

describe('GET /:id/session — drive redirection kill switch', () => {
  it('enables the drive when the connection asks and the admin allows it (the default)', async () => {
    const { json } = await call('GET', '/rdp-drive/session');
    assert.equal((json.rdpOptions as { drive: boolean }).drive, true);
  });

  it('disables the drive when the admin turns redirection off', async () => {
    execute(`INSERT OR REPLACE INTO settings (key, value) VALUES ('rdp.drive_redirection_enabled', 'false')`);
    try {
      const { json } = await call('GET', '/rdp-drive/session');
      assert.equal((json.rdpOptions as { drive: boolean }).drive, false);
    } finally {
      execute(`DELETE FROM settings WHERE key = 'rdp.drive_redirection_enabled'`);
    }
  });
});

describe('PUT /:id — RDP option validation', () => {
  it('rejects a malformed option', async () => {
    const { status } = await call('PUT', '/rdp-default', { extraConfig: { h264: 'yes' } });
    assert.equal(status, 400);
  });

  it('stores a valid option', async () => {
    const { status } = await call('PUT', '/rdp-default', { extraConfig: { h264: false } });
    assert.equal(status, 200);
    const { json } = await call('GET', '/rdp-default/session');
    assert.deepEqual(json.rdpOptions, { h264: false, performanceFlags: 0x86, monitors: 1, drive: false, keyboardLayout: 0, audio: true, hiDpi: false });
  });
});
