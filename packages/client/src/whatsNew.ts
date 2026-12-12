// What's New: shown once to each user after an upgrade to a version listed here.
// Add an entry when a release has something users should know about; versions without
// an entry show nothing. Keep it to user-facing highlights, a line each.

export type WhatsNewIcon =
  | 'audio' | 'video' | 'touch' | 'monitors' | 'drive' | 'keyboard' | 'key' | 'search' | 'upload' | 'shield';

export interface WhatsNewItem {
  icon: WhatsNewIcon;
  title: string;
  description: string;
  /** Only shown to users with this permission. */
  permission?: string;
}

export interface WhatsNewEntry {
  version: string;
  title: string;
  items: WhatsNewItem[];
}

export const WHATS_NEW: WhatsNewEntry[] = [
  {
    version: '1.3.0',
    title: "What's new in Gatwy 1.3",
    items: [
      {
        icon: 'audio',
        title: 'Remote desktop sound',
        description: 'Hear the remote computer in your browser. Mute it any time from the session panel.',
      },
      {
        icon: 'video',
        title: 'Sharper, smoother RDP',
        description: 'H.264 video where the host supports it, plus quality presets per connection, from low bandwidth to best quality.',
      },
      {
        icon: 'touch',
        title: 'Touch control for RDP',
        description: 'On phones and tablets, pick Touchscreen (tap where you click) or Touchpad (move the cursor like a laptop trackpad).',
      },
      {
        icon: 'monitors',
        title: 'Virtual monitors',
        description: 'Split an RDP window into up to four monitors, so Windows can snap apps side by side.',
      },
      {
        icon: 'drive',
        title: 'Browser drive',
        description: 'Turn it on for a connection to get a drive stored in your browser in the remote File Explorer.',
      },
      {
        icon: 'keyboard',
        title: 'Keyboard layout per connection',
        description: 'Choose the layout that matches your keyboard so every key types what it shows.',
      },
      {
        icon: 'key',
        title: 'Sign in as you connect',
        description: "RDP connections without a saved password now ask for one when you connect.",
      },
      {
        icon: 'search',
        title: 'Command search',
        description: 'Find any command typed in a recorded SSH or Telnet session and jump straight to that moment in the recording.',
      },
      {
        icon: 'upload',
        title: 'Large SFTP uploads',
        description: 'SFTP uploads stream straight to the host, so the old 100 MB limit is gone. Folder sizes are now shown in the Info dialog.',
      },
      {
        icon: 'shield',
        title: 'SIEM forwarding',
        description: 'Send every audit event to your SIEM over syslog (UDP, TCP or TLS). Set it up under Settings › Audit.',
        permission: 'settings.manage',
      },
    ],
  },
];

/** The entry for a version, if it has one. */
export function whatsNewFor(version: string | null | undefined): WhatsNewEntry | undefined {
  return version ? WHATS_NEW.find((e) => e.version === version) : undefined;
}

/** The entry's items this user can use, or none when they cannot use any. */
export function visibleItems(entry: WhatsNewEntry, permissions: readonly string[]): WhatsNewItem[] {
  return entry.items.filter((i) => !i.permission || permissions.includes(i.permission));
}

/** Whether to open the dialog by itself after login. */
export function shouldShowWhatsNew(info: { version: string; seenVersion: string; enabled: boolean }, permissions: readonly string[]): boolean {
  if (!info.enabled || info.seenVersion === info.version) return false;
  const entry = whatsNewFor(info.version);
  return !!entry && visibleItems(entry, permissions).length > 0;
}
