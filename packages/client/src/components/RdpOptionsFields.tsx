import { useState, type ReactNode } from 'react';
import {
  KEYBOARD_LAYOUTS,
  PERFORMANCE_FLAG_OPTIONS,
  QUALITY_PRESETS,
  performanceFeatureOn,
  qualityPresetOf,
  rdpSectionSummaries,
  setPerformanceFeature,
  type QualityPreset,
  type RdpOptions,
} from '../lib/rdpOptions';
import { MAX_VIRTUAL_MONITORS } from '../lib/rdpMonitors';

interface RdpOptionsFieldsProps {
  value: RdpOptions;
  onChange: (next: RdpOptions) => void;
  /** The connection's TLS certificate validation (stored as skipCertValidation, not in RdpOptions). */
  validateCertificate: boolean;
  onValidateCertificateChange: (validate: boolean) => void;
}

const selectCls = 'px-2 py-1 bg-surface border border-border rounded text-xs text-text-primary focus:outline-hidden focus:ring-2 focus:ring-accent';

/** An ⓘ that shows its explanation on hover. */
function Info({ text }: { text: string }) {
  return (
    <span title={text} aria-label={text} className="ml-1 inline-flex w-3.5 h-3.5 items-center justify-center rounded-full border border-text-secondary/50 text-[9px] text-text-secondary cursor-help align-middle">
      i
    </span>
  );
}

/** A collapsed-by-default section whose header lists what differs from the defaults. */
function Section({ title, summary, children }: { title: string; summary: string; children: ReactNode }) {
  return (
    <details className="group rounded border border-border bg-surface">
      <summary className="flex items-center gap-2 px-3 py-2 cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden">
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"
          className="text-text-secondary transition-transform group-open:rotate-90 shrink-0">
          <polyline points="9 6 15 12 9 18" />
        </svg>
        <span className="text-xs font-medium text-text-primary">{title}</span>
        {summary && <span className="text-xs text-text-secondary truncate">— {summary}</span>}
      </summary>
      <div className="flex flex-col gap-2.5 px-3 pb-3 pt-1">{children}</div>
    </details>
  );
}

function Row({ label, info, children }: { label: string; info: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-xs text-text-primary">{label}<Info text={info} /></span>
      {children}
    </div>
  );
}

function Switch({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} onClick={() => onChange(!checked)}
      className={`relative w-8 h-[18px] shrink-0 rounded-full transition-colors ${checked ? 'bg-accent' : 'bg-zinc-600'}`}>
      <span className={`absolute top-[2px] h-[14px] w-[14px] rounded-full bg-white transition-transform ${checked ? 'left-[16px]' : 'left-[2px]'}`} />
    </button>
  );
}

