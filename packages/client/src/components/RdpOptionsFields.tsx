import type { ReactNode } from 'react';
import {
  DEFAULT_PERFORMANCE_FLAGS,
  KEYBOARD_LAYOUTS,
  LOW_BANDWIDTH_PERFORMANCE_FLAGS,
  PERFORMANCE_FLAG_OPTIONS,
  performanceFeatureOn,
  setPerformanceFeature,
  type RdpOptions,
} from '../lib/rdpOptions';
import { MAX_VIRTUAL_MONITORS } from '../lib/rdpMonitors';

interface RdpOptionsFieldsProps {
  value: RdpOptions;
  onChange: (next: RdpOptions) => void;
}

function Switch({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; hint?: ReactNode }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="flex items-start gap-2.5 w-full text-left px-3 py-2 rounded border border-border bg-surface hover:bg-surface-hover transition-colors"
    >
      <span className={`relative mt-0.5 w-8 h-[18px] shrink-0 rounded-full transition-colors ${checked ? 'bg-accent' : 'bg-zinc-600'}`}>
        <span className={`absolute top-[2px] h-[14px] w-[14px] rounded-full bg-white transition-transform ${checked ? 'left-[16px]' : 'left-[2px]'}`} />
      </span>
      <span className="flex-1">
        <span className="block text-xs font-medium text-text-primary">{label}</span>
        {hint && <span className="block text-[11px] text-text-secondary mt-0.5 leading-tight">{hint}</span>}
      </span>
    </button>
  );
}

/** The RDP section of the connection editor. */
export function RdpOptionsFields({ value, onChange }: RdpOptionsFieldsProps) {
  const set = <K extends keyof RdpOptions>(key: K, v: RdpOptions[K]) => onChange({ ...value, [key]: v });

  return (
    <div className="flex flex-col gap-2">
      <label className="block text-xs font-medium text-text-secondary">Display</label>
      <Switch
        checked={value.h264}
        onChange={(v) => set('h264', v)}
        label="H.264 video"
        hint="Smoother video at lower bandwidth when the browser can decode H.264. Turn off if the picture shows artifacts."
      />

      <div className="rounded border border-border bg-surface px-3 py-2">
        <label className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-text-primary">Virtual monitors</span>
          <select
            value={value.monitors}
            onChange={(e) => set('monitors', Number(e.target.value))}
            className="px-2 py-1 bg-surface border border-border rounded text-xs text-text-primary focus:outline-hidden focus:ring-2 focus:ring-accent"
          >
            <option value={1}>1 (no split)</option>
            {Array.from({ length: MAX_VIRTUAL_MONITORS - 1 }, (_, i) => i + 2).map((n) => (
              <option key={n} value={n}>{n} side by side</option>
            ))}
          </select>
        </label>
        <p className="text-[11px] text-text-secondary mt-1 leading-tight">
          Splits the session window into side-by-side monitors, so Windows maximises and snaps windows per
          monitor — handy on an ultrawide screen. Resizing the window reconnects to re-apply the split.
        </p>
      </div>

      <div className="rounded border border-border bg-surface px-3 py-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-text-primary">Visual experience</span>
          <span className="flex gap-1">
            <button type="button" onClick={() => set('performanceFlags', LOW_BANDWIDTH_PERFORMANCE_FLAGS)}
              className="text-[11px] px-2 py-0.5 rounded border border-border text-text-secondary hover:bg-surface-hover">
              Low bandwidth
            </button>
            <button type="button" onClick={() => set('performanceFlags', DEFAULT_PERFORMANCE_FLAGS)}
              className="text-[11px] px-2 py-0.5 rounded border border-border text-text-secondary hover:bg-surface-hover">
              Default
            </button>
          </span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-1 mt-2">
          {PERFORMANCE_FLAG_OPTIONS.map((option) => {
            const on = performanceFeatureOn(value.performanceFlags, option);
            return (
              <label key={option.bit} className="flex items-center gap-2 text-xs text-text-secondary cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={on}
                  onChange={(e) => set('performanceFlags', setPerformanceFeature(value.performanceFlags, option, e.target.checked))}
                  className="accent-accent"
                />
                {option.label}
              </label>
            );
          })}
        </div>
        <p className="text-[11px] text-text-secondary mt-1.5 leading-tight">
          Fewer effects means less to send over a slow link. Applies at the next connection.
        </p>
      </div>

      <label className="block text-xs font-medium text-text-secondary mt-1">Devices</label>
      <div className="rounded border border-border bg-surface px-3 py-2">
        <label className="flex items-center justify-between gap-2">
          <span className="text-xs font-medium text-text-primary">Keyboard layout</span>
          <select
            value={value.keyboardLayout}
            onChange={(e) => set('keyboardLayout', Number(e.target.value))}
            className="max-w-[60%] px-2 py-1 bg-surface border border-border rounded text-xs text-text-primary focus:outline-hidden focus:ring-2 focus:ring-accent"
          >
            {!KEYBOARD_LAYOUTS.some((l) => l.id === value.keyboardLayout) && (
              <option value={value.keyboardLayout}>Custom (0x{value.keyboardLayout.toString(16).padStart(8, '0')})</option>
            )}
            {KEYBOARD_LAYOUTS.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
          </select>
        </label>
        <p className="text-[11px] text-text-secondary mt-1 leading-tight">
          The layout Windows uses for this session. Pick the layout of your physical keyboard so keys type what
          they show; the Unicode keyboard switch in the session works around a mismatch instead.
        </p>
      </div>
      <Switch
        checked={value.driveRedirection}
        onChange={(v) => set('driveRedirection', v)}
        label="Browser drive"
        hint={
          <>
            Shows a drive stored in your browser as <span className="font-mono">Browser on gatwy</span> in the
            remote File Explorer. The remote host can read and write everything in it, so only enable this for hosts
            you trust. Needs a browser with a private file system; an administrator can turn it off for everyone.
          </>
        }
      />
    </div>
  );
}
