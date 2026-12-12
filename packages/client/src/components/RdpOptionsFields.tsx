import type { ReactNode } from 'react';
import type { RdpOptions } from '../lib/rdpOptions';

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
    </div>
  );
}
