// Virtual monitors: one gatwy canvas split into side-by-side monitors, so Windows maximises and snaps
// windows per monitor (handy on an ultrawide screen). IronRDP sends the layout when connecting.

export interface MonitorRect {
  left: number;
  top: number;
  /** Inclusive. */
  right: number;
  /** Inclusive. */
  bottom: number;
  primary: boolean;
}

export const MAX_VIRTUAL_MONITORS = 4;
/** Windows will not take a monitor narrower than this. */
const MIN_MONITOR_WIDTH = 200;

/**
 * Split a desktop of width x height into `count` side-by-side monitors, the leftmost primary at (0, 0).
 * Widths are even (as RDP display layouts expect), the last monitor takes what is left over.
 * Returns null when no split applies: one monitor, or too narrow a desktop to split.
 */
export function splitMonitors(width: number, height: number, count: number): MonitorRect[] | null {
  const n = Math.floor(count);
  if (!(n > 1) || n > MAX_VIRTUAL_MONITORS) return null;
  const w = Math.floor(width);
  const h = Math.floor(height);
  if (h < MIN_MONITOR_WIDTH) return null;
  const each = Math.floor(w / n / 2) * 2;
  if (each < MIN_MONITOR_WIDTH) return null;
  return Array.from({ length: n }, (_, i) => {
    const left = i * each;
    const right = i === n - 1 ? w - 1 : left + each - 1;
    return { left, top: 0, right, bottom: h - 1, primary: i === 0 };
  });
}

/** Whether a new canvas size differs enough from the one the layout was built for to rebuild it. */
export function layoutNeedsRebuild(built: { width: number; height: number }, now: { width: number; height: number }): boolean {
  return Math.abs(built.width - now.width) > 8 || Math.abs(built.height - now.height) > 8;
}
