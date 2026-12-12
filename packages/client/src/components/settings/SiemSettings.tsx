import { useEffect, useState, type FormEvent } from 'react';
import { showToast } from '../../hooks/useToast';
import { useTimezone } from '../../hooks/useTimezone';
import { formatDate as formatDateTz } from '../../utils/formatDate';
import { Toggle } from './GlobalSettings';

type Transport = 'udp' | 'tcp' | 'tls';

interface SiemConfig {
  enabled: boolean;
  host: string;
  port: number;
  transport: Transport;
  facility: number;
  hostname: string;
  tlsRejectUnauthorized: boolean;
  tlsCa: string;
}

interface SiemStatus {
  sent: number;
  dropped: number;
  queued: number;
  connected: boolean;
  lastSentAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
}

const FACILITY_NAMES: Record<number, string> = {
  1: 'user', 4: 'auth', 10: 'authpriv', 13: 'log audit',
  16: 'local0', 17: 'local1', 18: 'local2', 19: 'local3', 20: 'local4', 21: 'local5', 22: 'local6', 23: 'local7',
};

const DEFAULT_PORTS: Record<Transport, number> = { udp: 514, tcp: 514, tls: 6514 };

/** Forwarding of the audit log to a SIEM as RFC 5424 syslog (settings.manage only). */
export function SiemSettings() {
  const timezone = useTimezone();
  const [config, setConfig] = useState<SiemConfig | null>(null);
  const [status, setStatus] = useState<SiemStatus | null>(null);
  const [facilities, setFacilities] = useState<number[]>([]);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);

  async function load() {
    const res = await fetch('/api/v1/settings/siem', { credentials: 'include' });
    if (!res.ok) return;
    const d = await res.json() as { config: SiemConfig; status: SiemStatus; facilities: number[] };
    setConfig(d.config);
    setStatus(d.status);
    setFacilities(d.facilities);
  }

  useEffect(() => { void load(); }, []);

  if (!config) return <p className="text-text-secondary text-sm">Loading…</p>;

  const update = (patch: Partial<SiemConfig>) => setConfig((c) => (c ? { ...c, ...patch } : c));

  function changeTransport(transport: Transport) {
    // Follow the usual port for the transport unless the admin typed their own.
    const port = config!.port === DEFAULT_PORTS[config!.transport] ? DEFAULT_PORTS[transport] : config!.port;
    update({ transport, port });
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await fetch('/api/v1/settings/siem', {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(config),
      });
      const d = await res.json().catch(() => ({})) as { config?: SiemConfig; status?: SiemStatus; error?: string };
      if (!res.ok) { showToast(d.error ?? 'Save failed.', 'error'); return; }
      if (d.config) setConfig(d.config);
      if (d.status) setStatus(d.status);
      showToast('Saved.', 'success');
    } catch {
      showToast('Network error.', 'error');
    } finally {
      setSaving(false);
    }
  }

  async function sendTest() {
    setTesting(true);
    try {
      const res = await fetch('/api/v1/settings/siem/test', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(config),
      });
      const d = await res.json().catch(() => ({})) as { error?: string };
      if (res.ok) {
        showToast(config!.transport === 'udp'
          ? 'Test message sent. UDP has no delivery receipt: check your SIEM.'
          : 'Test message delivered.', 'success');
      } else {
        showToast(`Test failed: ${d.error ?? 'unknown error'}`, 'error');
      }
    } catch {
      showToast('Network error.', 'error');
    } finally {
      setTesting(false);
    }
  }

  const inputCls = 'w-full px-3 py-2 bg-surface border border-border rounded-lg text-text-primary text-sm focus:outline-none focus:ring-1 focus:ring-accent';
  const labelCls = 'block text-xs font-medium text-text-secondary mb-1';

  return (
    <div className="space-y-4 max-w-2xl">
      <div>
        <h2 className="text-base font-semibold text-text-primary">SIEM Forwarding</h2>
        <p className="text-xs text-text-secondary mt-0.5">
          Sends every audit event to a syslog collector or SIEM (RFC 5424), as it happens. The message body is the event as JSON.
        </p>
      </div>

      <form onSubmit={(e) => void save(e)} className="space-y-4 p-4 bg-surface-alt rounded-lg border border-border">
        <div className="flex items-center gap-3">
          <Toggle value={config.enabled} onChange={(v) => update({ enabled: v })} />
          <span className="text-sm text-text-secondary">Forward audit events</span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-[1fr_7rem_7rem] gap-3">
          <div>
            <label className={labelCls}>Host</label>
            <input className={inputCls} value={config.host} placeholder="siem.example.lan" onChange={(e) => update({ host: e.target.value })} />
          </div>
          <div>
            <label className={labelCls}>Port</label>
            <input className={inputCls} type="number" min={1} max={65535} value={config.port}
              onChange={(e) => update({ port: parseInt(e.target.value || '0', 10) })} />
          </div>
          <div>
            <label className={labelCls}>Transport</label>
            <select className={inputCls} value={config.transport} onChange={(e) => changeTransport(e.target.value as Transport)}>
              <option value="udp">UDP</option>
              <option value="tcp">TCP</option>
              <option value="tls">TLS</option>
            </select>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className={labelCls}>Facility</label>
            <select className={inputCls} value={config.facility} onChange={(e) => update({ facility: parseInt(e.target.value, 10) })}>
              {facilities.map((f) => <option key={f} value={f}>{FACILITY_NAMES[f] ?? f} ({f})</option>)}
            </select>
          </div>
          <div>
            <label className={labelCls} title="Sent in the HOSTNAME field. Leave empty to use the container's hostname.">Hostname <span className="opacity-60">ⓘ</span></label>
            <input className={inputCls} value={config.hostname} placeholder="(container hostname)" onChange={(e) => update({ hostname: e.target.value })} />
          </div>
        </div>

        {config.transport === 'tls' && (
          <div className="space-y-3">
            <div className="flex items-center gap-3">
              <Toggle value={config.tlsRejectUnauthorized} onChange={(v) => update({ tlsRejectUnauthorized: v })} />
              <div>
                <span className="text-sm text-text-secondary">Verify the collector's certificate</span>
                <p className="text-xs text-text-secondary/60 mt-0.5">Turn off only for a test collector with a self-signed certificate.</p>
              </div>
            </div>
            <div>
              <label className={labelCls}>CA certificate (PEM, optional)</label>
              <textarea className={`${inputCls} font-mono text-xs h-24`} value={config.tlsCa}
                placeholder={'-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----'}
                onChange={(e) => update({ tlsCa: e.target.value })} />
              <p className="text-xs text-text-secondary/60 mt-0.5">Trust a private CA in addition to the system ones.</p>
            </div>
          </div>
        )}
        {config.transport === 'udp' && (
          <p className="text-xs text-text-secondary/60">UDP is unacknowledged: events are lost if the collector is down. Use TCP or TLS to queue events until it is back.</p>
        )}

        <div className="flex gap-2">
          <button type="submit" disabled={saving}
            className="px-4 py-2 bg-accent text-white rounded hover:bg-accent-hover disabled:opacity-50 text-sm font-medium">
            {saving ? 'Saving...' : 'Save'}
          </button>
          <button type="button" onClick={() => void sendTest()} disabled={testing || !config.host}
            className="px-4 py-2 border border-border rounded text-text-secondary hover:bg-surface-hover disabled:opacity-50 text-sm">
            {testing ? 'Sending…' : 'Send test message'}
          </button>
        </div>
      </form>

      {status && (
        <div className="p-4 bg-surface-alt rounded-lg border border-border text-xs text-text-secondary space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium text-text-primary">Status</span>
            <button type="button" onClick={() => void load()} className="text-xs hover:text-text-primary">↻ Refresh</button>
          </div>
          <p>Sent since start: <span className="text-text-primary">{status.sent}</span>
            {status.queued > 0 && <> · Queued: <span className="text-text-primary">{status.queued}</span></>}
            {status.dropped > 0 && <> · Dropped: <span className="text-red-400">{status.dropped}</span></>}
            {config.enabled && config.transport !== 'udp' && <> · {status.connected ? 'Connected' : 'Not connected'}</>}
          </p>
          <p>Last sent: {status.lastSentAt ? formatDateTz(status.lastSentAt, timezone) : 'never'}</p>
          {status.lastError && (
            <p className="text-red-400 break-all">Last error{status.lastErrorAt ? ` (${formatDateTz(status.lastErrorAt, timezone)})` : ''}: {status.lastError}</p>
          )}
        </div>
      )}
    </div>
  );
}
