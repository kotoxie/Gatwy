import assert from 'node:assert/strict';
import { describe, it, before, after } from 'node:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http, { type Server } from 'http';
import { PassThrough, Readable, Writable } from 'stream';
import type { SFTPWrapper } from 'ssh2';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gatwy-sftp-upload-test-'));
process.env.DATA_DIR = dataDir;
process.env.JWT_SECRET = 'sftp-upload-test-secret';
process.env.SFTP_UPLOAD_MAX_BYTES = String(1024 * 1024); // 1 MiB cap for the route tests

const {
  streamUpload, partPath, acquireUploadSlot, UploadTooLargeError, UploadIdleTimeoutError, UploadKeptPartError, UploadFinalizeTimeoutError,
} = await import('../src/services/sftpUpload.js');
const { parseUploadMaxBytes, DEFAULT_SFTP_UPLOAD_MAX_BYTES } = await import('../src/config.js');
const { initDb, closeDb } = await import('../src/db/index.js');
const { execute } = await import('../src/db/helpers.js');
const { initJwt, signToken } = await import('../src/services/jwt.js');
const { initEncryption } = await import('../src/services/encryption.js');
const { default: sftpRouter } = await import('../src/routes/sftp.js');
const { createGlobalJsonParser } = await import('../src/middleware/bodyParsers.js');
const { default: express } = await import('express');
const { default: cookieParser } = await import('cookie-parser');

// ---------------------------------------------------------------------------------------------
// A fake SFTP host that mimics the ssh2 behaviours the upload code depends on:
//  - createWriteStream truncates/creates the file at open (flag 'w'),
//  - 'finish' fires BEFORE the remote CLOSE reply, and 'close' is only emitted when closing succeeds,
//  - destroying the stream (error/abort) never emits 'close',
//  - plain rename refuses to overwrite (SFTP v3), posix-rename is only there if the server has it.
// ---------------------------------------------------------------------------------------------
class FakeHost {
  files = new Map<string, Buffer>();
  events: string[] = [];
  posixRename = true;
  failRename = false;
  failUnlink = false;
  hangUnlink = false; // a dead SSH connection: the callback never fires
  hangRename = false;
  neverClose = false; // the CLOSE reply never arrives
  hangDestroy = false; // destroy() waits for a CLOSE reply that never comes (dead connection)
  closeDelayMs = 5;
  modes = new Map<string, number>();
  failSetstat = false;

  sftp(): SFTPWrapper {
    const host = this;
    const fake = {
      createWriteStream(p: string) {
        host.files.set(p, Buffer.alloc(0));
        const ws = new Writable({
          emitClose: false,
          autoDestroy: false,
          write(chunk: Buffer, _enc, cb) {
            host.files.set(p, Buffer.concat([host.files.get(p) ?? Buffer.alloc(0), chunk]));
            cb();
          },
          final(cb) {
            host.events.push('final');
            cb();
            if (host.neverClose) return;
            setTimeout(() => { host.events.push('close'); ws.emit('close'); }, host.closeDelayMs);
          },
          destroy(err, cb) { host.events.push('destroy'); if (host.hangDestroy) return; cb(err); },
        });
        return ws;
      },
      ext_openssh_rename(a: string, b: string, cb: (e?: Error) => void) {
        if (!host.posixRename) throw new Error('Server does not support this extended request');
        host.events.push('rename');
        if (host.hangRename) return;
        if (host.failRename) { cb(new Error('rename failed')); return; }
        host.files.set(b, host.files.get(a)!);
        host.files.delete(a);
        if (host.modes.has(a)) host.modes.set(b, host.modes.get(a)!);
        cb();
      },
      rename(a: string, b: string, cb: (e?: Error) => void) {
        host.events.push('rename');
        if (host.failRename || host.files.has(b)) { cb(new Error('Failure')); return; }
        host.files.set(b, host.files.get(a)!);
        host.files.delete(a);
        cb();
      },
      unlink(p: string, cb: (e?: Error) => void) {
        if (host.hangUnlink) return;
        if (host.failUnlink) { cb(new Error('unlink failed')); return; }
        if (!host.files.has(p)) { cb(new Error('No such file')); return; }
        host.files.delete(p);
        cb();
      },
      stat(p: string, cb: (e?: Error, s?: object) => void) {
        if (host.files.has(p)) cb(undefined, { mode: host.modes.get(p) }); else cb(new Error('No such file'));
      },
      setstat(p: string, attrs: { mode: number }, cb: (e?: Error) => void) {
        if (host.failSetstat) { cb(new Error('Operation unsupported')); return; }
        host.modes.set(p, attrs.mode);
        cb();
      },
    };
    return fake as unknown as SFTPWrapper;
  }

