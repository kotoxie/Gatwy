// Per-connection RDP options, stored in a connection's extra_config_json and handed to the browser,
// which applies them to IronRDP. Only the fields below are ever validated or returned.

/**
 * TS_PERF_* bits of the Extended Info Packet (MS-RDPBCGR 2.2.1.11.1.1.1), without TS_PERF_RESERVED1 (0x10).
 * Default: what IronRDP sends without the extension (no full-window drag, no menu animations, font smoothing).
 */
export const PERFORMANCE_FLAGS_MASK = 0x1ef;
export const DEFAULT_PERFORMANCE_FLAGS = 0x86;

/** What the browser receives with GET /connections/:id/session for an RDP connection. */
export interface RdpSessionOptions {
  /** Offer H.264 on the graphics pipeline (the browser still needs a WebCodecs decoder for it). */
  h264: boolean;
  /** TS_PERF_* visual-experience flags. */
  performanceFlags: number;
  /** Side-by-side virtual monitors the browser splits its canvas into (1 = no split). */
  monitors: number;
  /**
   * Redirect the browser-private drive to the host: set on the connection AND allowed by the admin.
   * The browser enforces it (the drive is served by the page, inside the end-to-end RDP TLS session).
   */
  drive: boolean;
  /** Windows input locale identifier to ask for, such as 0x409 (US); 0 leaves the server's default. */
  keyboardLayout: number;
  /** Request the audio channel so the browser can play the host's sound (each user can still mute it). */
  audio: boolean;
  /** On a high-density screen, the browser asks for the desktop in device pixels with a matching Windows scale. */
  hiDpi: boolean;
}

function isKeyboardLayout(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffffffff;
}

export const MAX_VIRTUAL_MONITORS = 4;

function isMonitorCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_VIRTUAL_MONITORS;
}

function isPerformanceFlags(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && (v & ~PERFORMANCE_FLAGS_MASK) === 0;
}

/** Returns an error message, or null when every RDP field present is valid. */
export function validateRdpExtra(cfg: unknown): string | null {
  if (cfg === null || cfg === undefined) return null;
  if (typeof cfg !== 'object' || Array.isArray(cfg)) return 'Invalid RDP options';
  const c = cfg as Record<string, unknown>;
  if (c.h264 !== undefined && typeof c.h264 !== 'boolean') return 'Invalid RDP option: h264';
  if (c.performanceFlags !== undefined && !isPerformanceFlags(c.performanceFlags)) {
    return 'Invalid RDP option: performanceFlags';
  }
  if (c.monitors !== undefined && !isMonitorCount(c.monitors)) return 'Invalid RDP option: monitors';
  if (c.driveRedirection !== undefined && typeof c.driveRedirection !== 'boolean') {
    return 'Invalid RDP option: driveRedirection';
  }
  if (c.keyboardLayout !== undefined && !isKeyboardLayout(c.keyboardLayout)) return 'Invalid RDP option: keyboardLayout';
  if (c.audio !== undefined && typeof c.audio !== 'boolean') return 'Invalid RDP option: audio';
  if (c.hiDpi !== undefined && typeof c.hiDpi !== 'boolean') return 'Invalid RDP option: hiDpi';
  return null;
}

/**
 * Read the options from a stored extra_config_json, falling back to defaults for anything missing or malformed.
 * `driveAllowed` is the admin setting rdp.drive_redirection_enabled.
 */
export function rdpSessionOptions(extraConfigJson: string | null, driveAllowed = true): RdpSessionOptions {
  let c: Record<string, unknown> = {};
  try {
    const parsed = extraConfigJson ? JSON.parse(extraConfigJson) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) c = parsed as Record<string, unknown>;
  } catch { /* defaults */ }
  return {
    h264: c.h264 !== false,
    performanceFlags: isPerformanceFlags(c.performanceFlags) ? c.performanceFlags : DEFAULT_PERFORMANCE_FLAGS,
    monitors: isMonitorCount(c.monitors) ? c.monitors : 1,
    drive: driveAllowed && c.driveRedirection === true,
    keyboardLayout: isKeyboardLayout(c.keyboardLayout) ? c.keyboardLayout : 0,
    audio: c.audio !== false,
    hiDpi: c.hiDpi === true,
  };
}
