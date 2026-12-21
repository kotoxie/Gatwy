import { useState, useEffect, useRef, Fragment } from 'react';
import { useAuth } from '../../hooks/useAuth';
import { ToastHost } from '../../hooks/useToast';
import { ProfileSettings, type ProfileSection } from './ProfileSettings';
import { CredentialsSettings } from './CredentialsSettings';
import { SecuritySettings } from './SecuritySettings';
import { UsersSettings } from './UsersSettings';
import { AuditTrail, type AuditTab } from './AuditTrail';
import { GlobalSettings, type GlobalTab } from './GlobalSettings';
import { SessionsHistory, type RecordingsTab } from './SessionsHistory';
import { ActiveSessions } from './ActiveSessions';
import { AuthProvidersSettings } from './AuthProvidersSettings';
import { BackupSettings, type BackupTab } from './BackupSettings';
import { RolesSettings } from './RolesSettings';
import { NotificationsSettings, type NotificationsTab } from './NotificationsSettings';

interface SettingsPanelProps {
  isOpen: boolean;
  onClose: () => void;
  initialSection?: string;
}

type Section =
  | 'profile' | 'profile-security' | 'profile-ssh' | 'credentials'
  | 'global' | 'global-version' | 'active-sessions' | 'security' | 'authentication'
  | 'sessions-settings' | 'sessions' | 'sessions-commands' | 'sessions-files'
  | 'audit' | 'audit-siem' | 'users' | 'roles'
  | 'notifications' | 'notifications-rules' | 'notifications-history'
  | 'backup' | 'backup-auto';

/** An entry of a submenu: which part of its page it shows, and who may see it beyond the item's own permission. */
interface NavChild {
  id: Section;
  label: string;
  tab: string;
  permission?: string;
}

interface NavItem {
  id: Section;
  label: string;
  permission?: string | string[];
  icon: React.ReactNode;
  /** Entries shown indented under the item while one of them is open; clicking the item opens the first one visible. */
  children?: NavChild[];
}

function UserIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" />
      <circle cx="12" cy="7" r="4" />
    </svg>
  );
}

function ShieldIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
    </svg>
  );
}

function UsersIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
      <path d="M16 3.13a4 4 0 0 1 0 7.75" />
    </svg>
  );
}

function ListIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <line x1="8" y1="6" x2="21" y2="6" />
      <line x1="8" y1="12" x2="21" y2="12" />
      <line x1="8" y1="18" x2="21" y2="18" />
      <line x1="3" y1="6" x2="3.01" y2="6" />
      <line x1="3" y1="12" x2="3.01" y2="12" />
      <line x1="3" y1="18" x2="3.01" y2="18" />
    </svg>
  );
}

function SlidersIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <line x1="4" y1="21" x2="4" y2="14" />
      <line x1="4" y1="10" x2="4" y2="3" />
      <line x1="12" y1="21" x2="12" y2="12" />
      <line x1="12" y1="8" x2="12" y2="3" />
      <line x1="20" y1="21" x2="20" y2="16" />
      <line x1="20" y1="12" x2="20" y2="3" />
      <line x1="1" y1="14" x2="7" y2="14" />
      <line x1="9" y1="8" x2="15" y2="8" />
      <line x1="17" y1="16" x2="23" y2="16" />
    </svg>
  );
}

function HistoryIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <polyline points="1 4 1 10 7 10" />
      <path d="M3.51 15a9 9 0 1 0 .49-3.85" />
    </svg>
  );
}

function IPIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <circle cx="12" cy="12" r="10" />
      <line x1="2" y1="12" x2="22" y2="12" />
      <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
    </svg>
  );
}

function KeyIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <circle cx="7.5" cy="15.5" r="5.5" />
      <path d="M21 2l-9.6 9.6" />
      <path d="M15.5 7.5l3 3L22 7l-3-3" />
    </svg>
  );
}

function ArchiveIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <polyline points="21 8 21 21 3 21 3 8" />
      <rect x="1" y="3" width="22" height="5" />
      <line x1="10" y1="12" x2="14" y2="12" />
    </svg>
  );
}

function BellIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.73 21a2 2 0 0 1-3.46 0" />
    </svg>
  );
}

function RolesIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M12 2L2 7l10 5 10-5-10-5z" />
      <path d="M2 17l10 5 10-5" />
      <path d="M2 12l10 5 10-5" />
    </svg>
  );
}

function CredentialIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <circle cx="7.5" cy="15.5" r="5.5" />
      <path d="M21 2l-9.6 9.6M15.5 7.5l3 3L22 7l-3-3" />
    </svg>
  );
}

