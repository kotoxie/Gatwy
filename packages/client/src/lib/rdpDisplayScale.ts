// Sharp RDP on high-density screens: ask for the desktop in device pixels and have Windows scale its
// user interface to match, as a native client does on a Retina or 4K display.

/** The display scales Windows offers, in percent. */
export const WINDOWS_SCALES = [100, 125, 150, 175, 200, 225, 250, 300, 350, 400, 450, 500] as const;

/** Largest desktop width or height Display Control accepts (MS-RDPEDISP 2.2.2.2.1). */
export const MAX_DESKTOP_DIMENSION = 8192;

export interface DisplayScale {
  /** Device pixels per CSS pixel of the session canvas; 1 when the session is not scaled. */
  ratio: number;
  /** The Windows display scale to ask for, in percent; 100 when the session is not scaled. */
  percent: number;
}

export const UNSCALED: DisplayScale = { ratio: 1, percent: 100 };

function nearestWindowsScale(ratio: number): number {
  const want = ratio * 100;
  let best: number = WINDOWS_SCALES[0];
  for (const s of WINDOWS_SCALES) if (Math.abs(s - want) < Math.abs(best - want)) best = s;
  return best;
}

/**
 * The scale for a session of cssWidth × cssHeight CSS pixels on a screen with this devicePixelRatio.
 * Unscaled when turned off, on an ordinary screen, or when the ratio is closer to 100% than to 125%
 * (a browser zoom of 110%, say); otherwise the canvas uses device pixels, held to what Display Control
 * accepts, and Windows gets the nearest scale it offers.
 */
export function displayScale(devicePixelRatio: number, enabled: boolean, cssWidth: number, cssHeight: number): DisplayScale {
  if (!enabled || !Number.isFinite(devicePixelRatio) || devicePixelRatio <= 1) return UNSCALED;
  const largest = Math.max(cssWidth, cssHeight, 1);
  const ratio = Math.min(devicePixelRatio, WINDOWS_SCALES[WINDOWS_SCALES.length - 1] / 100, MAX_DESKTOP_DIMENSION / largest);
  const percent = nearestWindowsScale(ratio);
  return percent === 100 ? UNSCALED : { ratio, percent };
}

/** The desktop size in device pixels for a canvas of cssWidth × cssHeight CSS pixels. */
export function desktopPixels(cssWidth: number, cssHeight: number, scale: DisplayScale): { width: number; height: number } {
  return { width: Math.round(cssWidth * scale.ratio), height: Math.round(cssHeight * scale.ratio) };
}

/**
 * The physical size, in millimetres, that `pixels` take at this Windows scale: 96 pixels to the inch at
 * 100%, held to the 10 to 10,000 mm a server reads (MS-RDPEDISP 2.2.2.2.1). Sent with a resize, it stops
 * a server from ignoring the scale, as Windows Server 2025 does when the physical size is missing.
 */
export function physicalMillimetres(pixels: number, percent: number): number {
  const mm = Math.round((pixels * 25.4) / (96 * (percent / 100)));
  return Math.min(10_000, Math.max(10, mm));
}

/**
 * A cursor image for CSS, at its size in CSS pixels. The server draws pointers for its own scale, so at 200%
 * a 32-pixel arrow arrives as 64 device pixels, and CSS would show it at 64 CSS pixels: twice too big.
 */
export function cssCursorSize(width: number, height: number, hotspotX: number, hotspotY: number, ratio: number) {
  if (!(ratio > 1)) return { width, height, hotspotX, hotspotY };
  return {
    width: Math.max(1, Math.round(width / ratio)),
    height: Math.max(1, Math.round(height / ratio)),
    hotspotX: Math.round(hotspotX / ratio),
    hotspotY: Math.round(hotspotY / ratio),
  };
}
