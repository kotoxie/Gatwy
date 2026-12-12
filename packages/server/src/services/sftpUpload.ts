import crypto from 'crypto';
import path from 'path';
import { Transform, type Readable } from 'stream';
import { pipeline } from 'stream/promises';
import type { SFTPWrapper } from 'ssh2';

// Streams an upload body straight to an SFTP host without holding it in memory.
//
// The data goes to a temporary ".<name>.part-<uuid>" file in the target directory and is renamed
// over the real path only once every byte has been written and the remote handle is closed. ssh2
// opens write streams with flag 'w', which truncates an existing file immediately: writing to the
// final path would destroy the original on any failed or aborted upload.

/** Max uploads a single user may run at the same time (each one holds an SSH connection). */
export const MAX_CONCURRENT_UPLOADS_PER_USER = 3;
/** An upload that receives no data for this long is aborted (the server-wide request timeout is much higher). */
export const UPLOAD_IDLE_TIMEOUT_MS = 60_000;
/** After the last byte is received, the host must confirm the close and the rename within this time. */
export const UPLOAD_FINALIZE_TIMEOUT_MS = 120_000;
/** Removing the temporary file is best effort: never wait longer than this for an unresponsive host. */
export const UPLOAD_CLEANUP_TIMEOUT_MS = 5_000;

export class UploadTooLargeError extends Error {
  constructor(public readonly maxBytes: number) {
    super(`File too large (max ${maxBytes} bytes)`);
    this.name = 'UploadTooLargeError';
  }
}

export class UploadIdleTimeoutError extends Error {
  constructor() {
    super('Upload timed out: no data received');
    this.name = 'UploadIdleTimeoutError';
  }
}

export class UploadFinalizeTimeoutError extends Error {
  constructor() {
    super('Timed out waiting for the SFTP host to finish writing the file');
    this.name = 'UploadFinalizeTimeoutError';
  }
}

