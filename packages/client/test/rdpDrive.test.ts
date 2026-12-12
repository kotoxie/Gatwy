import assert from 'node:assert/strict';
import { describe, it, beforeEach } from 'node:test';
import {
  BrowserDrive, NT, matchesPattern, parseDrivePath,
  type DriveDirHandle, type DriveFileHandle, type DriveReply, type DriveRequest, type DriveWritable,
} from '../src/lib/rdpDrive.js';

// ── An in-memory stand-in for OPFS (case-sensitive, like the real thing) ──

function domError(name: string): Error {
  const e = new Error(name);
  e.name = name;
  return e;
}

class MemFile implements DriveFileHandle {
  readonly kind = 'file' as const;
  data = new Uint8Array(0);
  lastModified = 1_000;
  constructor(public name: string) {}
  async getFile() {
    const bytes = this.data.slice();
    return {
      size: bytes.length,
      lastModified: this.lastModified,
      slice: (start: number, end: number) => ({ arrayBuffer: async () => bytes.slice(start, end).buffer as ArrayBuffer }),
    };
  }
  async createWritable(options?: { keepExistingData?: boolean }): Promise<DriveWritable> {
    let buf = options?.keepExistingData ? this.data.slice() : new Uint8Array(0);
    return {
      write: async (chunk) => {
        if (chunk.type === 'truncate') {
          const next = new Uint8Array(chunk.size);
          next.set(buf.subarray(0, Math.min(buf.length, chunk.size)));
          buf = next;
          return;
        }
        const end = chunk.position + chunk.data.length;
        if (end > buf.length) { const next = new Uint8Array(end); next.set(buf); buf = next; }
        buf.set(chunk.data, chunk.position);
      },
      close: async () => { this.data = buf; this.lastModified += 1; },
    };
  }
}

class MemDir implements DriveDirHandle {
  readonly kind = 'directory' as const;
  children = new Map<string, MemDir | MemFile>();
  constructor(public name: string) {}
  async getDirectoryHandle(name: string, options?: { create?: boolean }) {
    const e = this.children.get(name);
    if (e) { if (e.kind !== 'directory') throw domError('TypeMismatchError'); return e; }
    if (!options?.create) throw domError('NotFoundError');
    const d = new MemDir(name);
    this.children.set(name, d);
    return d;
  }
  async getFileHandle(name: string, options?: { create?: boolean }) {
    const e = this.children.get(name);
    if (e) { if (e.kind !== 'file') throw domError('TypeMismatchError'); return e; }
    if (!options?.create) throw domError('NotFoundError');
    const f = new MemFile(name);
    this.children.set(name, f);
    return f;
  }
  async removeEntry(name: string, options?: { recursive?: boolean }) {
    const e = this.children.get(name);
    if (!e) throw domError('NotFoundError');
    if (e.kind === 'directory' && e.children.size > 0 && !options?.recursive) throw domError('InvalidModificationError');
    this.children.delete(name);
  }
  async *entries(): AsyncIterable<[string, MemDir | MemFile]> {
    for (const entry of [...this.children]) yield entry;
  }
}

// ── Helpers ──

const OPEN = 1, CREATE = 2, OPEN_IF = 3, OVERWRITE_IF = 5;
const DIR = 0x1, NON_DIR = 0x40, DELETE_ON_CLOSE = 0x1000;

let root: MemDir;
let replies: DriveReply[];
let drive: BrowserDrive;
let nextId = 1;

async function send(req: Record<string, unknown>): Promise<DriveReply> {
  const id = nextId++;
  drive.handle({ id, deviceId: 1, fileId: 0, ...req } as DriveRequest);
  await drive.idle();
  const reply = replies.find((r) => r.id === id);
  assert.ok(reply, `no reply to ${String(req.op)}`);
  return reply;
}

const create = (path: string, disposition = OPEN, options = 0) =>
  send({ op: 'create', path, desiredAccess: 0, disposition, options, attributes: 0, shareAccess: 7 });

async function writeFile(path: string, text: string): Promise<void> {
  const { fileId } = await create(path, OVERWRITE_IF, NON_DIR);
  await send({ op: 'write', fileId, offset: 0, data: new TextEncoder().encode(text) });
  await send({ op: 'close', fileId });
}

beforeEach(() => {
  root = new MemDir('root');
  replies = [];
  drive = new BrowserDrive(root, (r) => replies.push(r), { now: () => 42, estimate: async () => ({ quota: 1000, usage: 250 }) });
});

