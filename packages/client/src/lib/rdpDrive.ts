// Serves an RDP redirected drive from browser-private storage (OPFS).
//
// IronRDP announces the drive and hands every file-system request of the host to the page
// (driveRequestCallback); each gets a reply through session.invokeExtension(driveReply(...)).
// The page decides what the drive exposes, so every path is confined to the drive's own folder:
// '..', '.', ':' (alternate data streams) and names Windows itself would refuse are rejected.

// ── Structural types: the subset of the File System API used, so tests can supply an in-memory fake ──

export interface DriveWritable {
  write(chunk: { type: 'write'; position: number; data: Uint8Array } | { type: 'truncate'; size: number }): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}

export interface DriveFileHandle {
  readonly kind: 'file';
  readonly name: string;
  getFile(): Promise<{ size: number; lastModified: number; slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> } }>;
  createWritable(options?: { keepExistingData?: boolean }): Promise<DriveWritable>;
  move?(parent: DriveDirHandle, name: string): Promise<void>;
}

export interface DriveDirHandle {
  readonly kind: 'directory';
  readonly name: string;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<DriveDirHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<DriveFileHandle>;
  removeEntry(name: string, options?: { recursive?: boolean }): Promise<void>;
  entries(): AsyncIterable<[string, DriveDirHandle | DriveFileHandle]>;
}

type Entry = DriveDirHandle | DriveFileHandle;

// ── IronRDP's request and reply shapes ──

export interface DriveFileInfo {
  name?: string;
  dir: boolean;
  size: number;
  created: number;
  accessed: number;
  written: number;
  changed: number;
  attributes?: number;
  deletePending?: boolean;
}

export interface DriveReply {
  id: number;
  status: number;
  fileId?: number;
  information?: number;
  data?: Uint8Array;
  length?: number;
  stat?: DriveFileInfo;
  entries?: DriveFileInfo[];
  total?: number;
  free?: number;
}

export type DriveRequest = { id: number; deviceId: number; fileId: number } & (
  | { op: 'create'; path: string; desiredAccess: number; disposition: number; options: number; attributes: number; shareAccess: number }
  | { op: 'close' | 'stat' | 'volume' | 'reset' }
  | { op: 'read'; offset: number; length: number }
  | { op: 'write'; offset: number; data: Uint8Array }
  | { op: 'list'; path: string }
  | { op: 'setBasic'; created: number; accessed: number; written: number; changed: number; attributes: number }
  | { op: 'setSize'; size: number }
  | { op: 'setDelete'; delete: boolean }
  | { op: 'rename'; to: string; replace: boolean }
  | { op: 'announced'; accepted: boolean; resultCode: number }
);

// ── NTSTATUS and MS-SMB2 constants ──

export const NT = {
  SUCCESS: 0,
  UNSUCCESSFUL: 0xc0000001,
  INVALID_HANDLE: 0xc0000008,
  NO_SUCH_FILE: 0xc000000f,
  END_OF_FILE: 0xc0000011,
  ACCESS_DENIED: 0xc0000022,
  OBJECT_NAME_INVALID: 0xc0000033,
  OBJECT_NAME_NOT_FOUND: 0xc0000034,
  OBJECT_NAME_COLLISION: 0xc0000035,
  OBJECT_PATH_NOT_FOUND: 0xc000003a,
  DISK_FULL: 0xc000007f,
  FILE_IS_A_DIRECTORY: 0xc00000ba,
  NOT_SUPPORTED: 0xc00000bb,
  DIRECTORY_NOT_EMPTY: 0xc0000101,
  NOT_A_DIRECTORY: 0xc0000103,
  CANNOT_DELETE: 0xc0000121,
} as const;

const DISPOSITION = { SUPERSEDE: 0, OPEN: 1, CREATE: 2, OPEN_IF: 3, OVERWRITE: 4, OVERWRITE_IF: 5 } as const;
const INFORMATION = { SUPERSEDED: 0, OPENED: 1, CREATED: 2, OVERWRITTEN: 3 } as const;
const OPTION = { DIRECTORY_FILE: 0x1, NON_DIRECTORY_FILE: 0x40, DELETE_ON_CLOSE: 0x1000 } as const;
const ATTRIBUTE = { DIRECTORY: 0x10, ARCHIVE: 0x20 } as const;

class DriveError extends Error {
  constructor(readonly status: number) { super(`NTSTATUS 0x${status.toString(16)}`); }
}

// ── Paths ──