const MY_SETTINGS_NAV: NavItem[] = [
  {
    id: 'profile', label: 'Profile', icon: <UserIcon />,
    children: [
      { id: 'profile', label: 'General', tab: 'general' },
      { id: 'profile-security', label: 'Security', tab: 'security' },
      { id: 'profile-ssh', label: 'SSH Terminal', tab: 'ssh' },
    ],
  },
  { id: 'credentials', label: 'Credentials', icon: <CredentialIcon /> },
];

const ADMIN_NAV: NavItem[] = [
  {
    id: 'global', label: 'General', icon: <SlidersIcon />, permission: 'settings.manage',
    children: [
      { id: 'global', label: 'General', tab: 'general' },
      { id: 'global-version', label: 'Version Check', tab: 'version-check' },
    ],
  },
  { id: 'active-sessions', label: 'Active Sessions', icon: <UsersIcon />, permission: 'sessions.view_active' },
  { id: 'security', label: 'Security', icon: <ShieldIcon />, permission: 'settings.security' },
  { id: 'authentication', label: 'Authentication', icon: <KeyIcon />, permission: 'settings.auth_providers' },
  {
    id: 'sessions', label: 'Recordings', icon: <HistoryIcon />, permission: ['sessions.view_any', 'sessions.view_own'],
    children: [
      // Retention settings need settings.manage; saving them would fail without it.
      { id: 'sessions-settings', label: 'Settings', tab: 'settings', permission: 'settings.manage' },
      { id: 'sessions', label: 'Terminal Recordings', tab: 'recordings' },
      { id: 'sessions-commands', label: 'Command Search', tab: 'command-search' },
      { id: 'sessions-files', label: 'File Activity', tab: 'file-activity' },
    ],
  },
  {
    id: 'audit', label: 'Audit', icon: <ListIcon />, permission: ['audit.view_any', 'audit.view_own'],
    children: [
      { id: 'audit', label: 'Audit Log', tab: 'log' },
      { id: 'audit-siem', label: 'SIEM Forwarding', tab: 'siem', permission: 'settings.manage' },
    ],
  },
  { id: 'users', label: 'Users', icon: <UsersIcon />, permission: 'users.manage' },
  { id: 'roles', label: 'Roles', icon: <RolesIcon />, permission: 'roles.manage' },
  {
    id: 'notifications', label: 'Notifications', icon: <BellIcon />, permission: 'settings.notifications',
    children: [
      { id: 'notifications', label: 'Configuration', tab: 'config' },
      { id: 'notifications-rules', label: 'Rules', tab: 'rules' },
      { id: 'notifications-history', label: 'History', tab: 'history' },
    ],
  },
  {
    id: 'backup', label: 'Backup & Restore', icon: <ArchiveIcon />, permission: 'settings.backup',
    children: [
      { id: 'backup', label: 'Manual Backup', tab: 'manual' },
      { id: 'backup-auto', label: 'Auto Backup', tab: 'auto' },
    ],
  },
];

// Combine for validation
const ALL_NAV: NavItem[] = [...MY_SETTINGS_NAV, ...ADMIN_NAV];
const ALL_SECTIONS: Section[] = ALL_NAV.flatMap((n) => [n.id, ...(n.children ?? []).map((c) => c.id)]);

/** The item a section belongs to (itself for an item without a submenu), and the submenu entry if any. */
function locate(section: Section): { item: NavItem | undefined; child: NavChild | undefined } {
  for (const item of ALL_NAV) {
    const child = item.children?.find((c) => c.id === section);
    if (child) return { item, child };
    if (item.id === section) return { item, child: undefined };
  }
  return { item: undefined, child: undefined };
}

/** Page titles of the items; a submenu entry adds its own label after its item's. */
const NAV_LABEL_MAP: Partial<Record<Section, string>> = {
  'notifications': 'Notifications',
  'profile': 'Profile',
  'credentials': 'Credentials',
  'security': 'Security',
  'users': 'Users',
  'audit': 'Audit Trail',
  'global': 'General',
  'sessions': 'Session Recordings',
  'authentication': 'Authentication',
  'backup': 'Backup & Restore',
  'roles': 'Roles',
  'active-sessions': 'Active Sessions',
};

