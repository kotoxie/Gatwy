import { useState } from 'react';

interface RdpCredentialPromptProps {
  /** The stored username, if any, to prefill. */
  initialUsername: string;
  onSubmit: (username: string, password: string) => void;
  onCancel: () => void;
}

/**
 * Asks for the account of an RDP connection saved without a username or password. What is typed here
 * is used for this tab only and is never stored.
 */
export function RdpCredentialPrompt({ initialUsername, onSubmit, onCancel }: RdpCredentialPromptProps) {
  const [username, setUsername] = useState(initialUsername);
  const [password, setPassword] = useState('');
  const canSubmit = username.trim() !== '' && password !== '';
  const inputCls = 'w-full px-3 py-2 bg-surface border border-border rounded text-text-primary focus:outline-none focus:ring-2 focus:ring-accent text-sm';

  return (
    <div className="absolute inset-0 bg-black/70 backdrop-blur-xs flex items-center justify-center z-20">
      <form
        onSubmit={(e) => { e.preventDefault(); if (canSubmit) onSubmit(username.trim(), password); }}
        onKeyDown={(e) => { if (e.key === 'Escape') onCancel(); }}
        className="bg-surface border border-border rounded-xl p-6 shadow-2xl flex flex-col gap-4 w-80 max-w-[calc(100%-1.5rem)]"
      >
        <div className="text-center">
          <h3 className="text-text-primary font-semibold">Sign in to the remote host</h3>
          <p className="text-text-secondary text-xs mt-1 break-words">
            This connection has no saved {initialUsername ? 'password' : 'credentials'}. They are used for this session only.
          </p>
        </div>
        <label className="flex flex-col gap-1 text-xs text-text-secondary">
          Username
          <input type="text" value={username} onChange={(e) => setUsername(e.target.value)}
            autoFocus={!initialUsername} autoComplete="off" spellCheck={false}
            placeholder="user, DOMAIN\user or user@example.com" className={inputCls} />
        </label>
        <label className="flex flex-col gap-1 text-xs text-text-secondary">
          Password
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)}
            autoFocus={!!initialUsername} autoComplete="off" className={inputCls} />
        </label>
        <div className="flex flex-col sm:flex-row gap-3 w-full">
          <button type="button" onClick={onCancel}
            className="flex-1 py-2 px-3 text-sm border border-border rounded-lg hover:bg-surface-hover text-text-secondary transition-colors">
            Cancel
          </button>
          <button type="submit" disabled={!canSubmit}
            className="flex-1 py-2 px-3 text-sm bg-accent text-white rounded-lg hover:bg-accent-hover font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed">
            Connect
          </button>
        </div>
      </form>
    </div>
  );
}
