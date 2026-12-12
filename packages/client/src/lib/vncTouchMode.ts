import { loadTouchMode, saveTouchMode, type TouchMode } from './touchMode';

export type VncTouchMode = TouchMode;

export function loadVncTouchMode(): VncTouchMode {
  return loadTouchMode('vnc');
}

export function saveVncTouchMode(mode: VncTouchMode): void {
  saveTouchMode('vnc', mode);
}
