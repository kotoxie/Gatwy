import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gatwy-whats-new-test-'));
process.env.DATA_DIR = dataDir;
process.env.JWT_SECRET = 'whats-new-test-secret';

const { initDb, closeDb } = await import('../src/db/index.js');
const { execute, queryOne } = await import('../src/db/helpers.js');
const { initJwt, signToken } = await import('../src/services/jwt.js');
const { setSetting } = await import('../src/services/settings.js');
const { CURRENT_VERSION } = await import('../src/routes/version.js');
const { default: whatsNewRouter } = await import('../src/routes/whatsNew.js');
const { default: express } = await import('express');

let server: Server;
let baseUrl: string;
const token = (id: string) => signToken({ userId: id, username: id, role: 'user' });

before(async () => {
  await initDb();
  initJwt();
  const app = express();
  app.use(express.json());
  app.use('/api/v1/whats-new', whatsNewRouter);
  await new Promise<void>((resolve) => { server = app.listen(0, resolve); });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/whats-new`;
});

after(() => new Promise<void>((resolve) => server.close(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
  resolve();
})));

const get = async (id: string) => {
  const res = await fetch(baseUrl, { headers: { Authorization: `Bearer ${token(id)}` } });
  return { status: res.status, body: await res.json() as { version: string; seenVersion: string; enabled: boolean } };
};
const seen = (id: string) => queryOne<{ v: string | null }>('SELECT whats_new_seen_version AS v FROM users WHERE id = ?', [id])?.v;

describe('What\'s New', () => {
  it('requires a login', async () => {
    assert.equal((await fetch(baseUrl)).status, 401);
  });

  it('shows the dialog to a user from before the upgrade until they close it', async () => {
    execute(`INSERT INTO users (id, username, password_hash, display_name, whats_new_seen_version) VALUES ('u-old', 'old', 'x', 'Old', '')`);
    const first = await get('u-old');
    assert.deepEqual(first.body, { version: CURRENT_VERSION, seenVersion: '', enabled: true });

    const res = await fetch(`${baseUrl}/seen`, { method: 'POST', headers: { Authorization: `Bearer ${token('u-old')}` } });
    assert.equal(res.status, 200);
    assert.equal((await get('u-old')).body.seenVersion, CURRENT_VERSION);
  });

  it('treats a user created after the upgrade as having seen this version', async () => {
    execute(`INSERT INTO users (id, username, password_hash, display_name) VALUES ('u-new', 'new', 'x', 'New')`);
    assert.equal(seen('u-new'), null);
    assert.equal((await get('u-new')).body.seenVersion, CURRENT_VERSION);
    assert.equal(seen('u-new'), CURRENT_VERSION);
  });

  it('reports the admin switch', async () => {
    setSetting('version.whats_new_enabled', 'false');
    assert.equal((await get('u-old')).body.enabled, false);
    setSetting('version.whats_new_enabled', 'true');
  });
});
