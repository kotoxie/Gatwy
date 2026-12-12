import { useState, type FormEvent } from 'react';
import { useAuth } from '../../hooks/useAuth';
import { useTimezone } from '../../hooks/useTimezone';
import { formatDate as formatDateTz } from '../../utils/formatDate';
import { splitMatches } from '../../lib/textMatch';

interface CommandHit {
  id: string;
  sessionId: string;
  timestamp: string;
  elapsed: number;
  command: string;
  outputPreview: string | null;
  protocol: string;
  connectionName: string | null;
  username: string | null;
  hasRecording: boolean;
}

const SEARCH_PROTOCOLS = ['ssh', 'telnet'] as const;

function Highlighted({ text, query }: { text: string; query: string }) {
  return (
    <>
      {splitMatches(text, query).map((seg, i) => seg.match
        ? <mark key={i} className="bg-accent/30 text-text-primary rounded-sm">{seg.text}</mark>
        : <span key={i}>{seg.text}</span>)}
    </>
  );
}

/**
 * Searches tracked terminal commands across every session the user may view
 * (their own, or everyone's with sessions.view_any) and opens the recording at the hit.
 */
export function CommandSearch({ onPlay }: { onPlay: (sessionId: string, protocol: string, elapsed: number) => void }) {
  const { user } = useAuth();
  const canViewAny = !!user?.permissions.includes('sessions.view_any');
  const timezone = useTimezone();
  const [query, setQuery] = useState('');
  const [protocol, setProtocol] = useState('');
  const [username, setUsername] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [results, setResults] = useState<CommandHit[] | null>(null);
  const [searchedFor, setSearchedFor] = useState('');
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  async function runSearch(e?: FormEvent) {
    e?.preventDefault();
    const q = query.trim();
    if (!q || loading) return;
    setLoading(true);
    setError('');
    const params = new URLSearchParams({ q });
    if (protocol) params.set('protocol', protocol);
    if (canViewAny && username.trim()) params.set('username', username.trim());
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    try {
      const res = await fetch(`/api/v1/sessions/commands/search?${params}`, { credentials: 'include' });
      const data = await res.json().catch(() => ({})) as { results?: CommandHit[]; truncated?: boolean; error?: string };
      if (!res.ok) throw new Error(data.error ?? 'Search failed');
      setResults(data.results ?? []);
      setTruncated(!!data.truncated);
      setSearchedFor(q);
      setExpandedId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Search failed');
    }
    setLoading(false);
  }

  const inputCls = 'px-2.5 py-1.5 bg-surface border border-border rounded text-text-primary text-xs focus:outline-none focus:ring-1 focus:ring-accent';

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-base font-semibold text-text-primary">Command Search</h2>
        <p className="text-xs text-text-secondary mt-0.5">
          Find commands typed in recorded SSH and Telnet sessions{canViewAny ? ' by any user' : ''}. Play opens the recording at that command.
        </p>
      </div>

      <form onSubmit={(e) => void runSearch(e)} className="flex flex-wrap gap-2 items-center p-3 bg-surface-alt rounded-lg border border-border">
        <div className="flex items-center gap-1.5 flex-1 min-w-48">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-text-secondary shrink-0">
            <circle cx="11" cy="11" r="8" /><path d="m21 21-4.35-4.35" />
          </svg>
          <input type="text" placeholder="Command contains… (e.g. rm -rf)" value={query} maxLength={200}
            onChange={(e) => setQuery(e.target.value)} className={`${inputCls} flex-1 font-mono`} autoFocus />
        </div>
        <select value={protocol} onChange={(e) => setProtocol(e.target.value)} className={inputCls}>
          <option value="">All protocols</option>
          {SEARCH_PROTOCOLS.map((p) => <option key={p} value={p}>{p.toUpperCase()}</option>)}
        </select>
        {canViewAny && (
          <input type="text" placeholder="Username" value={username} onChange={(e) => setUsername(e.target.value)}
            className={`${inputCls} w-32`} />
        )}
        <div className="flex items-center gap-1">
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={inputCls} title="From date" />
          <span className="text-text-secondary text-xs">–</span>
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className={inputCls} title="To date" />
        </div>
        <button type="submit" disabled={!query.trim() || loading}
          className="px-3 py-1.5 text-xs bg-accent text-white rounded hover:bg-accent/90 disabled:opacity-50">
          {loading ? 'Searching…' : 'Search'}
        </button>
      </form>

      {error && <p className="text-xs text-red-400">{error}</p>}

      {results && results.length === 0 && (
        <p className="text-text-secondary text-sm py-4 text-center">No commands match “{searchedFor}”.</p>
      )}

      {results && results.length > 0 && (
        <>
          <p className="text-xs text-text-secondary">
            {truncated
              ? <>Showing the newest <span className="font-medium text-text-primary">{results.length}</span> matches. Narrow the search to see older ones.</>
              : <><span className="font-medium text-text-primary">{results.length}</span> {results.length === 1 ? 'match' : 'matches'}</>}
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-left text-text-secondary">
                  <th className="pb-2 pr-4 font-medium">Time</th>
                  <th className="pb-2 pr-4 font-medium">Connection</th>
                  <th className="pb-2 pr-4 font-medium">User</th>
                  <th className="pb-2 pr-4 font-medium">Command</th>
                  <th className="pb-2 font-medium">Play</th>
                </tr>
              </thead>
              <tbody>
                {results.map((r) => (
                  <tr key={r.id} className="border-b border-border last:border-b-0 align-top">
                    <td className="py-2 pr-4 text-text-secondary text-xs whitespace-nowrap">{formatDateTz(r.timestamp, timezone)}</td>
                    <td className="py-2 pr-4 text-text-primary">
                      {r.connectionName ?? '—'}
                      <span className="ml-1.5 px-1 py-0.5 rounded text-[10px] bg-surface-hover text-text-secondary uppercase font-mono">{r.protocol}</span>
                    </td>
                    <td className="py-2 pr-4 text-text-secondary">{r.username ?? '—'}</td>
                    <td className="py-2 pr-4 font-mono text-xs text-text-primary break-all">
                      <Highlighted text={r.command} query={searchedFor} />
                      {r.outputPreview && (
                        <button type="button" onClick={() => setExpandedId(expandedId === r.id ? null : r.id)}
                          className="ml-2 text-[10px] text-text-secondary hover:text-text-primary">
                          {expandedId === r.id ? 'hide output' : 'output'}
                        </button>
                      )}
                      {expandedId === r.id && r.outputPreview && (
                        <pre className="mt-1 p-2 bg-[#0a0a0a] rounded text-[11px] text-[#ccc] whitespace-pre-wrap max-h-48 overflow-auto">{r.outputPreview}</pre>
                      )}
                    </td>
                    <td className="py-2">
                      {r.hasRecording ? (
                        <button type="button" onClick={() => onPlay(r.sessionId, r.protocol, r.elapsed)}
                          className="px-2 py-1 text-xs bg-accent/10 text-accent rounded hover:bg-accent/20 border border-accent/20 flex items-center gap-1 whitespace-nowrap">
                          <svg width="9" height="9" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3" /></svg>
                          Play
                        </button>
                      ) : (
                        <span className="text-xs text-text-secondary" title="The recording was deleted or never saved">No recording</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
