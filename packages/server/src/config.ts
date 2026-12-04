import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Normalizes a reverse-proxy path prefix (e.g. for Traefik `PathPrefix('/sys/ftp')` routing):
 * always starts with a single leading `/`, never ends with a trailing `/`. Defaults to `'/'`
 * (root) when BASE_PATH is unset — `'/'` is the explicit "no prefix" sentinel; use
 * `config.basePathPrefix` (below) when concatenating onto a sub-path, which treats `'/'` the
 * same as `''` so you never get a doubled leading `/`.
 */
export function normalizeBasePath(raw: string | undefined): string {
  if (!raw) return '/';
  let p = raw.trim();
  if (!p || p === '/') return '/';
  if (!p.startsWith('/')) p = `/${p}`;
  while (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  // The prefix is injected into HTML and Express route patterns, so only plain path segments are safe.
  if (!/^(\/[A-Za-z0-9._~-]+)+$/.test(p) || p.split('/').some((s) => s === '.' || s === '..')) {
    throw new Error(`Invalid BASE_PATH "${raw}": use plain path segments such as /sys/ftp`);
  }
  return p;
}

/** Default cap for a single SFTP upload (2 GiB). */
export const DEFAULT_SFTP_UPLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/**
 * Parses SFTP_UPLOAD_MAX_BYTES: a plain positive integer number of bytes. Anything else
 * (unset, empty, zero, negative, decimal, text) falls back to the default.
 */
export function parseUploadMaxBytes(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_SFTP_UPLOAD_MAX_BYTES;
  const value = raw.trim();
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0) {
    console.warn(`[Gatwy] Invalid SFTP_UPLOAD_MAX_BYTES "${raw}": using the default of ${DEFAULT_SFTP_UPLOAD_MAX_BYTES} bytes`);
    return DEFAULT_SFTP_UPLOAD_MAX_BYTES;
  }
  return Number(value);
}

export const config = {
  port: parseInt(process.env.PORT || '7443', 10),
  dataDir: process.env.DATA_DIR || path.resolve(__dirname, '../../..', 'data'),
  tlsCertPath: process.env.TLS_CERT_PATH || '',
  tlsKeyPath: process.env.TLS_KEY_PATH || '',
  jwtSecret: process.env.JWT_SECRET || '',
  sessionTimeout: process.env.SESSION_TIMEOUT || '90d',
  // Reverse-proxy path prefix Gatwy is served under, e.g. '/sys/ftp'. Defaults to '/' (root),
  basePath: normalizeBasePath(process.env.BASE_PATH),
  // Largest single file the SFTP upload route streams to the target host (bytes).
  uploadMaxBytes: parseUploadMaxBytes(process.env.SFTP_UPLOAD_MAX_BYTES),

  get dbPath() {
    return path.join(this.dataDir, 'gatwy.db');
  },
  get certsDir() {
    return path.join(this.dataDir, 'certs');
  },
  get recordingsDir() {
    return path.join(this.dataDir, 'recordings');
  },
  get logsDir() {
    return path.join(this.dataDir, 'logs');
  },
  get jwtSecretPath() {
    return path.join(this.dataDir, 'jwt.secret');
  },
  get clientDir() {
    return path.resolve(__dirname, '../../client/dist');
  },
  // `basePath` with the root sentinel ('/') converted to '' — safe to concatenate directly
  // onto a sub-path (`${config.basePathPrefix}/api/v1/...`) without a doubled leading '/'.
  get basePathPrefix() {
    return this.basePath === '/' ? '' : this.basePath;
  },
};
