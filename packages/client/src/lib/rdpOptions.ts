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
/** Every visual effect on, including font smoothing and desktop composition. */
export const BEST_QUALITY_PERFORMANCE_FLAGS = 0x180;

export type QualityPreset = 'default' | 'low' | 'best' | 'custom';

export const QUALITY_PRESETS: { id: Exclude<QualityPreset, 'custom'>; label: string; flags: number }[] = [
  { id: 'default', label: 'Default', flags: DEFAULT_PERFORMANCE_FLAGS },
  { id: 'low', label: 'Low bandwidth', flags: LOW_BANDWIDTH_PERFORMANCE_FLAGS },
  { id: 'best', label: 'Best quality', flags: BEST_QUALITY_PERFORMANCE_FLAGS },
];

/** The preset these flags correspond to, or 'custom'. */
export function qualityPresetOf(flags: number): QualityPreset {
  return QUALITY_PRESETS.find((p) => p.flags === flags)?.id ?? 'custom';
}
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
  /** Windows input locale identifier to ask for, such as 0x409 (US); 0 leaves the server's default. */
  keyboardLayout: number;
  /** Play the host's sound in the browser (each user can still mute it in the session panel). */
  audio: boolean;
  /** On a high-density screen, ask for the desktop in device pixels with a matching Windows scale. */
  hiDpi: boolean;
}

/** Common Windows keyboard layouts, as input locale identifiers. 0 keeps the server's own default. */
export const KEYBOARD_LAYOUTS: { id: number; label: string }[] = [
  { id: 0x0, label: 'Server default' },
  { id: 0x0409, label: 'English (United States)' },
  { id: 0x20409, label: 'English (US International)' },
  { id: 0x0809, label: 'English (United Kingdom)' },
  { id: 0x1009, label: 'French (Canada)' },
  { id: 0x11009, label: 'Canadian Multilingual' },
  { id: 0x0407, label: 'German' },
  { id: 0x0807, label: 'German (Switzerland)' },
  { id: 0x040c, label: 'French' },
  { id: 0x080c, label: 'French (Belgium)' },
  { id: 0x100c, label: 'French (Switzerland)' },
  { id: 0x0410, label: 'Italian' },
  { id: 0x040a, label: 'Spanish' },
  { id: 0x080a, label: 'Spanish (Latin America)' },
  { id: 0x0816, label: 'Portuguese (Portugal)' },
  { id: 0x0416, label: 'Portuguese (Brazil, ABNT)' },
  { id: 0x0413, label: 'Dutch' },
  { id: 0x0406, label: 'Danish' },
  { id: 0x0414, label: 'Norwegian' },
  { id: 0x041d, label: 'Swedish' },
  { id: 0x040b, label: 'Finnish' },
  { id: 0x0415, label: 'Polish' },
  { id: 0x0405, label: 'Czech' },
  { id: 0x040e, label: 'Hungarian' },
  { id: 0x0408, label: 'Greek' },
  { id: 0x041f, label: 'Turkish (Q)' },
  { id: 0x0419, label: 'Russian' },
  { id: 0x0422, label: 'Ukrainian' },
  { id: 0x040d, label: 'Hebrew' },
  { id: 0x0401, label: 'Arabic' },
  { id: 0x0411, label: 'Japanese' },
  { id: 0x0412, label: 'Korean' },
  { id: 0x0804, label: 'Chinese (Simplified)' },
  { id: 0x0404, label: 'Chinese (Traditional)' },
];

function isKeyboardLayout(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffffffff;
}

export const DEFAULT_RDP_OPTIONS: RdpOptions = {
  h264: true,
  performanceFlags: DEFAULT_PERFORMANCE_FLAGS,
  monitors: 1,
  driveRedirection: false,
  keyboardLayout: 0,
  audio: true,
  hiDpi: false,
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
    keyboardLayout: isKeyboardLayout(c.keyboardLayout) ? c.keyboardLayout : 0,
    audio: c.audio !== false,
    hiDpi: c.hiDpi === true,
  };
}

/** The extraConfig to store: only what differs from the defaults, so older rows and new ones read alike. */
export function rdpOptionsToExtra(opts: RdpOptions): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!opts.h264) out.h264 = false;
  if (opts.performanceFlags !== DEFAULT_PERFORMANCE_FLAGS) out.performanceFlags = opts.performanceFlags;
  if (opts.monitors !== 1) out.monitors = opts.monitors;
  if (opts.driveRedirection) out.driveRedirection = true;
  if (opts.keyboardLayout !== 0) out.keyboardLayout = opts.keyboardLayout;
  if (!opts.audio) out.audio = false;
  if (opts.hiDpi) out.hiDpi = true;
  return out;
}

/** What a collapsed editor section shows next to its title: only the settings changed from the defaults. */
export function rdpSectionSummaries(opts: RdpOptions): { display: string; performance: string; devices: string } {
  const display: string[] = [];
  if (opts.monitors > 1) display.push(`${opts.monitors} monitors`);
  if (!opts.h264) display.push('H.264 off');
  if (opts.hiDpi) display.push('sharp text');

  const preset = qualityPresetOf(opts.performanceFlags);
  const performance = preset === 'default'
    ? ''
    : preset === 'custom' ? 'Custom' : QUALITY_PRESETS.find((p) => p.id === preset)!.label;

  const devices: string[] = [];
  if (opts.keyboardLayout !== 0) {
    const known = KEYBOARD_LAYOUTS.find((l) => l.id === opts.keyboardLayout);
    devices.push(known ? `${known.label} keyboard` : 'custom keyboard');
  }
  if (!opts.audio) devices.push('audio off');
  if (opts.driveRedirection) devices.push('browser drive');

  return { display: display.join(', '), performance, devices: devices.join(', ') };
}
