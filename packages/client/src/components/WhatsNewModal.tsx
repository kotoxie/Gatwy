import { useEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { WhatsNewEntry, WhatsNewIcon, WhatsNewItem } from '../whatsNew';

const ICONS: Record<WhatsNewIcon, ReactNode> = {
  audio: <><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" /><path d="M15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14" /></>,
  video: <><rect x="2" y="6" width="14" height="12" rx="2" /><polygon points="22 8 16 12 22 16 22 8" /></>,
  touch: <><path d="M9 11V5a2 2 0 0 1 4 0v6" /><path d="M13 10a2 2 0 0 1 4 0v1a2 2 0 0 1 4 0v4a7 7 0 0 1-7 7h-1a7 7 0 0 1-5.6-2.8L5 17a2 2 0 0 1 3-2.6l1 1.1V11" /></>,
  monitors: <><rect x="2" y="4" width="9" height="12" rx="1" /><rect x="13" y="4" width="9" height="12" rx="1" /><path d="M6 20h12" /></>,
  drive: <><rect x="2" y="13" width="20" height="8" rx="2" /><path d="M5 13l2.5-8h9L19 13" /><path d="M6 17h.01M10 17h.01" /></>,
  keyboard: <><rect x="2" y="6" width="20" height="12" rx="2" /><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M8 14h8" /></>,
  key: <><circle cx="7.5" cy="15.5" r="4.5" /><path d="M10.7 12.3 21 2M16 7l3 3M18 5l2 2" /></>,
  search: <><circle cx="11" cy="11" r="8" /><path d="m21 21-4.35-4.35" /></>,
  upload: <><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><polyline points="17 8 12 3 7 8" /><line x1="12" y1="3" x2="12" y2="15" /></>,
  shield: <><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /><path d="m9 12 2 2 4-4" /></>,
};

interface WhatsNewModalProps {
  entry: WhatsNewEntry;
  items: WhatsNewItem[];
  onClose: () => void;
}

/** Highlights of a release, shown once after an upgrade and on demand from the header. */
export function WhatsNewModal({ entry, items, onClose }: WhatsNewModalProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Portalled: the header that owns it is its own stacking context.
  return createPortal(
    <div className="fixed inset-0 z-[9997] flex items-center justify-center bg-black/60 backdrop-blur-xs p-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="whats-new-title"
        className="w-full max-w-lg max-h-[85vh] flex flex-col bg-surface border border-border rounded-xl shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-6 pt-5 pb-3 border-b border-border">
          <p className="text-xs font-mono text-accent">v{entry.version}</p>
          <h2 id="whats-new-title" className="text-lg font-semibold text-text-primary">{entry.title}</h2>
        </div>
        <ul className="flex-1 overflow-y-auto px-6 py-4 space-y-4">
          {items.map((item) => (
            <li key={item.title} className="flex gap-3">
              <span className="shrink-0 w-9 h-9 rounded-lg bg-accent/10 text-accent flex items-center justify-center">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  {ICONS[item.icon]}
                </svg>
              </span>
              <div>
                <p className="text-sm font-medium text-text-primary">{item.title}</p>
                <p className="text-xs text-text-secondary mt-0.5 leading-relaxed">{item.description}</p>
              </div>
            </li>
          ))}
        </ul>
        <div className="px-6 py-4 border-t border-border flex justify-end">
          <button
            type="button"
            onClick={onClose}
            autoFocus
            className="px-4 py-2 bg-accent text-white rounded-lg hover:bg-accent-hover text-sm font-medium"
          >
            Got it
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