/** The RDP settings of the connection editor: Display, Performance, Devices and Security, each collapsed. */
export function RdpOptionsFields({ value, onChange, validateCertificate, onValidateCertificateChange }: RdpOptionsFieldsProps) {
  const set = <K extends keyof RdpOptions>(key: K, v: RdpOptions[K]) => onChange({ ...value, [key]: v });
  const summary = rdpSectionSummaries(value);
  const matchedPreset = qualityPresetOf(value.performanceFlags);
  // "Custom" stays chosen while its checkboxes are being edited, even if they happen to match a preset.
  const [customChosen, setCustomChosen] = useState(matchedPreset === 'custom');
  const preset: QualityPreset = customChosen ? 'custom' : matchedPreset;

  const choosePreset = (id: QualityPreset) => {
    if (id === 'custom') { setCustomChosen(true); return; }
    setCustomChosen(false);
    set('performanceFlags', QUALITY_PRESETS.find((p) => p.id === id)!.flags);
  };

  return (
    <div className="flex flex-col gap-2">
      <Section title="Display" summary={summary.display}>
        <Row label="Monitors" info="Splits the session window into side-by-side monitors, so Windows maximises and snaps windows per monitor (handy on an ultrawide screen). Resizing the window reconnects to re-apply the split.">
          <select value={value.monitors} onChange={(e) => set('monitors', Number(e.target.value))} className={selectCls}>
            <option value={1}>1</option>
            {Array.from({ length: MAX_VIRTUAL_MONITORS - 1 }, (_, i) => i + 2).map((n) => (
              <option key={n} value={n}>{n} side by side</option>
            ))}
          </select>
        </Row>
        <Row label="H.264 video" info="Smoother video at lower bandwidth when the browser can decode H.264. Turn off if the picture shows artifacts.">
          <Switch checked={value.h264} onChange={(v) => set('h264', v)} label="H.264 video" />
        </Row>
        <Row label="Sharp text on high-resolution screens" info="On a Retina, 4K or other high-density screen, asks Windows for the screen's full resolution and a matching display scale (such as 200%), so text and icons stay the same size but sharp. Sends up to four times the pixels, so it needs more bandwidth and makes recordings larger. Does nothing on an ordinary screen.">
          <Switch checked={value.hiDpi} onChange={(v) => set('hiDpi', v)} label="Sharp text on high-resolution screens" />
        </Row>
      </Section>

      <Section title="Performance" summary={summary.performance}>
        <Row label="Quality" info="Visual effects Windows draws for this session. Fewer effects means less to send over a slow link. Applies at the next connection.">
          <select value={preset} onChange={(e) => choosePreset(e.target.value as QualityPreset)} className={selectCls}>
            {QUALITY_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            <option value="custom">Custom</option>
          </select>
        </Row>
        {preset === 'custom' && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-1">
            {PERFORMANCE_FLAG_OPTIONS.map((option) => (
              <label key={option.bit} className="flex items-center gap-2 text-xs text-text-secondary cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={performanceFeatureOn(value.performanceFlags, option)}
                  onChange={(e) => set('performanceFlags', setPerformanceFeature(value.performanceFlags, option, e.target.checked))}
                  className="accent-accent"
                />
                {option.label}
              </label>
            ))}
          </div>
        )}
      </Section>

      <Section title="Devices" summary={summary.devices}>
        <Row label="Keyboard layout" info="The layout Windows uses for this session. Pick the layout of your physical keyboard so keys type what they show.">
          <select value={value.keyboardLayout} onChange={(e) => set('keyboardLayout', Number(e.target.value))} className={`${selectCls} max-w-[60%]`}>
            {!KEYBOARD_LAYOUTS.some((l) => l.id === value.keyboardLayout) && (
              <option value={value.keyboardLayout}>Custom (0x{value.keyboardLayout.toString(16).padStart(8, '0')})</option>
            )}
            {KEYBOARD_LAYOUTS.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
          </select>
        </Row>
        <Row label="Audio" info="Plays the remote computer's sound in the browser. Turn off to never open the audio channel for this connection, which saves bandwidth. When on, each user can still mute it from the session panel.">
          <Switch checked={value.audio} onChange={(v) => set('audio', v)} label="Audio" />
        </Row>
        <Row label="Browser drive" info="Shows a drive stored in your browser as &quot;Browser on gatwy&quot; in the remote File Explorer; the remote host can read and write everything in it. Needs a browser with a private file system; an administrator can turn it off for everyone.">
          <Switch checked={value.driveRedirection} onChange={(v) => set('driveRedirection', v)} label="Browser drive" />
        </Row>
      </Section>

      <Section title="Security" summary={validateCertificate ? 'certificate validation on' : ''}>
        <Row label="Validate TLS certificate" info="On: only connects if the host has a valid, trusted TLS certificate. Off (default): accepts any certificate, suitable for self-signed certificates in trusted networks.">
          <Switch checked={validateCertificate} onChange={onValidateCertificateChange} label="Validate TLS certificate" />
        </Row>
      </Section>
    </div>
  );
}