  partFiles(): string[] {
    return [...this.files.keys()].filter((k) => path.posix.basename(k).includes('.part-'));
  }
}

const chunks = (...parts: string[]) => Readable.from(parts.map((p) => Buffer.from(p)), { objectMode: false });
const OPTS = { maxBytes: 1024 * 1024 };

describe('streamUpload', () => {
  it('writes the exact bytes to the final path and leaves no temporary file', async () => {
    const host = new FakeHost();
    await streamUpload(chunks('hello ', 'streaming ', 'world'), host.sftp(), '/data/file.txt', OPTS);
    assert.equal(host.files.get('/data/file.txt')?.toString(), 'hello streaming world');
    assert.deepEqual(host.partFiles(), []);
  });

  it('handles an empty body', async () => {
    const host = new FakeHost();
    await streamUpload(Readable.from([]), host.sftp(), '/data/empty.txt', OPTS);
    assert.equal(host.files.get('/data/empty.txt')?.length, 0);
  });

  it('reports the bytes received through stats', async () => {
    const host = new FakeHost();
    const stats = { bytes: 0 };
    await streamUpload(chunks('abc', 'defg'), host.sftp(), '/d/f', { ...OPTS, stats });
    assert.equal(stats.bytes, 7);
  });

  it('only resolves after the remote handle is closed (ssh2 emits finish first), and renames after that', async () => {
    const host = new FakeHost();
    host.closeDelayMs = 30;
    await streamUpload(chunks('x'), host.sftp(), '/d/f', OPTS);
    assert.deepEqual(host.events.filter((e) => ['final', 'close', 'rename'].includes(e)), ['final', 'close', 'rename']);
  });

  it('an aborted upload leaves an existing file untouched and removes the temporary file', async () => {
    const host = new FakeHost();
    host.files.set('/d/file.txt', Buffer.from('ORIGINAL'));
    const source = new PassThrough();
    const done = streamUpload(source, host.sftp(), '/d/file.txt', OPTS);
    source.write('partial data');
    await new Promise((r) => setTimeout(r, 10));
    source.destroy(new Error('client went away'));
    await assert.rejects(done, /client went away|premature/i);
    assert.equal(host.files.get('/d/file.txt')?.toString(), 'ORIGINAL');
    assert.deepEqual(host.partFiles(), []);
  });

  it('rejects a body over the cap, keeps the original and cleans up', async () => {
    const host = new FakeHost();
    host.files.set('/d/file.txt', Buffer.from('ORIGINAL'));
    const stats = { bytes: 0 };
    await assert.rejects(
      streamUpload(chunks('123456', '123456', '123456'), host.sftp(), '/d/file.txt', { maxBytes: 10, stats }),
      (e: unknown) => e instanceof UploadTooLargeError,
    );
    assert.ok(stats.bytes > 10);
    assert.equal(host.files.get('/d/file.txt')?.toString(), 'ORIGINAL');
    assert.deepEqual(host.partFiles(), []);
  });

  it('aborts a stalled upload after the idle timeout', async () => {
    const host = new FakeHost();
    const source = new PassThrough();
    source.write('some');
    await assert.rejects(
      streamUpload(source, host.sftp(), '/d/slow.bin', { ...OPTS, idleTimeoutMs: 50 }),
      (e: unknown) => e instanceof UploadIdleTimeoutError,
    );
    assert.deepEqual(host.partFiles(), []);
    assert.equal(host.files.has('/d/slow.bin'), false);
    source.destroy();
  });

  it('does not time out once the body is complete, even if the remote close is slow', async () => {
    const host = new FakeHost();
    host.closeDelayMs = 150;
    await streamUpload(chunks('data'), host.sftp(), '/d/f', { ...OPTS, idleTimeoutMs: 50 });
    assert.equal(host.files.get('/d/f')?.toString(), 'data');
  });

  it('replaces an existing file with posix-rename', async () => {
    const host = new FakeHost();
    host.files.set('/d/f', Buffer.from('old'));
    await streamUpload(chunks('new'), host.sftp(), '/d/f', OPTS);
    assert.equal(host.files.get('/d/f')?.toString(), 'new');
    assert.deepEqual(host.partFiles(), []);
  });

  it('replaces an existing file without posix-rename (unlink + rename fallback)', async () => {
    const host = new FakeHost();
    host.posixRename = false;
    host.files.set('/d/f', Buffer.from('old'));
    await streamUpload(chunks('new'), host.sftp(), '/d/f', OPTS);
    assert.equal(host.files.get('/d/f')?.toString(), 'new');
    assert.deepEqual(host.partFiles(), []);
  });

  it('keeps the uploaded data in the .part file if the replace fails after the old file was removed', async () => {
    const host = new FakeHost();
    host.posixRename = false;
    host.files.set('/d/f', Buffer.from('old'));
    // First plain rename fails because the target exists; the retry after unlink fails too.
    const sftp = host.sftp() as unknown as { rename: (a: string, b: string, cb: (e?: Error) => void) => void };
    const original = sftp.rename.bind(sftp);
    let renames = 0;
    sftp.rename = (a, b, cb) => { renames += 1; if (renames >= 2) { cb(new Error('disk error')); return; } original(a, b, cb); };
    await assert.rejects(
      streamUpload(chunks('new'), sftp as unknown as SFTPWrapper, '/d/f', OPTS),
      (e: unknown) => e instanceof UploadKeptPartError && /\.part-/.test(e.partPath),
    );
    assert.equal(host.partFiles().length, 1);
    assert.equal(host.files.get(host.partFiles()[0])?.toString(), 'new');
  });

  it('ends with the abort reason, not a hang, when the connection is lost mid-upload and the host no longer answers', async () => {
    const host = new FakeHost();
    host.hangUnlink = true; // cleanup on a dead connection never calls back
    const source = new PassThrough();
    source.write('some data');
    const lost = new AbortController();
    const started = Date.now();
    const done = streamUpload(source, host.sftp(), '/d/f', { ...OPTS, signal: lost.signal, cleanupTimeoutMs: 80 });
    await new Promise((r) => setTimeout(r, 30));
    lost.abort(new Error('Connection to the SFTP host was lost'));
    await assert.rejects(done, /Connection to the SFTP host was lost/);
    assert.ok(Date.now() - started < 1500, 'must not wait for the dead host');
    source.destroy();
  });

  it('does not hang when destroying the write stream itself never completes (dead connection)', async () => {
    const host = new FakeHost();
    host.hangUnlink = true;
    host.hangDestroy = true;
    const source = new PassThrough();
    source.write('some data');
    const lost = new AbortController();
    const started = Date.now();
    const done = streamUpload(source, host.sftp(), '/d/f', { ...OPTS, signal: lost.signal, cleanupTimeoutMs: 80 });
    await new Promise((r) => setTimeout(r, 30));
    lost.abort(new Error('Connection to the SFTP host was lost'));
    await assert.rejects(done, /Connection to the SFTP host was lost/);
    assert.ok(Date.now() - started < 1500, 'must not wait for the dead host');
    source.destroy();
  });

  it('an idle timeout on a dead host still ends the upload (destroy of the write stream never completes)', async () => {
    const host = new FakeHost();
    host.hangUnlink = true;
    host.hangDestroy = true;
    const source = new PassThrough();
    source.write('some data'); // then silence
    const started = Date.now();
    await assert.rejects(
      streamUpload(source, host.sftp(), '/d/f', { ...OPTS, idleTimeoutMs: 80, cleanupTimeoutMs: 80 }),
      (e: unknown) => e instanceof UploadIdleTimeoutError,
    );
    assert.ok(Date.now() - started < 1500, 'must not wait for the dead host');
    source.destroy();
  });

  it('a size-cap violation on a dead host still ends the upload', async () => {
    const host = new FakeHost();
    host.hangUnlink = true;
    host.hangDestroy = true;
    await assert.rejects(
      streamUpload(chunks('0123456789'), host.sftp(), '/d/f', { maxBytes: 4, cleanupTimeoutMs: 80 }),
      (e: unknown) => e instanceof UploadTooLargeError,
    );
  });

  it('keeps the permissions of the file it replaces', async () => {
    const host = new FakeHost();
    host.files.set('/d/secret', Buffer.from('old'));
    host.modes.set('/d/secret', 0o100600);
    await streamUpload(chunks('new'), host.sftp(), '/d/secret', OPTS);
    assert.equal(host.files.get('/d/secret')?.toString(), 'new');
    assert.equal(host.modes.get('/d/secret'), 0o600);
  });

  it('still uploads when the host refuses to set the permissions', async () => {
    const host = new FakeHost();
    host.failSetstat = true;
    host.files.set('/d/f', Buffer.from('old'));
    host.modes.set('/d/f', 0o100755);
    await streamUpload(chunks('new'), host.sftp(), '/d/f', OPTS);
    assert.equal(host.files.get('/d/f')?.toString(), 'new');
  });

  it('an already-aborted signal fails right away', async () => {
    const host = new FakeHost();
    const lost = new AbortController();
    lost.abort(new Error('gone'));
    await assert.rejects(streamUpload(chunks('x'), host.sftp(), '/d/f', { ...OPTS, signal: lost.signal }), /gone/);
    assert.deepEqual(host.partFiles(), []);
  });

  it('gives up when the host never confirms the close, and removes the temporary file', async () => {
    const host = new FakeHost();
    host.neverClose = true;
    host.files.set('/d/f', Buffer.from('ORIGINAL'));
    await assert.rejects(
      streamUpload(chunks('data'), host.sftp(), '/d/f', { ...OPTS, finalizeTimeoutMs: 60 }),
      (e: unknown) => e instanceof UploadFinalizeTimeoutError,
    );
    assert.equal(host.files.get('/d/f')?.toString(), 'ORIGINAL');
    assert.deepEqual(host.partFiles(), []);
  });

  it('if cut off during the final rename the temporary file is kept (it may hold the only copy)', async () => {
    const host = new FakeHost();
    host.hangRename = true;
    host.files.set('/d/f', Buffer.from('ORIGINAL'));
    await assert.rejects(
      streamUpload(chunks('new data'), host.sftp(), '/d/f', { ...OPTS, finalizeTimeoutMs: 60 }),
      (e: unknown) => e instanceof UploadFinalizeTimeoutError,
    );
    assert.equal(host.partFiles().length, 1);
    assert.equal(host.files.get(host.partFiles()[0])?.toString(), 'new data');
  });

  it('keeps the original error when removing the temporary file also fails', async () => {
    const host = new FakeHost();
    host.failUnlink = true;
    await assert.rejects(
      streamUpload(chunks('1234567890', '1234567890'), host.sftp(), '/d/f', { maxBytes: 10 }),
      (e: unknown) => e instanceof UploadTooLargeError,
    );
  });
});

