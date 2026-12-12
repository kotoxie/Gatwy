// Per-connection RDP options, stored in a connection's extra_config_json and handed to the browser,
// which applies them to IronRDP. Only the fields below are ever validated or returned.

/** What the browser receives with GET /connections/:id/session for an RDP connection. */
export interface RdpSessionOptions {
  /** Offer H.264 on the graphics pipeline (the browser still needs a WebCodecs decoder for it). */
  h264: boolean;
}

/** Returns an error message, or null when every RDP field present is valid. */
export function validateRdpExtra(cfg: unknown): string | null {
  if (cfg === null || cfg === undefined) return null;
  if (typeof cfg !== 'object' || Array.isArray(cfg)) return 'Invalid RDP options';
  const c = cfg as Record<string, unknown>;
  if (c.h264 !== undefined && typeof c.h264 !== 'boolean') return 'Invalid RDP option: h264';
  return null;
}

/** Read the options from a stored extra_config_json, falling back to defaults for anything missing or malformed. */
export function rdpSessionOptions(extraConfigJson: string | null): RdpSessionOptions {
  let c: Record<string, unknown> = {};
  try {
    const parsed = extraConfigJson ? JSON.parse(extraConfigJson) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) c = parsed as Record<string, unknown>;
  } catch { /* defaults */ }
  return {
    h264: c.h264 !== false,
  };
}