// ── Tests ──

describe('parseDrivePath', () => {
  it('splits a host path and ignores empty parts', () => {
    assert.deepEqual(parseDrivePath('\\docs\\a.txt'), ['docs', 'a.txt']);
    assert.deepEqual(parseDrivePath(''), []);
    assert.deepEqual(parseDrivePath('\\'), []);
  });

  it('refuses names that could leave the drive or address a stream', () => {
    for (const bad of ['\\..', '\\a\\..\\b', '\\.', '\\a:stream', '\\a/b', '\\nul\u0001', '\\trailing.', '\\trailing ']) {
      assert.throws(() => parseDrivePath(bad), undefined, bad);
    }
  });
});

describe('matchesPattern', () => {
  it('matches Windows wildcards case-insensitively', () => {
    assert.equal(matchesPattern('Report.TXT', '*.txt'), true);
    assert.equal(matchesPattern('a.txt', '?.txt'), true);
    assert.equal(matchesPattern('ab.txt', '?.txt'), false);
    assert.equal(matchesPattern('anything', '*'), true);
    assert.equal(matchesPattern('a+b.txt', 'a+b.txt'), true);
  });
});

describe('BrowserDrive', () => {
  it('creates, writes, reads back and closes a file', async () => {
    const created = await create('\\hello.txt', CREATE, NON_DIR);
    assert.equal(created.status, NT.SUCCESS);
    assert.equal(created.information, 2);
    const w = await send({ op: 'write', fileId: created.fileId, offset: 0, data: new TextEncoder().encode('hello') });
    assert.equal(w.length, 5);
    const r = await send({ op: 'read', fileId: created.fileId, offset: 1, length: 10 });
    assert.equal(new TextDecoder().decode(r.data), 'ello');
    assert.equal((await send({ op: 'read', fileId: created.fileId, offset: 5, length: 1 })).status, NT.END_OF_FILE);
    assert.equal((await send({ op: 'close', fileId: created.fileId })).status, NT.SUCCESS);
    assert.equal(new TextDecoder().decode((root.children.get('hello.txt') as MemFile).data), 'hello');
  });

  it('opens an existing file case-insensitively', async () => {
    await writeFile('\\Notes.txt', 'x');
    const opened = await create('\\NOTES.TXT', OPEN, NON_DIR);
    assert.equal(opened.status, NT.SUCCESS);
    assert.equal(opened.information, 1);
    assert.equal(opened.stat?.size, 1);
  });

  it('answers the dispositions as SMB2 does', async () => {
    assert.equal((await create('\\missing.txt', OPEN)).status, NT.OBJECT_NAME_NOT_FOUND);
    assert.equal((await create('\\no\\such\\dir.txt', OPEN_IF)).status, NT.OBJECT_PATH_NOT_FOUND);
    await writeFile('\\a.txt', 'abc');
    assert.equal((await create('\\a.txt', CREATE)).status, NT.OBJECT_NAME_COLLISION);
    const over = await create('\\a.txt', OVERWRITE_IF, NON_DIR);
    assert.equal(over.information, 3);
    assert.equal(over.stat?.size, 0);
  });

  it('refuses a path that leaves the drive', async () => {
    assert.equal((await create('\\..\\outside.txt', OPEN_IF)).status, NT.OBJECT_NAME_INVALID);
    assert.equal(root.children.size, 0);
  });

  it('keeps files and folders apart', async () => {
    assert.equal((await create('\\folder', CREATE, DIR)).status, NT.SUCCESS);
    assert.equal((await create('\\folder', OPEN, NON_DIR)).status, NT.FILE_IS_A_DIRECTORY);
    await writeFile('\\f.txt', 'x');
    assert.equal((await create('\\f.txt', OPEN, DIR)).status, NT.NOT_A_DIRECTORY);
    assert.equal((await create('\\', OPEN, NON_DIR)).status, NT.FILE_IS_A_DIRECTORY);
  });

  it('lists a folder with . and .. and filters by pattern', async () => {
    await writeFile('\\a.txt', '1');
    await writeFile('\\b.log', '22');
    const dir = await create('\\', OPEN, DIR);
    const all = await send({ op: 'list', fileId: dir.fileId, path: '\\*' });
    assert.deepEqual(all.entries?.map((e) => e.name).sort(), ['.', '..', 'a.txt', 'b.log']);
    const logs = await send({ op: 'list', fileId: dir.fileId, path: '\\*.log' });
    assert.deepEqual(logs.entries?.map((e) => [e.name, e.size]), [['b.log', 2]]);
    assert.equal((await send({ op: 'list', fileId: dir.fileId, path: '\\*.zip' })).status, NT.NO_SUCH_FILE);
  });

  it('deletes on close, and refuses a non-empty folder', async () => {
    await writeFile('\\gone.txt', 'x');
    const h = await create('\\gone.txt', OPEN, NON_DIR | DELETE_ON_CLOSE);
    await send({ op: 'close', fileId: h.fileId });
    assert.equal(root.children.has('gone.txt'), false);

    await create('\\full', CREATE, DIR);
    await writeFile('\\full\\inner.txt', 'x');
    const d = await create('\\full', OPEN, DIR);
    assert.equal((await send({ op: 'setDelete', fileId: d.fileId, delete: true })).status, NT.DIRECTORY_NOT_EMPTY);
    const r = await create('\\', OPEN, DIR);
    assert.equal((await send({ op: 'setDelete', fileId: r.fileId, delete: true })).status, NT.CANNOT_DELETE);
  });

  it('truncates and extends with setSize', async () => {
    await writeFile('\\s.txt', 'abcdef');
    const h = await create('\\s.txt', OPEN, NON_DIR);
    await send({ op: 'setSize', fileId: h.fileId, size: 3 });
    assert.equal((await send({ op: 'stat', fileId: h.fileId })).stat?.size, 3);
  });

  it('renames within and across folders, respecting replace', async () => {
    await writeFile('\\old.txt', 'data');
    await create('\\sub', CREATE, DIR);
    const h = await create('\\old.txt', OPEN, NON_DIR);
    assert.equal((await send({ op: 'rename', fileId: h.fileId, to: '\\sub\\new.txt', replace: false })).status, NT.SUCCESS);
    assert.equal(root.children.has('old.txt'), false);
    assert.equal(new TextDecoder().decode(((root.children.get('sub') as MemDir).children.get('new.txt') as MemFile).data), 'data');

    await writeFile('\\other.txt', 'o');
    const o = await create('\\other.txt', OPEN, NON_DIR);
    assert.equal((await send({ op: 'rename', fileId: o.fileId, to: '\\sub\\new.txt', replace: false })).status, NT.OBJECT_NAME_COLLISION);
    assert.equal((await send({ op: 'rename', fileId: o.fileId, to: '\\sub\\new.txt', replace: true })).status, NT.SUCCESS);
    assert.equal(new TextDecoder().decode(((root.children.get('sub') as MemDir).children.get('new.txt') as MemFile).data), 'o');
  });

  it('changes only the case of a name', async () => {
    await writeFile('\\readme.md', 'r');
    const h = await create('\\readme.md', OPEN, NON_DIR);
    assert.equal((await send({ op: 'rename', fileId: h.fileId, to: '\\README.md', replace: false })).status, NT.SUCCESS);
    assert.deepEqual([...root.children.keys()], ['README.md']);
  });

  it('does not move a folder into itself', async () => {
    await create('\\outer', CREATE, DIR);
    const h = await create('\\outer', OPEN, DIR);
    assert.equal((await send({ op: 'rename', fileId: h.fileId, to: '\\outer\\inner', replace: false })).status, NT.ACCESS_DENIED);
  });

  it('reports the volume from the storage estimate', async () => {
    const v = await send({ op: 'volume' });
    assert.deepEqual([v.total, v.free], [1000, 750]);
  });

  it('rejects an unknown handle', async () => {
    assert.equal((await send({ op: 'read', fileId: 999, offset: 0, length: 1 })).status, NT.INVALID_HANDLE);
  });

  it('does not reply to announced and reset, and forgets handles on reset', async () => {
    let accepted: boolean | null = null;
    drive = new BrowserDrive(root, (r) => replies.push(r), { onAnnounced: (a) => { accepted = a; } });
    const before = replies.length;
    drive.handle({ id: 0, deviceId: 1, fileId: 0, op: 'announced', accepted: true, resultCode: 0 });
    await drive.idle();
    assert.equal(accepted, true);
    const h = await create('\\', OPEN, DIR);
    drive.handle({ id: 0, deviceId: 1, fileId: 0, op: 'reset' });
    await drive.idle();
    assert.equal(replies.length, before + 1);
    assert.equal((await send({ op: 'stat', fileId: h.fileId })).status, NT.INVALID_HANDLE);
  });
});