describe('partPath', () => {
  it('stays in the same directory, is hidden and unique, and uses POSIX separators', () => {
    const a = partPath('/srv/data/report.pdf');
    const b = partPath('/srv/data/report.pdf');
    assert.match(a, /^\/srv\/data\/\.report\.pdf\.part-[0-9a-f-]{36}$/);
    assert.notEqual(a, b);
    assert.match(partPath('/file.txt'), /^\/\.file\.txt\.part-/);
    assert.match(partPath('rel/name with spaces.txt'), /^rel\/\.name with spaces\.txt\.part-/);
  });
});

describe('acquireUploadSlot', () => {
  it('allows up to the maximum per user and frees a slot on release (once)', () => {
    const r1 = acquireUploadSlot('slot-user', 3)!;
    const r2 = acquireUploadSlot('slot-user', 3)!;
    const r3 = acquireUploadSlot('slot-user', 3)!;
    assert.ok(r1 && r2 && r3);
    assert.equal(acquireUploadSlot('slot-user', 3), null);
    assert.ok(acquireUploadSlot('other-user', 3), 'another user is not affected');
    r1(); r1(); // releasing twice must not free two slots
    assert.ok(acquireUploadSlot('slot-user', 3));
    assert.equal(acquireUploadSlot('slot-user', 3), null);
    r2(); r3();
  });
});

