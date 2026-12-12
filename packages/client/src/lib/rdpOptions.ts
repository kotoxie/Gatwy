// Per-connection RDP options: edited in the connection editor, stored in extraConfig, applied by RdpSession.
// The server validates the same fields (packages/server/src/services/rdpOptions.ts).

export interface RdpOptions {
  /** Offer H.264 video when the browser can decode it. */
  h264: boolean;
}

export const DEFAULT_RDP_OPTIONS: RdpOptions = {
  h264: true,
};

/** Read the options from a connection's extraConfig, defaulting anything missing. */
export function rdpOptionsFromExtra(extra: Record<string, unknown> | null | undefined): RdpOptions {
  const c = extra ?? {};
  return {
    h264: c.h264 !== false,
  };
}

/** The extraConfig to store: only what differs from the defaults, so older rows and new ones read alike. */
export function rdpOptionsToExtra(opts: RdpOptions): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!opts.h264) out.h264 = false;
  return out;
}