/** The final rename failed after the old target was removed: the new data is kept in `partPath`. */
export class UploadKeptPartError extends Error {
  constructor(public readonly partPath: string, cause: unknown) {
    super(`Upload finished but replacing the file failed; the data was kept in ${partPath}: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'UploadKeptPartError';
  }
}

export interface StreamUploadOptions {
  /** Hard cap on the number of bytes accepted. */
  maxBytes: number;
  /** Abort when no data arrives for this long. Omit to disable. */
  idleTimeoutMs?: number;
  /** Updated while streaming, so the caller knows how many bytes were received even on failure. */
  stats?: { bytes: number };
  /** Aborts the upload when it fires (e.g. the SSH connection to the host dropped). Its reason is thrown. */
  signal?: AbortSignal;
  /** Overrides UPLOAD_FINALIZE_TIMEOUT_MS. */
  finalizeTimeoutMs?: number;
  /** Overrides UPLOAD_CLEANUP_TIMEOUT_MS. */
  cleanupTimeoutMs?: number;
}

/** Temporary sibling of `remotePath`. Remote paths are POSIX even when the server runs on Windows. */
export function partPath(remotePath: string): string {
  const dir = path.posix.dirname(remotePath);
  const base = path.posix.basename(remotePath);
  return path.posix.join(dir, `.${base}.part-${crypto.randomUUID()}`);
}

function createCounter(stats: { bytes: number }, maxBytes: number, idleTimeoutMs?: number): Transform {
  let timer: NodeJS.Timeout | undefined;
  const clear = () => { if (timer) { clearTimeout(timer); timer = undefined; } };
  const counter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      stats.bytes += chunk.length;
      if (stats.bytes > maxBytes) { cb(new UploadTooLargeError(maxBytes)); return; }
      timer?.refresh();
      cb(null, chunk);
    },
  });
  if (idleTimeoutMs) {
    timer = setTimeout(() => counter.destroy(new UploadIdleTimeoutError()), idleTimeoutMs);
    timer.unref();
    // The body is complete (or the stream is gone): from here on we wait for the remote side only.
    counter.once('finish', clear);
    counter.once('close', clear);
  }
  return counter;
}

function call<T>(fn: (cb: (err?: Error | null, value?: T) => void) => void): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    fn((err, value) => (err ? reject(err) : resolve(value)));
  });
}

async function removeQuietly(sftp: SFTPWrapper, remotePath: string, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    // On a dead SSH connection the unlink callback never fires, so it must not be awaited unbounded.
    await Promise.race([
      call((cb) => sftp.unlink(remotePath, cb)),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), timeoutMs); timer.unref(); }),
    ]);
  } catch (e) {
    // Best effort: the SSH connection may already be gone. Never mask the original error.
    console.warn('[sftp] could not remove partial upload', remotePath, e instanceof Error ? e.message : e);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The temporary file is created with the server's default mode; renaming it over an existing file would
 * silently change that file's permissions (e.g. 600 -> 644). Best effort: if the target does not exist
 * or the server refuses stat/setstat, the upload goes on with the default mode.
 */
async function copyMode(sftp: SFTPWrapper, from: string, to: string): Promise<void> {
  try {
    const st = await call<{ mode?: number }>((cb) => sftp.stat(from, cb as never));
    if (typeof st?.mode !== 'number') return;
    await call((cb) => sftp.setstat(to, { mode: st.mode! & 0o7777 }, cb));
  } catch { /* target missing, or setstat unsupported */ }
}

/**
 * Moves `from` over `to`. Uses OpenSSH posix-rename (atomic overwrite) when the server offers it;
 * otherwise falls back to a plain rename and, if the target exists, removes it first (there is a
 * short window in which neither file is at the target path).
 */
async function renameOverwrite(sftp: SFTPWrapper, from: string, to: string): Promise<void> {
  try {
    // Throws synchronously when the server did not announce posix-rename@openssh.com.
    await call((cb) => sftp.ext_openssh_rename(from, to, cb));
    return;
  } catch {
    // fall through to the portable path
  }
  try {
    await call((cb) => sftp.rename(from, to, cb));
    return;
  } catch (renameErr) {
    let exists = false;
    try {
      await call((cb) => sftp.stat(to, cb));
      exists = true;
    } catch { /* target does not exist: the rename failed for another reason */ }
    if (!exists) throw renameErr;
  }
  await call((cb) => sftp.unlink(to, cb));
  try {
    await call((cb) => sftp.rename(from, to, cb));
  } catch (e) {
    throw new UploadKeptPartError(from, e);
  }
}

/**
 * Streams `source` to `remotePath` on `sftp`. Resolves only once the data is fully written, the
 * remote handle is closed and the file is in place. On any failure the temporary file is removed
 * and an existing file at `remotePath` is left untouched.
 */
export async function streamUpload(
  source: Readable & { complete?: boolean },
  sftp: SFTPWrapper,
  remotePath: string,
  opts: StreamUploadOptions,
): Promise<void> {
  const tmp = partPath(remotePath);
  const stats = opts.stats ?? { bytes: 0 };
  const counter = createCounter(stats, opts.maxBytes, opts.idleTimeoutMs);
  const ws = sftp.createWriteStream(tmp);

  // One internal controller covers both the caller's signal (SSH connection lost) and the finalize
  // timeout. Every wait on the host below is raced against it: on a dead connection the SFTP
  // callbacks never fire, and an unguarded await would hang the request (and its upload slot) forever.
  const ac = new AbortController();
  const outer = opts.signal;
  if (outer) {
    if (outer.aborted) ac.abort(outer.reason);
    else outer.addEventListener('abort', () => ac.abort(outer.reason), { once: true });
  }
  const { signal } = ac;
  const aborted = new Promise<never>((_, reject) => {
    const fail = () => reject(signal.reason instanceof Error ? signal.reason : new Error('Upload aborted'));
    if (signal.aborted) fail(); else signal.addEventListener('abort', fail, { once: true });
  });
  aborted.catch(() => { /* only observed through guard() */ });
  const guard = <T>(p: Promise<T>): Promise<T> => Promise.race([p, aborted]);
  // pipeline() settles only after EVERY stream has finished destroying, and on a dead connection the
  // write stream's destroy() waits for a CLOSE reply that never comes. So a failure on the body side
  // (idle timeout, size cap, client gone) must reach the guard directly instead of through pipeline().
  const onBodyError = (e: Error) => ac.abort(e);
  counter.once('error', onBodyError);
  source.once('error', onBodyError);

  // ssh2's write stream emits 'finish' BEFORE the SFTP CLOSE reply arrives (its _final calls destroy()
  // and returns), and it emits 'close' only when closing succeeded. So 'close' must be awaited
  // explicitly, and raced against 'error'. Listeners go on before the pipeline starts.
  const closed = new Promise<void>((resolve, reject) => {
    ws.once('close', () => resolve());
    ws.once('error', reject);
  });
  closed.catch(() => { /* surfaced through the pipeline or the await below */ });

  let finalizeTimer: NodeJS.Timeout | undefined;
  let renaming = false;
  try {
    await guard(pipeline(source, counter, ws, { signal }));
    if (source.complete === false) throw new Error('Upload interrupted');
    finalizeTimer = setTimeout(() => ac.abort(new UploadFinalizeTimeoutError()), opts.finalizeTimeoutMs ?? UPLOAD_FINALIZE_TIMEOUT_MS);
    await guard(closed);
    await guard(copyMode(sftp, remotePath, tmp));
    renaming = true;
    await guard(renameOverwrite(sftp, tmp, remotePath));
  } catch (err) {
    const cause = signal.aborted && signal.reason instanceof Error ? signal.reason : err;
    // If the replace was cut off half way, the temporary file may hold the only copy of the data: keep it.
    const keepPart = cause instanceof UploadKeptPartError || (renaming && signal.aborted);
    if (!keepPart) {
      try { ws.destroy(); } catch { /* the connection is already gone */ }
      await removeQuietly(sftp, tmp, opts.cleanupTimeoutMs ?? UPLOAD_CLEANUP_TIMEOUT_MS);
    }
    throw cause;
  } finally {
    clearTimeout(finalizeTimer);
  }
}

const inFlight = new Map<string, number>();

/**
 * Reserves one of the user's upload slots. Returns a release function (safe to call more than
 * once), or null when the user already has the maximum number of uploads running. The count is
 * per process.
 */
export function acquireUploadSlot(userId: string, max = MAX_CONCURRENT_UPLOADS_PER_USER): (() => void) | null {
  const current = inFlight.get(userId) ?? 0;
  if (current >= max) return null;
  inFlight.set(userId, current + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (inFlight.get(userId) ?? 1) - 1;
    if (left <= 0) inFlight.delete(userId);
    else inFlight.set(userId, left);
  };
}