describe('parseUploadMaxBytes', () => {
  const warn = console.warn;
  before(() => { console.warn = () => {}; });
  after(() => { console.warn = warn; });
  it('defaults to 2 GiB when unset or empty', () => {
    assert.equal(DEFAULT_SFTP_UPLOAD_MAX_BYTES, 2 * 1024 ** 3);
    assert.equal(parseUploadMaxBytes(undefined), DEFAULT_SFTP_UPLOAD_MAX_BYTES);
    assert.equal(parseUploadMaxBytes(''), DEFAULT_SFTP_UPLOAD_MAX_BYTES);
  });
  it('accepts a positive integer number of bytes', () => {
    assert.equal(parseUploadMaxBytes('5368709120'), 5368709120);
    assert.equal(parseUploadMaxBytes(' 1048576 '), 1048576);
  });
  it('falls back to the default for invalid values', () => {
    for (const bad of ['0', '-5', '1.5', 'abc', '2gb', '1e9']) {
      assert.equal(parseUploadMaxBytes(bad), DEFAULT_SFTP_UPLOAD_MAX_BYTES, bad);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Route wiring (real router, real guards, unreachable SFTP host)
// ---------------------------------------------------------------------------------------------
const OWNER = 'user-up-owner';
const OTHER = 'user-up-other';
const CONN = 'conn-up-sftp';
let server: Server;
let base = '';
let ownerToken = '';
let otherToken = '';

before(async () => {
  await initDb();
  initJwt();
  initEncryption();
  for (const id of [OWNER, OTHER]) {
    execute(`INSERT INTO users (id, username, password_hash, display_name, role) VALUES (?, ?, ?, ?, 'user')`, [id, id, 'x', id]);
  }
  ownerToken = signToken({ userId: OWNER, username: OWNER, role: 'user' });
  otherToken = signToken({ userId: OTHER, username: OTHER, role: 'user' });
  execute(
    `INSERT INTO connections (id, user_id, group_id, name, protocol, host, port, shared) VALUES (?, ?, NULL, ?, 'sftp', '127.0.0.1', 1, 0)`,
    [CONN, OWNER, CONN],
  );
  const app = express();
  app.use(createGlobalJsonParser(''));
  app.use(cookieParser());
  app.use('/api/v1/sftp', sftpRouter);
  server = await new Promise<Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const url = (q = `path=${encodeURIComponent('/x')}`) => `/api/v1/sftp/${CONN}/upload?${q}`;

/** Declares a body of `declared` bytes but only sends a few, so the answer cannot depend on the server reading it all. */
function declaredPost(urlPath: string, token: string, declared: number): Promise<{ status: number; body: { error?: string }; connection: string | undefined }> {
  return new Promise((resolve, reject) => {
    const req = http.request(base + urlPath, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', 'content-length': String(declared), authorization: `Bearer ${token}` },
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, body: JSON.parse(data || '{}'), connection: res.headers.connection }); req.destroy(); });
    });
    req.on('error', reject);
    req.write(Buffer.alloc(1024, 1));
    setTimeout(() => { req.destroy(); reject(new Error('no response')); }, 8000).unref();
  });
}

describe('sftp upload route', () => {
  it('413 right away when the declared Content-Length is over the cap, and closes the connection', async () => {
    const r = await declaredPost(url(), ownerToken, 2 * 1024 * 1024);
    assert.equal(r.status, 413);
    assert.match(r.body.error ?? '', /File too large \(max 1 MB\)/);
    assert.equal(r.connection, 'close');
  });

  it('415 for a JSON body, which the global parser would have consumed', async () => {
    const res = await fetch(base + url(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ a: 1 }),
    });
    assert.equal(res.status, 415);
  });

  it('400 when path is missing, empty or repeated (an array)', async () => {
    for (const q of ['', 'path=', 'path=a&path=b']) {
      const res = await fetch(base + url(q), { method: 'POST', headers: { 'content-type': 'application/octet-stream', authorization: `Bearer ${ownerToken}` } });
      assert.equal(res.status, 400, q);
    }
  });

  it('404 for a connection the user cannot access (guard still runs before anything else)', async () => {
    const res = await fetch(base + url(), { method: 'POST', headers: { 'content-type': 'application/octet-stream', authorization: `Bearer ${otherToken}` }, body: Buffer.alloc(16) });
    assert.equal(res.status, 404);
  });

  it('401 without a token', async () => {
    const res = await fetch(base + url(), { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.alloc(16) });
    assert.equal(res.status, 401);
  });

  it('releases the concurrency slot after failures: more failed uploads than the limit never turn into 429', async () => {
    // Host 127.0.0.1:1 refuses connections, so each upload fails with 500 after passing every early check.
    for (let i = 0; i < 6; i++) {
      const res = await fetch(base + url(), { method: 'POST', headers: { 'content-type': 'application/octet-stream', authorization: `Bearer ${ownerToken}` }, body: Buffer.alloc(16) });
      assert.equal(res.status, 500, `attempt ${i + 1}`);
    }
  });
});