// Characters Windows refuses in a name, plus ':' so no alternate data stream can be addressed.
// eslint-disable-next-line no-control-regex
const INVALID_NAME = /[<>:"/\\|?*\u0000-\u001f]/;

/**
 * Split a host path (`\`-separated, relative to the drive root) into checked names.
 * Throws OBJECT_NAME_INVALID for '.', '..', invalid characters or a name ending in a dot or space.
 */
export function parseDrivePath(path: string): string[] {
  const parts = path.split('\\').filter((p) => p !== '');
  for (const p of parts) {
    if (p === '.' || p === '..' || INVALID_NAME.test(p) || /[. ]$/.test(p) || p.length > 255) {
      throw new DriveError(NT.OBJECT_NAME_INVALID);
    }
  }
  return parts;
}

/** Windows wildcard match, case-insensitive: '*' any run, '?' one character (and the DOS forms <, >, "). */
export function matchesPattern(name: string, pattern: string): boolean {
  if (pattern === '' || pattern === '*' || pattern === '*.*') return true;
  const source = Array.from(pattern).map((ch) => {
    if (ch === '*' || ch === '<') return '.*';
    if (ch === '?' || ch === '>') return '.';
    if (ch === '"') return '\\.';
    return ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }).join('');
  return new RegExp(`^${source}$`, 'is').test(name);
}

// ── The drive ──

interface OpenHandle {
  path: string[];
  dir: boolean;
  deletePending: boolean;
  writable: DriveWritable | null;
}

export interface BrowserDriveOptions {
  /** Total and free bytes for the volume query (navigator.storage.estimate). */
  estimate?: () => Promise<{ quota?: number; usage?: number }>;
  /** The host's answer to the drive announcement. */
  onAnnounced?: (accepted: boolean) => void;
  /** Called after the host changes something, so a file list can refresh. */
  onChange?: () => void;
  now?: () => number;
}

export class BrowserDrive {
  private handles = new Map<number, OpenHandle>();
  private nextFileId = 1;
  private queue: Promise<void> = Promise.resolve();
  private readonly mountedAt: number;

  constructor(
    private readonly root: DriveDirHandle,
    private readonly reply: (reply: DriveReply) => void,
    private readonly options: BrowserDriveOptions = {},
  ) {
    this.mountedAt = (options.now ?? Date.now)();
  }

  /** The driveRequestCallback: requests are served one at a time, in arrival order. */
  readonly handle = (request: DriveRequest): void => {
    this.queue = this.queue.then(() => this.serve(request)).catch(() => {});
  };

  /** Resolves once every request received so far has been answered (for tests and teardown). */
  idle(): Promise<void> {
    return this.queue;
  }

  /** Drop every handle, committing pending writes. */
  async closeAll(): Promise<void> {
    await this.idle();
    for (const h of this.handles.values()) await this.commit(h).catch(() => {});
    this.handles.clear();
  }

  private async serve(req: DriveRequest): Promise<void> {
    if (req.op === 'announced') { this.options.onAnnounced?.(req.accepted); return; }
    if (req.op === 'reset') {
      for (const h of this.handles.values()) await h.writable?.abort?.().catch(() => {});
      this.handles.clear();
      return;
    }
    let out: Omit<DriveReply, 'id'>;
    try {
      out = await this.dispatch(req);
    } catch (err) {
      out = { status: statusOf(err) };
    }
    this.reply({ id: req.id, ...out });
  }

  private async dispatch(req: DriveRequest): Promise<Omit<DriveReply, 'id'>> {
    switch (req.op) {
      case 'create': return this.create(req);
      case 'close': return this.close(req.fileId);
      case 'read': return this.read(req.fileId, req.offset, req.length);
      case 'write': return this.write(req.fileId, req.offset, req.data);
      case 'stat': return { status: NT.SUCCESS, stat: await this.statHandle(this.open(req.fileId)) };
      case 'list': return this.list(req.fileId, req.path);
      case 'volume': return this.volume();
      case 'setBasic': this.open(req.fileId); return { status: NT.SUCCESS }; // OPFS keeps no times or attributes
      case 'setSize': return this.setSize(req.fileId, req.size);
      case 'setDelete': return this.setDelete(req.fileId, req.delete);
      case 'rename': return this.rename(req.fileId, req.to, req.replace);
      default: return { status: NT.NOT_SUPPORTED };
    }
  }

  // ── Lookups ──

  private open(fileId: number): OpenHandle {
    const h = this.handles.get(fileId);
    if (!h) throw new DriveError(NT.INVALID_HANDLE);
    return h;
  }

  /** The entry named `name` in `dir`, matched case-insensitively as Windows does, or null. */
  private async lookup(dir: DriveDirHandle, name: string): Promise<Entry | null> {
    const lower = name.toLowerCase();
    let caseless: Entry | null = null;
    for await (const [entryName, entry] of dir.entries()) {
      if (entryName === name) return entry;
      if (!caseless && entryName.toLowerCase() === lower) caseless = entry;
    }
    return caseless;
  }

  /** The directory at `parts`; OBJECT_PATH_NOT_FOUND when any step is missing or a file. */
  private async dirAt(parts: string[]): Promise<DriveDirHandle> {
    let dir = this.root;
    for (const part of parts) {
      const next = await this.lookup(dir, part);
      if (!next || next.kind !== 'directory') throw new DriveError(NT.OBJECT_PATH_NOT_FOUND);
      dir = next;
    }
    return dir;
  }

  private async entryAt(parts: string[]): Promise<Entry> {
    if (parts.length === 0) return this.root;
    const parent = await this.dirAt(parts.slice(0, -1));
    const entry = await this.lookup(parent, parts[parts.length - 1]);
    if (!entry) throw new DriveError(NT.OBJECT_NAME_NOT_FOUND);
    return entry;
  }

  private async info(entry: Entry, name?: string): Promise<DriveFileInfo> {
    if (entry.kind === 'directory') {
      const t = this.mountedAt;
      return { ...(name !== undefined ? { name } : {}), dir: true, size: 0, created: t, accessed: t, written: t, changed: t, attributes: ATTRIBUTE.DIRECTORY };
    }
    const file = await entry.getFile();
    const t = file.lastModified;
    return { ...(name !== undefined ? { name } : {}), dir: false, size: file.size, created: t, accessed: t, written: t, changed: t, attributes: ATTRIBUTE.ARCHIVE };
  }

  private async statHandle(h: OpenHandle): Promise<DriveFileInfo> {
    await this.commit(h);
    const entry = await this.entryAt(h.path);
    return { ...(await this.info(entry)), deletePending: h.deletePending };
  }

  /** Write out a handle's pending writes, so reads and stats see them. */
  private async commit(h: OpenHandle): Promise<void> {
    const w = h.writable;
    if (!w) return;
    h.writable = null;
    await w.close();
  }

  private async writable(h: OpenHandle): Promise<DriveWritable> {
    if (h.dir) throw new DriveError(NT.FILE_IS_A_DIRECTORY);
    if (!h.writable) {
      const entry = await this.entryAt(h.path);
      if (entry.kind !== 'file') throw new DriveError(NT.FILE_IS_A_DIRECTORY);
      h.writable = await entry.createWritable({ keepExistingData: true });
    }
    return h.writable;
  }

  // ── Operations ──

  private async create(req: Extract<DriveRequest, { op: 'create' }>): Promise<Omit<DriveReply, 'id'>> {
    const parts = parseDrivePath(req.path);
    const wantDir = (req.options & OPTION.DIRECTORY_FILE) !== 0;
    const wantFile = (req.options & OPTION.NON_DIRECTORY_FILE) !== 0;
    const d = req.disposition;
    let entry: Entry;
    let information: number;
    let path = parts;

    if (parts.length === 0) {
      if (wantFile) throw new DriveError(NT.FILE_IS_A_DIRECTORY);
      if (d === DISPOSITION.CREATE) throw new DriveError(NT.OBJECT_NAME_COLLISION);
      if (d !== DISPOSITION.OPEN && d !== DISPOSITION.OPEN_IF) throw new DriveError(NT.ACCESS_DENIED);
      entry = this.root;
      information = INFORMATION.OPENED;
    } else {
      const parent = await this.dirAt(parts.slice(0, -1));
      const name = parts[parts.length - 1];
      const existing = await this.lookup(parent, name);
      if (existing) {
        path = [...parts.slice(0, -1), existing.name];
        if (d === DISPOSITION.CREATE) throw new DriveError(NT.OBJECT_NAME_COLLISION);
        if (wantDir && existing.kind === 'file') throw new DriveError(NT.NOT_A_DIRECTORY);
        if (wantFile && existing.kind === 'directory') throw new DriveError(NT.FILE_IS_A_DIRECTORY);
        if (d === DISPOSITION.SUPERSEDE || d === DISPOSITION.OVERWRITE || d === DISPOSITION.OVERWRITE_IF) {
          if (existing.kind === 'directory') throw new DriveError(NT.FILE_IS_A_DIRECTORY);
          const w = await existing.createWritable({ keepExistingData: false });
          await w.close();
          information = d === DISPOSITION.SUPERSEDE ? INFORMATION.SUPERSEDED : INFORMATION.OVERWRITTEN;
        } else {
          information = INFORMATION.OPENED;
        }
        entry = existing;
      } else {
        if (d === DISPOSITION.OPEN || d === DISPOSITION.OVERWRITE) throw new DriveError(NT.OBJECT_NAME_NOT_FOUND);
        entry = wantDir
          ? await parent.getDirectoryHandle(name, { create: true })
          : await parent.getFileHandle(name, { create: true });
        information = INFORMATION.CREATED;
        this.options.onChange?.();
      }
    }

    const fileId = this.nextFileId++;
    this.handles.set(fileId, {
      path,
      dir: entry.kind === 'directory',
      deletePending: (req.options & OPTION.DELETE_ON_CLOSE) !== 0,
      writable: null,
    });
    return { status: NT.SUCCESS, fileId, information, stat: await this.info(entry) };
  }

  private async close(fileId: number): Promise<Omit<DriveReply, 'id'>> {
    const h = this.open(fileId);
    this.handles.delete(fileId);
    await this.commit(h);
    if (h.deletePending && h.path.length > 0) {
      const parent = await this.dirAt(h.path.slice(0, -1));
      await parent.removeEntry(h.path[h.path.length - 1], { recursive: false });
      this.options.onChange?.();
    }
    return { status: NT.SUCCESS };
  }

  private async read(fileId: number, offset: number, length: number): Promise<Omit<DriveReply, 'id'>> {
    const h = this.open(fileId);
    if (h.dir) throw new DriveError(NT.FILE_IS_A_DIRECTORY);
    await this.commit(h);
    const entry = await this.entryAt(h.path);
    if (entry.kind !== 'file') throw new DriveError(NT.FILE_IS_A_DIRECTORY);
    const file = await entry.getFile();
    if (length > 0 && offset >= file.size) return { status: NT.END_OF_FILE };
    const data = new Uint8Array(await file.slice(offset, Math.min(file.size, offset + length)).arrayBuffer());
    return { status: NT.SUCCESS, data };
  }

  private async write(fileId: number, offset: number, data: Uint8Array): Promise<Omit<DriveReply, 'id'>> {
    const h = this.open(fileId);
    const w = await this.writable(h);
    await w.write({ type: 'write', position: offset, data });
    this.options.onChange?.();
    return { status: NT.SUCCESS, length: data.byteLength };
  }

  private async list(fileId: number, path: string): Promise<Omit<DriveReply, 'id'>> {
    const h = this.open(fileId);
    if (!h.dir) throw new DriveError(NT.NOT_A_DIRECTORY);
    // `path` is \dir\pattern: the last part is the pattern, which may hold wildcards.
    const cut = path.lastIndexOf('\\');
    const pattern = path.slice(cut + 1);
    const dir = await this.dirAt(parseDrivePath(cut >= 0 ? path.slice(0, cut) : ''));
    const self = await this.info(dir);
    const entries: DriveFileInfo[] = [];
    for (const special of ['.', '..']) {
      if (matchesPattern(special, pattern)) entries.push({ ...self, name: special });
    }
    for await (const [name, entry] of dir.entries()) {
      if (matchesPattern(name, pattern)) entries.push(await this.info(entry, name));
    }
    if (entries.length === 0) return { status: NT.NO_SUCH_FILE };
    return { status: NT.SUCCESS, entries };
  }

  private async volume(): Promise<Omit<DriveReply, 'id'>> {
    const est = await (this.options.estimate?.() ?? Promise.resolve({ quota: 0, usage: 0 }));
    const total = Math.max(0, Math.floor(est.quota ?? 0));
    const free = Math.max(0, total - Math.floor(est.usage ?? 0));
    return { status: NT.SUCCESS, total, free };
  }

  private async setSize(fileId: number, size: number): Promise<Omit<DriveReply, 'id'>> {
    const h = this.open(fileId);
    const w = await this.writable(h);
    await w.write({ type: 'truncate', size });
    this.options.onChange?.();
    return { status: NT.SUCCESS };
  }

  private async setDelete(fileId: number, del: boolean): Promise<Omit<DriveReply, 'id'>> {
    const h = this.open(fileId);
    if (h.path.length === 0) throw new DriveError(NT.CANNOT_DELETE);
    if (del && h.dir) {
      const dir = await this.dirAt(h.path);
      for await (const _ of dir.entries()) throw new DriveError(NT.DIRECTORY_NOT_EMPTY);
    }
    h.deletePending = del;
    return { status: NT.SUCCESS };
  }

  private async rename(fileId: number, to: string, replace: boolean): Promise<Omit<DriveReply, 'id'>> {
    const h = this.open(fileId);
    if (h.path.length === 0) throw new DriveError(NT.ACCESS_DENIED);
    await this.commit(h);
    const target = parseDrivePath(to);
    if (target.length === 0) throw new DriveError(NT.OBJECT_NAME_INVALID);
    // A folder cannot move into itself.
    if (h.dir && target.length > h.path.length
      && h.path.every((p, i) => p.toLowerCase() === target[i].toLowerCase())) {
      throw new DriveError(NT.ACCESS_DENIED);
    }

    const srcParent = await this.dirAt(h.path.slice(0, -1));
    const srcName = h.path[h.path.length - 1];
    const source = await this.lookup(srcParent, srcName);
    if (!source) throw new DriveError(NT.OBJECT_NAME_NOT_FOUND);

    const dstParent = await this.dirAt(target.slice(0, -1));
    const dstName = target[target.length - 1];
    const existing = await this.lookup(dstParent, dstName);
    const sameEntry = existing !== null && sameParent(h.path, target) && existing.name === source.name;
    if (existing && !sameEntry) {
      if (!replace) throw new DriveError(NT.OBJECT_NAME_COLLISION);
      if (existing.kind === 'directory') throw new DriveError(NT.ACCESS_DENIED);
      await dstParent.removeEntry(existing.name);
    }
    if (!(sameEntry && source.name === dstName)) {
      await moveEntry(source, srcParent, dstParent, dstName);
    }
    h.path = [...target.slice(0, -1), dstName];
    this.options.onChange?.();
    return { status: NT.SUCCESS };
  }
}

/** Whether this browser has the private file system the drive lives in. */
export function browserDriveSupported(): boolean {
  return typeof navigator !== 'undefined' && typeof navigator.storage?.getDirectory === 'function';
}

/**
 * The drive's folder in the browser's private file system: one per gatwy user, since every user of the
 * same browser profile shares the origin's storage.
 */
export async function openBrowserDriveRoot(userId: string): Promise<DriveDirHandle> {
  const opfs = await navigator.storage.getDirectory();
  const base = await opfs.getDirectoryHandle('gatwy-drive', { create: true });
  const safeId = userId.replace(/[^A-Za-z0-9_-]/g, '_') || 'anonymous';
  return (await base.getDirectoryHandle(safeId, { create: true })) as unknown as DriveDirHandle;
}

function sameParent(a: string[], b: string[]): boolean {
  return a.length === b.length && a.slice(0, -1).every((p, i) => p.toLowerCase() === b[i].toLowerCase());
}

/** Move an entry, natively when the browser can, else by copying and removing the original. */
async function moveEntry(source: Entry, from: DriveDirHandle, to: DriveDirHandle, name: string): Promise<void> {
  if (source.kind === 'file' && typeof source.move === 'function') {
    await source.move(to, name);
    return;
  }
  await copyEntry(source, to, name);
  await from.removeEntry(source.name, { recursive: true });
}

async function copyEntry(source: Entry, to: DriveDirHandle, name: string): Promise<void> {
  if (source.kind === 'file') {
    const file = await source.getFile();
    const dest = await to.getFileHandle(name, { create: true });
    const w = await dest.createWritable({ keepExistingData: false });
    await w.write({ type: 'write', position: 0, data: new Uint8Array(await file.slice(0, file.size).arrayBuffer()) });
    await w.close();
    return;
  }
  const dest = await to.getDirectoryHandle(name, { create: true });
  for await (const [childName, child] of source.entries()) await copyEntry(child, dest, childName);
}

function statusOf(err: unknown): number {
  if (err instanceof DriveError) return err.status;
  const name = (err as { name?: string } | null)?.name;
  switch (name) {
    case 'NotFoundError': return NT.OBJECT_NAME_NOT_FOUND;
    case 'TypeMismatchError': return NT.NOT_A_DIRECTORY;
    case 'InvalidModificationError': return NT.DIRECTORY_NOT_EMPTY;
    case 'QuotaExceededError': return NT.DISK_FULL;
    case 'NoModificationAllowedError':
    case 'NotAllowedError': return NT.ACCESS_DENIED;
    case 'TypeError': return NT.OBJECT_NAME_INVALID;
    default: return NT.UNSUCCESSFUL;
  }
}