export function SettingsPanel({ isOpen, onClose, initialSection }: SettingsPanelProps) {
  const { user } = useAuth();
  const perms = user?.permissions ?? [];
  const hasPerm = (p: string) => perms.includes(p);
  const visibleAdminNav = ADMIN_NAV.filter(n => {
    if (!n.permission) return true;
    if (Array.isArray(n.permission)) return n.permission.some(p => hasPerm(p));
    return hasPerm(n.permission);
  });
  const hasAnyAdminPerm = visibleAdminNav.length > 0;
  const [expanded, setExpanded] = useState(false);
  const [activeSection, setActiveSection] = useState<Section>(() => {
    if (initialSection && ALL_SECTIONS.includes(initialSection as Section)) {
      return initialSection as Section;
    }
    return 'profile';
  });

  useEffect(() => {
    if (initialSection && ALL_SECTIONS.includes(initialSection as Section)) {
      setActiveSection(initialSection as Section);
    }
  }, [initialSection]);

  // A closed item's entries, shown beside it while it is hovered.
  const [flyout, setFlyout] = useState<{ id: Section; top: number; left: number } | null>(null);
  const flyoutCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const keepFlyout = () => {
    if (flyoutCloseTimer.current) { clearTimeout(flyoutCloseTimer.current); flyoutCloseTimer.current = null; }
  };
  // A short delay lets the pointer cross the gap from the item to the flyout.
  const closeFlyoutSoon = () => {
    keepFlyout();
    flyoutCloseTimer.current = setTimeout(() => setFlyout(null), 150);
  };
  useEffect(() => keepFlyout, []);
  useEffect(() => { if (!isOpen) setFlyout(null); }, [isOpen]);

  const visibleChildren = (item: NavItem) => (item.children ?? []).filter((c) => !c.permission || hasPerm(c.permission));
  const go = (section: Section) => { keepFlyout(); setFlyout(null); setActiveSection(section); };

  // Close on Escape
  useEffect(() => {
    if (!isOpen) return;
    const handler = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  function renderNavItem(item: NavItem) {
    const children = visibleChildren(item);
    // A single entry needs no submenu: the item opens it directly.
    const hasSubmenu = children.length > 1;
    // The submenu shows inline only while one of its entries is open.
    const open = hasSubmenu && children.some((c) => c.id === activeSection);
    const target = children[0]?.id ?? item.id;
    const selected = hasSubmenu ? false : activeSection === item.id || children.some((c) => c.id === activeSection);
    return (
      <>
        <button
          onClick={() => go(target)}
          onMouseEnter={hasSubmenu && !open ? (e) => {
            keepFlyout();
            const r = e.currentTarget.getBoundingClientRect();
            setFlyout({ id: item.id, top: r.top, left: r.right });
          } : undefined}
          onMouseLeave={hasSubmenu && !open ? closeFlyoutSoon : undefined}
          aria-expanded={hasSubmenu ? open : undefined}
          className={`w-full flex items-center gap-2.5 px-4 py-2.5 text-sm transition-colors text-left ${
            open
              ? 'text-text-primary font-medium hover:bg-surface-hover'
              : selected
                ? 'bg-accent/10 text-accent font-medium'
                : 'text-text-secondary hover:bg-surface-hover hover:text-text-primary'
          }`}
        >
          <span className="shrink-0">{item.icon}</span>
          <span className="flex-1">{item.label}</span>
          {hasSubmenu && (
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
              className={`shrink-0 opacity-50 transition-transform ${open ? 'rotate-90' : ''}`}>
              <polyline points="9 18 15 12 9 6" />
            </svg>
          )}
        </button>
        {open && children.map((child) => (
          <button
            key={child.id}
            onClick={() => go(child.id)}
            className={`w-full flex items-center pl-11 pr-4 py-2 text-[13px] transition-colors text-left ${
              activeSection === child.id
                ? 'bg-accent/10 text-accent font-medium'
                : 'text-text-secondary hover:bg-surface-hover hover:text-text-primary'
            }`}
          >
            {child.label}
          </button>
        ))}
      </>
    );
  }

  // Fixed to the window: the sidebar scrolls, so anything sticking out of it would be clipped.
  const flyoutItem = flyout ? ALL_NAV.find((n) => n.id === flyout.id) : undefined;
  const flyoutEntries = flyoutItem ? visibleChildren(flyoutItem) : [];

  const { item: currentItem, child: currentChild } = locate(activeSection);
  const sectionTitle = currentItem && currentChild && visibleChildren(currentItem).length > 1
    ? `${currentItem.label} › ${currentChild.label}`
    : NAV_LABEL_MAP[currentItem?.id ?? activeSection] ?? '';
  const group = currentItem?.id;
  const tab = currentChild?.tab;

  return (
    <div className="fixed inset-x-0 top-12 bottom-0 z-40 flex">
      <ToastHost />
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/40"
        onClick={onClose}
      />

      {/* Panel — slides in from right, full height below header */}
      <div className={`absolute right-0 top-0 bottom-0 w-full flex bg-surface shadow-2xl border-l border-border transition-[max-width] duration-200 ${expanded ? 'max-w-full' : 'max-w-[1280px]'}`}>
        {/* Left nav */}
        <div className="w-52 bg-surface-alt border-r border-border flex flex-col shrink-0">
          <div className="h-12 flex items-center px-4 border-b border-border">
            <span className="text-sm font-semibold text-text-primary">Settings</span>
          </div>
          <nav className="flex-1 py-2 overflow-y-auto">
            {/* My Settings section */}
            <div className="px-4 pt-2 pb-1">
              <span className="text-[10px] font-semibold uppercase tracking-widest text-text-secondary/60">My Settings</span>
            </div>
            {MY_SETTINGS_NAV.map((item) => <Fragment key={item.id}>{renderNavItem(item)}</Fragment>)}

            {/* Administration section — permission-gated */}
            {hasAnyAdminPerm && (
              <>
                <div className="px-4 pt-4 pb-1">
                  <span className="text-[10px] font-semibold uppercase tracking-widest text-text-secondary/60">Administration</span>
                </div>
                {visibleAdminNav.map((item) => <Fragment key={item.id}>{renderNavItem(item)}</Fragment>)}
              </>
            )}
          </nav>
          {flyout && flyoutEntries.length > 0 && (
            <div
              role="menu"
              onMouseEnter={keepFlyout}
              onMouseLeave={closeFlyoutSoon}
              style={{ top: flyout.top, left: flyout.left + 4 }}
              className="fixed z-50 min-w-44 py-1 bg-surface border border-border rounded-lg shadow-xl"
            >
              <div className="px-3 pt-1.5 pb-1 text-[10px] font-semibold uppercase tracking-widest text-text-secondary/60">
                {flyoutItem?.label}
              </div>
              {flyoutEntries.map((child) => (
                <button
                  key={child.id}
                  role="menuitem"
                  onClick={() => go(child.id)}
                  className="block w-full text-left px-3 py-1.5 text-[13px] text-text-secondary hover:bg-surface-hover hover:text-text-primary"
                >
                  {child.label}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Main content */}
        <div className="flex-1 flex flex-col overflow-hidden">
          {/* Header with close button */}
          <div className="h-12 flex items-center justify-between px-6 border-b border-border shrink-0">
            <span className="text-sm font-semibold text-text-primary">
              {sectionTitle}
            </span>
            <div className="flex items-center gap-1">
              <button
                onClick={() => setExpanded((e) => !e)}
                className="p-1.5 rounded hover:bg-surface-hover text-text-secondary"
                title={expanded ? 'Restore size' : 'Expand to full width'}
              >
                {expanded ? (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3" />
                  </svg>
                ) : (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
                  </svg>
                )}
              </button>
              <button
                onClick={onClose}
                className="p-1.5 rounded hover:bg-surface-hover text-text-secondary"
                title="Close settings"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </div>
          </div>

          {/* Content */}
          <div className="flex-1 overflow-y-auto p-6">
            {/* One element per item, so moving between its submenu entries keeps the page and its state. */}
            {group === 'profile' && <ProfileSettings section={tab as ProfileSection} />}
            {group === 'credentials' && <CredentialsSettings />}
            {group === 'security' && hasPerm('settings.security') && <SecuritySettings />}
            {group === 'authentication' && hasPerm('settings.auth_providers') && <AuthProvidersSettings />}
            {group === 'users' && hasPerm('users.manage') && <UsersSettings />}
            {group === 'audit' && (hasPerm('audit.view_any') || hasPerm('audit.view_own')) && <AuditTrail tab={tab as AuditTab} />}
            {group === 'global' && hasPerm('settings.manage') && <GlobalSettings tab={tab as GlobalTab} />}
            {group === 'sessions' && (hasPerm('sessions.view_any') || hasPerm('sessions.view_own')) && <SessionsHistory tab={tab as RecordingsTab} />}
            {group === 'active-sessions' && hasPerm('sessions.view_active') && <ActiveSessions />}
            {group === 'backup' && hasPerm('settings.backup') && <BackupSettings tab={tab as BackupTab} />}
            {group === 'roles' && hasPerm('roles.manage') && <RolesSettings />}
            {group === 'notifications' && hasPerm('settings.notifications') && <NotificationsSettings tab={tab as NotificationsTab} />}
          </div>
        </div>
      </div>
    </div>
  );
}
