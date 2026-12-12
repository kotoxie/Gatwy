// Per-connection RDP options: edited in the connection editor, stored in extraConfig, applied by RdpSession.
// The server validates the same fields (packages/server/src/services/rdpOptions.ts).

import { MAX_VIRTUAL_MONITORS } from './rdpMonitors';

/**
 * The visual-experience switches, as TS_PERF_* bits of the Extended Info Packet (MS-RDPBCGR 2.2.1.11.1.1.1).
 * Most bits turn a feature off ('disable'); font smoothing and desktop composition turn one on ('enable').
 * The editor shows each as "feature on", whichever way its bit works.
 */
export const PERFORMANCE_FLAG_OPTIONS = [
  { bit: 0x001, kind: 'disable', label: 'Desktop wallpaper' },
  { bit: 0x002, kind: 'disable', label: 'Window contents while dragging' },
  { bit: 0x004, kind: 'disable', label: 'Menu and window animations' },
  { bit: 0x008, kind: 'disable', label: 'Visual styles' },
  { bit: 0x020, kind: 'disable', label: 'Cursor shadow' },
  { bit: 0x040, kind: 'disable', label: 'Cursor blinking' },
  { bit: 0x080, kind: 'enable', label: 'Font smoothing' },
  { bit: 0x100, kind: 'enable', label: 'Desktop composition' },
] as const;

/** What IronRDP sends by default: no full-window drag, no menu animations, font smoothing on. */
export const DEFAULT_PERFORMANCE_FLAGS = 0x086;
/** Every visual effect off: the leanest picture for a slow link. */
export const LOW_BANDWIDTH_PERFORMANCE_FLAGS = 0x06f;
const PERFORMANCE_FLAGS_MASK = 0x1ef;

/** Whether the feature behind a switch is shown with these flags. */
export function performanceFeatureOn(flags: number, option: (typeof PERFORMANCE_FLAG_OPTIONS)[number]): boolean {
  const set = (flags & option.bit) !== 0;
  return option.kind === 'enable' ? set : !set;
}

/** The flags with one feature switched on or off. */
export function setPerformanceFeature(flags: number, option: (typeof PERFORMANCE_FLAG_OPTIONS)[number], on: boolean): number {
  const setBit = option.kind === 'enable' ? on : !on;
  return setBit ? flags | option.bit : flags & ~option.bit;
}

export interface RdpOptions {
  /** Offer H.264 video when the browser can decode it. */
  h264: boolean;
  /** TS_PERF_* visual-experience flags. */
  performanceFlags: number;
  /** Side-by-side virtual monitors the canvas is split into (1 = no split). */
  monitors: number;
  /** Redirect the browser drive to the host (an admin can still disallow it for everyone). */
  driveRedirection: boolean;
}

export const DEFAULT_RDP_OPTIONS: RdpOptions = {
  h264: true,
  performanceFlags: DEFAULT_PERFORMANCE_FLAGS,
  monitors: 1,
  driveRedirection: false,
};

function isMonitorCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_VIRTUAL_MONITORS;
}

function isPerformanceFlags(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && (v & ~PERFORMANCE_FLAGS_MASK) === 0;
}

/** Read the options from a connection's extraConfig, defaulting anything missing. */
export function rdpOptionsFromExtra(extra: Record<string, unknown> | null | undefined): RdpOptions {
  const c = extra ?? {};
  return {
    h264: c.h264 !== false,
    performanceFlags: isPerformanceFlags(c.performanceFlags) ? c.performanceFlags : DEFAULT_PERFORMANCE_FLAGS,
    monitors: isMonitorCount(c.monitors) ? c.monitors : 1,
    driveRedirection: c.driveRedirection === true,
  };
}

/** The extraConfig to store: only what differs from the defaults, so older rows and new ones read alike. */
export function rdpOptionsToExtra(opts: RdpOptions): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!opts.h264) out.h264 = false;
  if (opts.performanceFlags !== DEFAULT_PERFORMANCE_FLAGS) out.performanceFlags = opts.performanceFlags;
  if (opts.monitors !== 1) out.monitors = opts.monitors;
  if (opts.driveRedirection) out.driveRedirection = true;
  return out;
}
