import { useCallback, useEffect, useState } from 'react';
import { shouldShowWhatsNew, visibleItems, whatsNewFor, type WhatsNewEntry, type WhatsNewItem } from '../whatsNew';

interface WhatsNewInfo { version: string; seenVersion: string; enabled: boolean }

/**
 * Opens the What's New dialog once per user after an upgrade (the server remembers who saw
 * which version), and lets the header reopen it. `entry` is null when this version has none.
 */
export function useWhatsNew(permissions: readonly string[] | undefined) {
  const [version, setVersion] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const permissionsKey = (permissions ?? []).join(',');

  useEffect(() => {
    if (!permissions) return;
    let cancelled = false;
    fetch('/api/v1/whats-new', { credentials: 'include' })
      .then((r) => (r.ok ? r.json() as Promise<WhatsNewInfo> : null))
      .then((info) => {
        if (!info || cancelled) return;
        setVersion(info.version);
        if (shouldShowWhatsNew(info, permissions)) setOpen(true);
      })
      .catch(() => { /* the dialog is optional */ });
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [permissionsKey]);

  const entry: WhatsNewEntry | null = whatsNewFor(version) ?? null;
  const items: WhatsNewItem[] = entry ? visibleItems(entry, permissions ?? []) : [];

  const close = useCallback(() => {
    setOpen(false);
    fetch('/api/v1/whats-new/seen', { method: 'POST', credentials: 'include' }).catch(() => {});
  }, []);

  return { entry: items.length > 0 ? entry : null, items, open, show: () => setOpen(true), close };
}
