export type TouchMode = 'touchscreen' | 'touchpad';

/** Remembered per protocol on this device. */
export type TouchModeProtocol = 'vnc' | 'rdp';

const storageKey = (protocol: TouchModeProtocol) => `gatwy.${protocol}.touchMode`;

export function loadTouchMode(protocol: TouchModeProtocol): TouchMode {
  try {
    const v = localStorage.getItem(storageKey(protocol));
    if (v === 'touchpad' || v === 'touchscreen') return v;
  } catch { /* ignore */ }
  return 'touchscreen';
}

export function saveTouchMode(protocol: TouchModeProtocol, mode: TouchMode): void {
  try {
    localStorage.setItem(storageKey(protocol), mode);
  } catch { /* ignore */ }
}
