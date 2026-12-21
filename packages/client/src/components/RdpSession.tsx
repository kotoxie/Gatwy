import { useEffect, useRef, useState, useCallback } from 'react';
import type { Tab } from '../pages/MainLayout';
import { getWsTicket } from '../lib/wsTicket';
import { ADMIN_DISCONNECT_CODE, ADMIN_DISCONNECT_REASON } from '../lib/adminDisconnect';
import { describeTermination, terminationReason } from '../lib/rdpTermination';
import { rdpKeyAction } from '../lib/rdpKeyboard';
import { whenActive } from '../lib/rdpInputGate';
import { needsCredentialPrompt, toRdpCredentials } from '../lib/rdpCredentials';
import { RdpCredentialPrompt } from './RdpCredentialPrompt';
import { RdpAudioPlayer } from '../lib/rdpAudio';
import { DEFAULT_RDP_OPTIONS, type RdpOptions } from '../lib/rdpOptions';
import { layoutNeedsRebuild, splitMonitors } from '../lib/rdpMonitors';
import { UNSCALED, cssCursorSize, desktopPixels, displayScale, physicalMillimetres, type DisplayScale } from '../lib/rdpDisplayScale';
import {
  BrowserDrive, browserDriveSupported, openBrowserDriveRoot, type DriveDirHandle, type DriveReply,
} from '../lib/rdpDrive';
import { RdpDrivePanel } from './RdpDrivePanel';
import { useAuth } from '../hooks/useAuth';
import { DisconnectOverlay } from './DisconnectOverlay';
import { RdpMobileKeyboard } from './RdpMobileKeyboard';
import { RdpTouchScreen } from './RdpTouchScreen';
import { VncTouchPad } from './VncTouchPad';
import { useIsCoarsePointer } from '../hooks/useIsCoarsePointer';
import { loadTouchMode, saveTouchMode, type TouchMode } from '../lib/touchMode';
import { RdpClipboardService } from '../services/rdpClipboard';
import { RdpFileTransfer, RdpFileTransferHandle } from './RdpFileTransfer';

let rdpInitialized = false;
let Backend: Record<string, unknown> | null = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let displayControl: ((enable: boolean) => any) | null = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let enableCredssp: ((enable: boolean) => any) | null = null;
let credentialsCallback: typeof import('@devolutions/iron-remote-desktop-rdp').credentialsCallback | null = null;
let clientName: typeof import('@devolutions/iron-remote-desktop-rdp').clientName | null = null;
let displayUpdates: typeof import('@devolutions/iron-remote-desktop-rdp').displayUpdates | null = null;
let audioPlayback: typeof import('@devolutions/iron-remote-desktop-rdp').audioPlayback | null = null;
let gfxH264: typeof import('@devolutions/iron-remote-desktop-rdp').gfxH264 | null = null;
let performanceFlags: typeof import('@devolutions/iron-remote-desktop-rdp').performanceFlags | null = null;
let monitorLayout: typeof import('@devolutions/iron-remote-desktop-rdp').monitorLayout | null = null;
let monitorLayoutCallback: typeof import('@devolutions/iron-remote-desktop-rdp').monitorLayoutCallback | null = null;
let drives: typeof import('@devolutions/iron-remote-desktop-rdp').drives | null = null;
let driveRequestCallback: typeof import('@devolutions/iron-remote-desktop-rdp').driveRequestCallback | null = null;
let driveReply: typeof import('@devolutions/iron-remote-desktop-rdp').driveReply | null = null;
let keyboardLayout: typeof import('@devolutions/iron-remote-desktop-rdp').keyboardLayout | null = null;
let desktopScaleFactor: typeof import('@devolutions/iron-remote-desktop-rdp').desktopScaleFactor | null = null;

/** RDPDR device ID of the browser drive (unique among drives and printers; there are no printers). */
const DRIVE_DEVICE_ID = 1;
/** Shown on the host as "Browser on gatwy". */
const DRIVE_NAME = 'Browser';

/** Must match packages/server/src/services/wsTicket.ts. */
const RDP_SUBPROTOCOL = 'gatwy.rdp';
const TICKET_SUBPROTOCOL_PREFIX = 'gatwy.ticket.';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let RdpFileTransferProviderClass: (new (options?: any) => any) | null = null;

/** The client name Windows shows for the session, in place of IronRDP's `ironrdp-web`. */
const RDP_CLIENT_NAME = 'gatwy';

async function initRdp() {
  if (rdpInitialized) return;
  const rdpModule = await import('@devolutions/iron-remote-desktop-rdp');
  await rdpModule.init('info');
  Backend = rdpModule.Backend as Record<string, unknown>;
  displayControl = rdpModule.displayControl;
  enableCredssp = rdpModule.enableCredssp;
  credentialsCallback = rdpModule.credentialsCallback;
  clientName = rdpModule.clientName;
  displayUpdates = rdpModule.displayUpdates;
  audioPlayback = rdpModule.audioPlayback;
  gfxH264 = rdpModule.gfxH264;
  performanceFlags = rdpModule.performanceFlags;
  monitorLayout = rdpModule.monitorLayout;
  monitorLayoutCallback = rdpModule.monitorLayoutCallback;
  drives = rdpModule.drives;
  driveRequestCallback = rdpModule.driveRequestCallback;
  driveReply = rdpModule.driveReply;
  keyboardLayout = rdpModule.keyboardLayout;
  desktopScaleFactor = rdpModule.desktopScaleFactor ?? null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  RdpFileTransferProviderClass = (rdpModule as any).RdpFileTransferProvider ?? null;
  rdpInitialized = true;
}

const RESIZE_DEBOUNCE_MS = 150;
/** How long after connecting a scaled session repeats its scale, once Display Control is likely up. */
const SCALE_RESEND_MS = 2000;

// Keys locked via Keyboard Lock API when in fullscreen.
// This lets the browser forward shortcuts it would normally intercept
// (Ctrl+Tab, Ctrl+W, Ctrl+T, F11, etc.) to our keydown handler instead.
// OS-level shortcuts (Alt+Tab, Win+R, Win+D) remain with the OS regardless.
const UNICODE_KEYBOARD_KEY = 'gatwy.rdp.unicodeKeyboard';
const SOUND_KEY = 'gatwy.rdp.sound';
const KEYBOARD_LOCK_KEYS = [
  'Tab', 'Escape', 'MetaLeft', 'MetaRight',
  'F1','F2','F3','F4','F5','F6','F7','F8','F9','F10','F11','F12',
];

function isMidActivationRedirectError(backtrace: string) {
  return backtrace.includes('unexpected Share Control Pdu (expected ServerDemandActive)');
}

interface RdpSessionProps {
  tab: Tab;
  isActive: boolean;
  onStatusChange: (tabId: string, status: Tab['status']) => void;
  onClose: (tabId: string) => void;
}

export function RdpSession({ tab, isActive, onStatusChange, onClose }: RdpSessionProps) {
  const outerRef = useRef<HTMLDivElement>(null);
  // Read by the window-level input handlers, which are bound once per connection.
  const isActiveRef = useRef(isActive);
  const releaseInputsRef = useRef<(() => void) | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sessionRef = useRef<any>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const rdpSessionIdRef = useRef<string | null>(null);
  const pushEventRef = useRef<((type: 'click' | 'key' | 'move') => void) | null>(null);
  const flushEventsRef = useRef<(() => void) | null>(null);
  const [status, setStatus] = useState<string>('Initializing...');
  const [disconnected, setDisconnected] = useState(false);
  const [disconnectMessage, setDisconnectMessage] = useState('');
  const [reconnectCount, setReconnectCount] = useState(0);
  // Heads-up shown before connecting when another user is already on the same host. The effect below
  // waits on the promise behind it, so the WebSocket is only opened once the user chooses to go on.
  const [inUsePrompt, setInUsePrompt] = useState(false);
  const inUseResolveRef = useRef<((proceed: boolean) => void) | null>(null);
  // Set once the user has chosen "Connect anyway", so the automatic retries below (remote desktop handoff,
  // compatibility mode) do not ask again. Only the manual Reconnect button clears it.
  const inUseConfirmedRef = useRef(false);
  // Sign-in asked for before connecting when the connection has no saved username or password.
  const [credentialPrompt, setCredentialPrompt] = useState<{ username: string } | null>(null);
  const credentialResolveRef = useRef<((creds: { username: string; password: string } | null) => void) | null>(null);
  // What the user typed, kept in memory for this tab's automatic retries only. Cleared by the manual
  // Reconnect button and after a failed logon, so a wrong password is asked for again.
  const promptedCredentialsRef = useRef<{ username: string; password: string } | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [fileTransferOpen, setFileTransferOpen] = useState(false);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [fileTransferProvider, setFileTransferProvider] = useState<any>(null);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const fileTransferProviderRef = useRef<any>(null);
  const fileTransferRef = useRef<RdpFileTransferHandle>(null);
  const autoCloseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const disableDisplayControlRef = useRef(false);
  const [unicodeKeyboard, setUnicodeKeyboard] = useState(() => localStorage.getItem(UNICODE_KEYBOARD_KEY) === '1');
  const unicodeKeyboardRef = useRef(unicodeKeyboard);
  // Character each held key was sent as, so its release matches even if Shift or the mode changed meanwhile.
  const heldUnicodeRef = useRef(new Map<string, string>());

  useEffect(() => {
    unicodeKeyboardRef.current = unicodeKeyboard;
    localStorage.setItem(UNICODE_KEYBOARD_KEY, unicodeKeyboard ? '1' : '0');
  }, [unicodeKeyboard]);

  // Remote audio is uncompressed PCM (~1.5 Mbit/s while sound plays), so with sound off the audio
  // channel is not even requested. Turning it off mid-session mutes at once; turning it on needs a
  // reconnect, since the channel is only negotiated when connecting.
  const [soundOn, setSoundOn] = useState(() => localStorage.getItem(SOUND_KEY) !== '0');
  // Touch input (finger-primary devices only), remembered on this device.
  const isTouch = useIsCoarsePointer();
  const [touchMode, setTouchMode] = useState<TouchMode>(() => loadTouchMode('rdp'));
  const changeTouchMode = useCallback((mode: TouchMode) => {
    setTouchMode(mode);
    saveTouchMode('rdp', mode);
  }, []);
  const soundOnRef = useRef(soundOn);
  const audioPlayerRef = useRef<RdpAudioPlayer | null>(null);
  const [audioChannelOpen, setAudioChannelOpen] = useState(false);
  // The connection's Audio option: off means the audio channel is never requested.
  const [connectionAudio, setConnectionAudio] = useState(true);

  useEffect(() => {
    soundOnRef.current = soundOn;
    localStorage.setItem(SOUND_KEY, soundOn ? '1' : '0');
    audioPlayerRef.current?.setMuted(!soundOn);
  }, [soundOn]);

  // Whether the server is currently sending display updates; reset for each new session.
  const displayAllowedRef = useRef(true);

  // ── Virtual monitors ───────────────────────────────────────────────────────
  // The size a split layout was built for, or null when the session is a single monitor.
  const splitLayoutRef = useRef<{ width: number; height: number } | null>(null);
  const relayoutPendingRef = useRef(false);
  const [monitorInfo, setMonitorInfo] = useState<{ requested: number; reported: number | null } | null>(null);

  // ── Sharp display on high-density screens ──────────────────────────────────
  // Whether this connection asks for device pixels, and the scale the session currently has.
  const hiDpiRef = useRef(false);
  const displayScaleRef = useRef<DisplayScale>(UNSCALED);

  // ── Browser drive ──────────────────────────────────────────────────────────
  const { user } = useAuth();
  const userIdRef = useRef(user?.id ?? '');
  userIdRef.current = user?.id ?? '';
  const [driveRoot, setDriveRoot] = useState<DriveDirHandle | null>(null);
  const [driveOpen, setDriveOpen] = useState(false);
  const [driveChangeCount, setDriveChangeCount] = useState(0);
  const [driveAccepted, setDriveAccepted] = useState<boolean | null>(null);

  // IronRDP's resize only sends a single monitor, which would collapse a split. With a split, a real size
  // change reconnects instead, so the layout is negotiated again; the Windows session carries on.
  // width and height are CSS pixels; a scaled session is resized in device pixels, at the screen's
  // current ratio (moving the window to another monitor or zooming the page changes it).
  const resizeSession = useCallback((width: number, height: number) => {
    const session = sessionRef.current;
    if (!session || width <= 0 || height <= 0) return;
    const scale = displayScale(window.devicePixelRatio, hiDpiRef.current, width, height);
    const px = desktopPixels(width, height, scale);
    const scaleChanged = scale.percent !== displayScaleRef.current.percent;
    const built = splitLayoutRef.current;
    if (!built) {
      if (scale.percent === 100 && !scaleChanged) {
        session.resize(px.width, px.height);
      } else {
        // The scale goes with every resize, or Windows falls back to 100%; the physical size keeps a
        // server from ignoring it (IronRDP 0.9 sends none of its own).
        session.resize(px.width, px.height, scale.percent,
          physicalMillimetres(px.width, scale.percent), physicalMillimetres(px.height, scale.percent));
      }
      displayScaleRef.current = scale;
      return;
    }
    if (relayoutPendingRef.current || (!scaleChanged && !layoutNeedsRebuild(built, px))) return;
    relayoutPendingRef.current = true;
    setStatus('Re-applying monitor layout...');
    setReconnectCount((n) => n + 1);
  }, []);

  // A hidden tab (or browser tab) needs no frames: ask the server to stop them, as a desktop client does
  // when minimized, and resume (which repaints everything) once it shows again. A recorded session keeps
  // them, so the recording still shows what happened on screen while nobody was watching.
  const syncDisplayUpdates = useCallback(() => {
    const session = sessionRef.current;
    if (!session || !displayUpdates) return;
    const recording = !!mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive';
    const allow = recording || (isActiveRef.current && document.visibilityState === 'visible');
    if (allow === displayAllowedRef.current) return;
    displayAllowedRef.current = allow;
    try { session.invokeExtension(displayUpdates(allow)); } catch { /* server without Suppress Output */ }
  }, []);

  useEffect(() => {
    document.addEventListener('visibilitychange', syncDisplayUpdates);
    return () => document.removeEventListener('visibilitychange', syncDisplayUpdates);
  }, [syncDisplayUpdates]);

  useEffect(() => {
    isActiveRef.current = isActive;
    syncDisplayUpdates();
    // Don't leave keys held down on the session the user just switched away from
    if (!isActive) {
      releaseInputsRef.current?.();
      setIsDraggingFiles(false);
    } else {
      // Drop focus left on a hidden tab's text input (e.g. an SSH terminal) so paste reaches this session
      const stale = document.activeElement as HTMLElement | null;
      if (stale && stale !== document.body && stale.getClientRects().length === 0) stale.blur();
    }
  }, [isActive]);

  // ── Fullscreen + Keyboard Lock ─────────────────────────────────────────────
  const toggleFullscreen = useCallback(() => {
    if (!document.fullscreenElement) {
      outerRef.current?.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  }, []);

  useEffect(() => {
    let fsResizeTimer: ReturnType<typeof setTimeout> | null = null;

    const onFsChange = () => {
      const inFs = !!document.fullscreenElement;
      setIsFullscreen(inFs);
      if (inFs) {
        // Lock browser-intercepted keys so they pass through to our keydown handler
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (navigator as any).keyboard?.lock(KEYBOARD_LOCK_KEYS).catch(() => {});
      } else {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (navigator as any).keyboard?.unlock?.();
      }
      // Resize after the browser finishes layout for the new fullscreen state.
      // rAF is not reliable here — fullscreenchange can fire before the element's
      // dimensions have settled. A 100 ms timeout ensures we read the correct size.
      if (fsResizeTimer) clearTimeout(fsResizeTimer);
      fsResizeTimer = setTimeout(() => {
        if (!containerRef.current) return;
        resizeSession(containerRef.current.clientWidth, Math.max(containerRef.current.clientHeight, 1));
      }, 100);
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange);
      if (fsResizeTimer) clearTimeout(fsResizeTimer);
    };
  }, [resizeSession]);

  // ── Auto-open panel on connect, close after 3 s ────────────────────────────
  useEffect(() => {
    if (status === 'Connected') {
      setPanelOpen(true);
      if (autoCloseTimer.current) clearTimeout(autoCloseTimer.current);
      autoCloseTimer.current = setTimeout(() => setPanelOpen(false), 3000);
    }
    return () => {
      if (autoCloseTimer.current) clearTimeout(autoCloseTimer.current);
    };
  }, [status]);

  // ── Reconnect handler ──────────────────────────────────────────────────────
  const handleReconnect = useCallback(() => {
    disableDisplayControlRef.current = false;
    inUseConfirmedRef.current = false;
    promptedCredentialsRef.current = null;
    relayoutPendingRef.current = false;
    setDisconnected(false);
    setDisconnectMessage('');
    setStatus('Initializing...');
    setReconnectCount((n) => n + 1);
  }, []);

  // ── RDP session ────────────────────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    let sessionRevoked = false;
    let adminDisconnected = false;
    let resizeObserver: ResizeObserver | null = null;
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    let canvasStyleGuard: MutationObserver | null = null;
    // A scaled session follows changes of devicePixelRatio, which no resize reports.
    let ratioQuery: MediaQueryList | null = null;
    let onRatioChange: (() => void) | null = null;
    let scaleResendTimer: ReturnType<typeof setTimeout> | null = null;
    const stopScaleWatch = () => {
      if (ratioQuery && onRatioChange) ratioQuery.removeEventListener('change', onRatioChange);
      ratioQuery = null;
      if (scaleResendTimer) { clearTimeout(scaleResendTimer); scaleResendTimer = null; }
    };
    let browserDrive: BrowserDrive | null = null;

    // Suppress disconnect overlay when session is revoked (global handler redirects to login)
    const onRevoked = () => { sessionRevoked = true; };
    window.addEventListener('gatwy:unauthorized', onRevoked);

    const showDisconnect = (msg: string) => {
      if (sessionRevoked) return;
      setDisconnected(true);
      setDisconnectMessage(msg);
      onStatusChange(tab.id, 'disconnected');
    };

    // Advisory only: if the check fails for any reason the connection goes ahead.
    const hostInUseByOthers = async (): Promise<boolean> => {
      try {
        const res = await fetch(`/api/v1/sessions/rdp-in-use?connectionId=${encodeURIComponent(tab.connectionId)}`, {
          credentials: 'include',
          // A slow answer must not hold the connection back: the catch below treats it as "not in use".
          signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) return false;
        return ((await res.json()) as { inUse?: boolean }).inUse === true;
      } catch {
        return false;
      }
    };

    const run = async () => {
      if (!containerRef.current) return;

      try {
        setStatus('Loading RDP module...');
        await initRdp();
        if (cancelled) return;

        setStatus('Checking the host...');
        if (!inUseConfirmedRef.current && await hostInUseByOthers()) {
          if (cancelled) return;
          setStatus('Waiting for confirmation...');
          const proceed = await new Promise<boolean>((resolve) => {
            inUseResolveRef.current = resolve;
            setInUsePrompt(true);
          });
          inUseResolveRef.current = null;
          setInUsePrompt(false);
          if (cancelled) return;
          if (!proceed) { onClose(tab.id); return; }
          inUseConfirmedRef.current = true;
        }

        setStatus('Fetching connection info...');
        const sessionRes = await fetch(`/api/v1/connections/${tab.connectionId}/session`, {
          credentials: 'include',
        });
        if (!sessionRes.ok) throw new Error('Failed to fetch connection credentials');
        const sessionInfo: {
          host: string; port: number; username: string; password: string;
          // `drive` is the effective switch: the connection's driveRedirection AND the admin setting.
          rdpOptions?: Partial<RdpOptions> & { drive?: boolean };
        } = await sessionRes.json();
        const rdpOptions: RdpOptions & { drive: boolean } = { ...DEFAULT_RDP_OPTIONS, drive: false, ...sessionInfo.rdpOptions };
        if (cancelled) return;

        // Ask before fetching the WebSocket ticket below, which expires in 30 s.
        if (needsCredentialPrompt(sessionInfo.username, sessionInfo.password)) {
          let typed = promptedCredentialsRef.current;
          if (!typed) {
            setStatus('Waiting for credentials...');
            typed = await new Promise<{ username: string; password: string } | null>((resolve) => {
              credentialResolveRef.current = resolve;
              setCredentialPrompt({ username: sessionInfo.username });
            });
            credentialResolveRef.current = null;
            setCredentialPrompt(null);
            if (cancelled) return;
            if (!typed) { onClose(tab.id); return; }
            promptedCredentialsRef.current = typed;
          }
          sessionInfo.username = typed.username;
          sessionInfo.password = typed.password;
        }

        const container = containerRef.current!;
        const canvas = document.createElement('canvas');
        // Use absolute positioning so the canvas always fills containerRef
        // regardless of canvas.height (intrinsic pixel height). Without this,
        // browsers may resolve height:100% against the canvas's intrinsic height
        // (set by IronRDP) rather than the flex-allocated container height.
        canvas.style.position = 'absolute';
        canvas.style.top = '0';
        canvas.style.left = '0';
        canvas.style.width = '100%';
        canvas.style.height = '100%';
        canvas.style.display = 'block';
        canvas.tabIndex = 0;
        // A scaled session draws in device pixels; the CSS size stays 100%, so the mouse mapping
        // (canvas pixels per CSS pixel) holds either way.
        const cssWidth = container.clientWidth || 1280;
        const cssHeight = container.clientHeight || 720;
        hiDpiRef.current = rdpOptions.hiDpi && !!desktopScaleFactor;
        const startScale = displayScale(window.devicePixelRatio, hiDpiRef.current, cssWidth, cssHeight);
        displayScaleRef.current = startScale;
        const startSize = desktopPixels(cssWidth, cssHeight, startScale);
        canvas.width = startSize.width;
        canvas.height = startSize.height;
        container.innerHTML = '';
        container.appendChild(canvas);

        // ── Intercept getContext to force preserveDrawingBuffer=true ─────────
        // IronRDP calls canvas.getContext('webgl2'/'webgl') internally when
        // renderCanvas() is invoked. By default WebGL contexts clear their
        // framebuffer after compositing (preserveDrawingBuffer=false), which
        // makes captureStream() read an already-cleared buffer → blank video.
        // We override getContext before IronRDP can call it so the context is
        // created with preserveDrawingBuffer=true, letting captureStream() read
        // the actual rendered frame on the original canvas — no mirror needed.
        const origGetContext = canvas.getContext.bind(canvas);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (canvas as any).getContext = function(contextId: string, opts?: WebGLContextAttributes) {
          if (contextId === 'webgl2' || contextId === 'webgl') {
            opts = { ...opts, preserveDrawingBuffer: true };
          }
          return origGetContext(contextId as any, opts);
        };

        // IronRDP sets absolute pixel values on canvas.style.width/height during
        // resize (e.g. '1920px'/'1080px'). After fullscreen exit the container
        // shrinks but the canvas CSS stays at the fullscreen size, causing the
        // bottom of the desktop (taskbar) to be clipped by overflow-hidden.
        // Guard against this by resetting to 100%×100% whenever IronRDP changes
        // the style attribute. This is safe — IronRDP uses canvas.width/height
        // (pixel properties) for WebGL rendering, not the CSS style properties.
        canvasStyleGuard = new MutationObserver(() => {
          if (canvas.style.position !== 'absolute') canvas.style.position = 'absolute';
          if (canvas.style.top !== '0px') canvas.style.top = '0';
          if (canvas.style.left !== '0px') canvas.style.left = '0';
          if (canvas.style.width !== '100%') canvas.style.width = '100%';
          if (canvas.style.height !== '100%') canvas.style.height = '100%';
        });
        canvasStyleGuard.observe(canvas, { attributes: true, attributeFilter: ['style'] });

        const ticket = await getWsTicket();
        if (cancelled) return;

        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        // The ticket goes in a WebSocket subprotocol rather than the URL, keeping it out of access and
        // proxy logs; the server selects only gatwy.rdp, so it is never echoed back.
        const wsUrl = `${proto}//${window.location.host}/ws/rdp-raw?connectionId=${encodeURIComponent(tab.connectionId)}`;
        const wsProtocols = [RDP_SUBPROTOCOL, `${TICKET_SUBPROTOCOL_PREFIX}${ticket}`];

        setStatus('Connecting...');
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { SessionBuilder, DesktopSize, ClipboardData } = Backend as any;

        // ── Clipboard Service (replaces custom clipboard handling) ───────────
        const clipboardService = new RdpClipboardService({ ClipboardData });
        await clipboardService.init();

        // ── File Transfer Provider ───────────────────────────────────────────
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let ftProvider: any = null;
        if (RdpFileTransferProviderClass) {
          ftProvider = new RdpFileTransferProviderClass({
            chunkSize: 64 * 1024,
            onUploadStarted: () => clipboardService.suppressMonitoring(),
            onUploadFinished: () => clipboardService.resumeMonitoring(),
          });
          setFileTransferProvider(ftProvider);
          fileTransferProviderRef.current = ftProvider;
        }

        // ── Software cursor state (for recording compositing) ────────────────
        // The CSS cursor is a hardware overlay and never appears in captureStream.
        // IronRDP provides the cursor as a data URL via setCursorStyleCallback;
        // we keep a decoded HTMLImageElement + hotspot + latest mouse position so
        // the recording compositor can draw the cursor onto each frame.
        // Initialized below to defaultArrowImg once that is built.
        let recCursorImg: HTMLImageElement | null = null; // reassigned after defaultArrowImg
        let recCursorHX = 0;
        let recCursorHY = 0;
        let recMouseX = 0;
        let recMouseY = 0;
        let recCursorVisible = true;

        // Pre-draw a fallback arrow cursor for when IronRDP reports kind='default'.
        // Without this, the cursor disappears whenever the remote desktop switches
        // to a system cursor (text, resize handles, etc.) — the CSS cursor shows
        // the OS arrow but the compositor sees null and draws nothing.
        const defaultArrowImg = (() => {
          const c = document.createElement('canvas');
          c.width = 14; c.height = 20;
          const cx = c.getContext('2d')!;
          cx.strokeStyle = '#000';
          cx.fillStyle = '#fff';
          cx.lineWidth = 1.5;
          cx.beginPath();
          cx.moveTo(1, 1);
          cx.lineTo(1, 15);
          cx.lineTo(4, 12);
          cx.lineTo(6.5, 18);
          cx.lineTo(8.5, 17);
          cx.lineTo(6, 11);
          cx.lineTo(10, 11);
          cx.closePath();
          cx.fill();
          cx.stroke();
          const img = new Image();
          img.src = c.toDataURL();
          return img;
        })();
        // Start with the fallback arrow so cursor is visible from the very first frame,
        // even before setCursorStyleCallback has fired.
        recCursorImg = defaultArrowImg;

        // The server draws pointers for its own scale: at 200% a 32-pixel arrow arrives as 64 pixels,
        // which CSS would show at 64 CSS pixels. Shrink it to CSS pixels; the newest pointer wins.
        let cursorSeq = 0;
        const setCssCursor = (data: string, hx: number, hy: number) => {
          const seq = ++cursorSeq;
          const ratio = displayScaleRef.current.ratio;
          if (!(ratio > 1)) { canvas.style.cursor = `url(${data}) ${hx} ${hy}, auto`; return; }
          const src = new Image();
          src.onload = () => {
            if (seq !== cursorSeq) return;
            const size = cssCursorSize(src.naturalWidth, src.naturalHeight, hx, hy, ratio);
            const c = document.createElement('canvas');
            c.width = size.width;
            c.height = size.height;
            const cx = c.getContext('2d');
            if (!cx) return;
            cx.imageSmoothingQuality = 'high';
            cx.drawImage(src, 0, 0, size.width, size.height);
            canvas.style.cursor = `url(${c.toDataURL()}) ${size.hotspotX} ${size.hotspotY}, auto`;
          };
          src.src = data;
        };

        // ── Click ripple effect (for recording) ──────────────────────────────
        // Draws an expanding, fading circle on each mouse click so reviewers
        // can see exactly where and when clicks happened during playback.
        interface ClickRipple { x: number; y: number; t: number; color: string }
        const RIPPLE_DURATION = 400; // ms
        const RIPPLE_MAX_R = 28;     // max radius in canvas pixels
        const RIPPLE_COLORS: Record<number, string> = {
          0: 'rgba(59,130,246,A)',  // left  — blue
          1: 'rgba(156,163,175,A)', // middle — gray
          2: 'rgba(239,68,68,A)',   // right — red
        };
        const clickRipples: ClickRipple[] = [];

        const onRecMouseMove = (e: MouseEvent) => {
          const rect = canvas.getBoundingClientRect();
          const scaleX = canvas.width / rect.width;
          const scaleY = canvas.height / rect.height;
          recMouseX = (e.clientX - rect.left) * scaleX;
          recMouseY = (e.clientY - rect.top) * scaleY;
        };
        canvas.addEventListener('mousemove', onRecMouseMove);

        const builder = new SessionBuilder()
          .destination(`${sessionInfo.host}:${sessionInfo.port}`)
          .proxyAddress(wsUrl)
          .webSocketProtocols(wsProtocols)
          .authToken(ticket)
          .desktopSize(new DesktopSize(canvas.width, canvas.height))
          .renderCanvas(canvas)
          .setCursorStyleCallbackContext(null)
          .setCursorStyleCallback(
            (kind: string, data: string | undefined, hx: number, hy: number) => {
              // Update CSS cursor for the live session
              if (kind === 'none') {
                cursorSeq++;
                canvas.style.cursor = 'none';
                recCursorVisible = false;
              } else if (kind === 'url' && data) {
                setCssCursor(data, hx, hy);
                recCursorVisible = true;
                recCursorHX = hx;
                recCursorHY = hy;
                // Decode the cursor image for the recording compositor
                const img = new Image();
                img.src = data;
                recCursorImg = img;
              } else {
                cursorSeq++;
                canvas.style.cursor = 'default';
                recCursorVisible = true;
                recCursorHX = 0;
                recCursorHY = 0;
                recCursorImg = defaultArrowImg;
              }
            },
          )
          .remoteClipboardChangedCallback(clipboardService.onRemoteClipboardChanged)
          .forceClipboardUpdateCallback(clipboardService.onForceClipboardUpdate);

        if (!disableDisplayControlRef.current) {
          builder.extension(displayControl!(true));
        }

        if (enableCredssp) {
          builder.extension(enableCredssp(true));
        }

        // Since IronRDP 0.9 the callback is the only way to hand over the account, and CredSSP requires it.
        builder.extension(credentialsCallback!(() => toRdpCredentials(sessionInfo.username, sessionInfo.password)));
        builder.extension(clientName!(RDP_CLIENT_NAME));
        // IronRDP only offers H.264 when WebCodecs can decode it, so this is safe to leave on.
        if (gfxH264) builder.extension(gfxH264(rdpOptions.h264));
        if (performanceFlags) builder.extension(performanceFlags(rdpOptions.performanceFlags));
        if (keyboardLayout && rdpOptions.keyboardLayout) builder.extension(keyboardLayout(rdpOptions.keyboardLayout));
        if (desktopScaleFactor && startScale.percent !== 100) builder.extension(desktopScaleFactor(startScale.percent));

        // Virtual monitors: split the canvas into side-by-side monitors for Windows to snap to.
        const split = monitorLayout ? splitMonitors(canvas.width, canvas.height, rdpOptions.monitors) : null;
        splitLayoutRef.current = split ? { width: canvas.width, height: canvas.height } : null;
        setMonitorInfo(split ? { requested: split.length, reported: null } : null);
        if (split) {
          builder.extension(monitorLayout!(split));
          if (monitorLayoutCallback) {
            builder.extension(monitorLayoutCallback((monitors) => {
              setMonitorInfo({ requested: split.length, reported: monitors.length });
            }));
          }
        }

        // Browser drive: allowed by both the connection and the admin (the server folds both into
        // rdpOptions.drive), and only where the browser has a private file system.
        let driveReplyTo: ((reply: DriveReply) => void) | null = null;
        const earlyDriveReplies: DriveReply[] = [];
        setDriveAccepted(null);
        if (rdpOptions.drive && drives && driveRequestCallback && driveReply && browserDriveSupported()) {
          try {
            const root = await openBrowserDriveRoot(userIdRef.current);
            if (cancelled) return;
            browserDrive = new BrowserDrive(
              root,
              (reply) => { if (driveReplyTo) driveReplyTo(reply); else earlyDriveReplies.push(reply); },
              {
                estimate: () => navigator.storage.estimate(),
                onAnnounced: (accepted) => setDriveAccepted(accepted),
                onChange: () => setDriveChangeCount((n) => n + 1),
              },
            );
            builder.extension(drives([{ deviceId: DRIVE_DEVICE_ID, name: DRIVE_NAME }]));
            builder.extension(driveRequestCallback(browserDrive.handle));
            setDriveRoot(root);
          } catch (err) {
            // e.g. private browsing without OPFS: connect without the drive
            console.warn('[RDP] Browser drive unavailable:', err);
            browserDrive = null;
          }
        }

        audioPlayerRef.current?.dispose();
        audioPlayerRef.current = null;
        setConnectionAudio(rdpOptions.audio);
        if (rdpOptions.audio && soundOnRef.current && audioPlayback) {
          const player = new RdpAudioPlayer(false);
          audioPlayerRef.current = player;
          builder.extension(audioPlayback(player.handle));
        }
        setAudioChannelOpen(!!audioPlayerRef.current);

        // Register file transfer extensions on the builder
        if (ftProvider) {
          const ftExtensions = ftProvider.getBuilderExtensions();
          for (const ext of ftExtensions) {
            builder.extension(ext);
          }
        }

        // The WASM client owns the proxy socket, so watch its construction to learn why it closed.
        const NativeWebSocket = window.WebSocket;
        window.WebSocket = new Proxy(NativeWebSocket, {
          construct(target, args: ConstructorParameters<typeof WebSocket>) {
            const sock = new target(...args);
            if (String(args[0]) === wsUrl) {
              sock.addEventListener('close', (ev) => {
                if (ev.code === ADMIN_DISCONNECT_CODE) adminDisconnected = true;
              });
            }
            return sock;
          },
        });
        let session: Awaited<ReturnType<typeof builder.connect>>;
        try {
          session = await builder.connect();
        } finally {
          window.WebSocket = NativeWebSocket;
        }

        if (cancelled) {
          session.shutdown();
          return;
        }

        sessionRef.current = session;
        displayAllowedRef.current = true; // a new session starts with display updates on
        relayoutPendingRef.current = false;
        if (browserDrive) {
          driveReplyTo = (reply) => {
            try { session.invokeExtension(driveReply!(reply)); } catch { /* session closing */ }
          };
          earlyDriveReplies.splice(0).forEach(driveReplyTo);
        }
        setStatus('Connected');
        onStatusChange(tab.id, 'connected');

        // ── RDP recording via compositor canvas + MediaRecorder ──────────────
        // The CSS cursor is a hardware overlay invisible to captureStream.
        // We composite the WebGL frame + decoded cursor image onto a 2D canvas
        // each rAF tick and capture that compositor instead.
        try {
          const recRes = await fetch('/api/v1/sessions/rdp-session', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'include',
            body: JSON.stringify({ connectionId: tab.connectionId }),
          });
          if (recRes.ok) {
            const recData = await recRes.json() as { sessionId: string | null; shouldRecord: boolean };
            if (recData.shouldRecord && recData.sessionId) {
              rdpSessionIdRef.current = recData.sessionId;
              const mimeType = MediaRecorder.isTypeSupported('video/webm; codecs=vp9')
                ? 'video/webm; codecs=vp9'
                : 'video/webm';

              // Compositor: 2D canvas that merges the WebGL frame + software cursor
              const compositor = document.createElement('canvas');
              compositor.width = canvas.width;
              compositor.height = canvas.height;
              const ctx2d = compositor.getContext('2d')!;

              // Keep compositor size in sync when IronRDP resizes the RDP canvas
              const compSizeObserver = new MutationObserver(() => {
                if (compositor.width !== canvas.width) compositor.width = canvas.width;
                if (compositor.height !== canvas.height) compositor.height = canvas.height;
              });
              compSizeObserver.observe(canvas, { attributes: true, attributeFilter: ['width', 'height'] });

              let recRafId = 0;
              function drawCompositeFrame() {
                // Copy RDP frame (preserveDrawingBuffer=true ensures it's readable)
                ctx2d.drawImage(canvas, 0, 0);
                // Draw click ripples
                const now = performance.now();
                for (let i = clickRipples.length - 1; i >= 0; i--) {
                  const r = clickRipples[i];
                  const elapsed = now - r.t;
                  if (elapsed > RIPPLE_DURATION) { clickRipples.splice(i, 1); continue; }
                  const progress = elapsed / RIPPLE_DURATION;
                  const radius = RIPPLE_MAX_R * progress;
                  const alpha = (1 - progress) * 0.6;
                  const color = r.color.replace('A', String(alpha));
                  ctx2d.beginPath();
                  ctx2d.arc(r.x, r.y, radius, 0, Math.PI * 2);
                  ctx2d.strokeStyle = color;
                  ctx2d.lineWidth = 2;
                  ctx2d.stroke();
                  // Small filled dot at center
                  ctx2d.beginPath();
                  ctx2d.arc(r.x, r.y, 3, 0, Math.PI * 2);
                  ctx2d.fillStyle = r.color.replace('A', String(alpha * 0.8));
                  ctx2d.fill();
                }
                // Draw software cursor on top
                if (recCursorVisible && recCursorImg?.complete && recCursorImg.naturalWidth > 0) {
                  ctx2d.drawImage(recCursorImg, recMouseX - recCursorHX, recMouseY - recCursorHY);
                }
                recRafId = requestAnimationFrame(drawCompositeFrame);
              }
              recRafId = requestAnimationFrame(drawCompositeFrame);

              const stream = compositor.captureStream(10);
              const mr = new MediaRecorder(stream, { mimeType });

              // Track the last chunk upload so finalize waits for it
              let lastChunkFetch: Promise<void> = Promise.resolve();

              mr.ondataavailable = (e) => {
                if (e.data.size > 0 && rdpSessionIdRef.current) {
                  lastChunkFetch = e.data.arrayBuffer().then((buf) => {
                    return fetch(`/api/v1/sessions/${rdpSessionIdRef.current}/recording/chunk`, {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/octet-stream' },
                      credentials: 'include',
                      body: buf,
                    }).then(() => {}).catch(() => {});
                  }).catch(() => {});
                }
              };

              // onstop fires after the last ondataavailable — wait for its upload then finalize
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              (mr as any)._finalizeOnStop = (sessionId: string) => {
                mr.onstop = () => {
                  lastChunkFetch.finally(() => {
                    fetch(`/api/v1/sessions/${sessionId}/recording/finalize`, {
                      method: 'POST',
                      credentials: 'include',
                    }).catch(() => {});
                  });
                };
              };

              mr.start(5000);
              mediaRecorderRef.current = mr;

              // ── Activity event capture for playback heatmap ──────────
              const recStartTime = performance.now();
              let eventBuffer: { elapsed: number; type: string }[] = [];
              function pushEvent(type: 'click' | 'key' | 'move') {
                eventBuffer.push({ elapsed: (performance.now() - recStartTime) / 1000, type });
              }
              function flushEvents() {
                if (eventBuffer.length === 0 || !rdpSessionIdRef.current) return;
                const batch = eventBuffer;
                eventBuffer = [];
                fetch(`/api/v1/sessions/${rdpSessionIdRef.current}/recording/events`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  credentials: 'include',
                  body: JSON.stringify(batch),
                }).catch(() => {});
              }
              const eventFlushInterval = setInterval(flushEvents, 5000);

              // Store helpers in refs for input handlers to call
              pushEventRef.current = pushEvent;
              flushEventsRef.current = () => { clearInterval(eventFlushInterval); flushEvents(); };
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              (mr as any)._flushAndStop = flushEventsRef.current;

              // Store cleanup refs on the mr object for teardown
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              (mr as any)._recRafId = recRafId;
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              (mr as any)._compSizeObserver = compSizeObserver;
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              (mr as any)._stopRaf = () => { cancelAnimationFrame(recRafId); compSizeObserver.disconnect(); };
            }
          }
        } catch { /* recording unavailable — ignore */ }

        // Once recording is settled: a session opened in a background tab stops its frames right away.
        syncDisplayUpdates();

        // Clean up the mousemove listener (used for cursor compositing)
        // when session.run() returns — do it in finally block via the session end path

        // ── Auto-resize (debounced) ────────────────────────────────────────
        resizeObserver = new ResizeObserver(() => {
          if (resizeTimer) clearTimeout(resizeTimer);
          resizeTimer = setTimeout(() => {
            if (!containerRef.current) return;
            resizeSession(containerRef.current.clientWidth, Math.max(containerRef.current.clientHeight, 1));
          }, RESIZE_DEBOUNCE_MS);
        });
        resizeObserver.observe(container);

        if (hiDpiRef.current) {
          const resizeToContainer = () => {
            if (!containerRef.current) return;
            resizeSession(containerRef.current.clientWidth, Math.max(containerRef.current.clientHeight, 1));
          };
          // A media query that stops matching when devicePixelRatio changes; re-armed for the new ratio.
          const watchRatio = () => {
            stopScaleWatch();
            ratioQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
            onRatioChange = () => { watchRatio(); resizeToContainer(); };
            ratioQuery.addEventListener('change', onRatioChange);
          };
          watchRatio();
          // IronRDP 0.9 sends the connect-time scale without a physical size, which Windows Server 2025
          // ignores when it reconnects a session left at another scale. Once Display Control is up, say
          // it again with one. A split layout is negotiated at connect and must not get a single monitor.
          if (displayScaleRef.current.percent !== 100 && !splitLayoutRef.current) {
            scaleResendTimer = setTimeout(() => { scaleResendTimer = null; resizeToContainer(); }, SCALE_RESEND_MS);
          }
        }

        // ── Input event wiring ─────────────────────────────────────────────
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { InputTransaction, DeviceEvent } = Backend as any;

        let lastMoveEventTime = 0;

        // The remote session keeps its own Num/Caps/Scroll Lock state, which starts
        // off — so a numpad key arrives as Home/End/arrows however the local keyboard
        // is set. RDP's lock-key sync sets the remote state; push ours whenever it
        // differs, and again after focus returns in case it changed elsewhere.
        let lastLocks = '';
        const syncLockKeys = (e: KeyboardEvent | MouseEvent) => {
          if (typeof e.getModifierState !== 'function') return;
          const num = e.getModifierState('NumLock');
          const caps = e.getModifierState('CapsLock');
          const scroll = e.getModifierState('ScrollLock');
          const state = `${num}|${caps}|${scroll}`;
          if (state === lastLocks) return;
          lastLocks = state;
          try { session.synchronizeLockKeys(scroll, num, caps, false); } catch { /* unsupported */ }
        };

        const applyEvents = (...events: unknown[]) => {
          const tx = new InputTransaction();
          events.forEach((e) => tx.addEvent(e));
          session.applyInputs(tx);
        };

        const onMouseMove = (e: MouseEvent) => {
          // From clientX rather than offsetX: same for real mouse events on this border-less
          // canvas, and also right for the synthetic ones the touch overlays dispatch.
          const rect = canvas.getBoundingClientRect();
          const scaleX = canvas.width / rect.width;
          const scaleY = canvas.height / rect.height;
          applyEvents(DeviceEvent.mouseMove(Math.round((e.clientX - rect.left) * scaleX), Math.round((e.clientY - rect.top) * scaleY)));
          // Throttled activity tracking for heatmap (every 500ms)
          const now = performance.now();
          if (now - lastMoveEventTime > 500) {
            pushEventRef.current?.('move');
            lastMoveEventTime = now;
          }
        };

        const onMouseDown = (e: MouseEvent) => {
          audioPlayerRef.current?.resume(); // browsers only start audio after a gesture
          syncLockKeys(e);
          canvas.focus();
          e.preventDefault();
          applyEvents(DeviceEvent.mouseButtonPressed(e.button));
          // Record click ripple for the compositor
          const colorTpl = RIPPLE_COLORS[e.button] ?? RIPPLE_COLORS[0];
          clickRipples.push({ x: recMouseX, y: recMouseY, t: performance.now(), color: colorTpl });
          pushEventRef.current?.('click');
        };
        const onMouseUp = (e: MouseEvent) => {
          e.preventDefault();
          applyEvents(DeviceEvent.mouseButtonReleased(e.button));
        };
        const onWheel = (e: WheelEvent) => {
          e.preventDefault();
          const isVertical = Math.abs(e.deltaY) >= Math.abs(e.deltaX);
          const delta = isVertical ? e.deltaY : e.deltaX;
          applyEvents(DeviceEvent.wheelRotations(isVertical, -delta, 0));
        };

        // Keyboard — capture phase so our preventDefault fires before browser shortcuts.
        // Ctrl+C / Ctrl+V are excluded so browser copy/paste events still fire for
        // the clipboard bridge. OS-level shortcuts (Alt+Tab, Win+*) are unreachable
        // from JS; use fullscreen + Keyboard Lock for browser-level ones (Ctrl+Tab etc.).
        // Without a readable clipboard (Firefox), a paste chord is held back until the
        // paste event has pushed the local clipboard to the remote, so the remote's
        // paste sees it.
        const PASTE_HOLD_MS = 250;
        let heldKeys: Array<() => void> | null = null;
        let heldKeysTimer: ReturnType<typeof setTimeout> | null = null;
        const releaseHeldKeys = () => {
          if (heldKeysTimer) clearTimeout(heldKeysTimer);
          heldKeysTimer = null;
          const queued = heldKeys;
          heldKeys = null;
          queued?.forEach((fn) => fn());
        };

        const isTextInputFocused = (allowMobileKeyboard: boolean) => {
          const active = document.activeElement;
          return !!active &&
            active !== canvas &&
            !(allowMobileKeyboard && (active as HTMLElement).getAttribute('data-mobile-keyboard') === 'true') &&
            (active.tagName === 'INPUT' ||
              active.tagName === 'TEXTAREA' ||
              active.tagName === 'SELECT' ||
              (active as HTMLElement).isContentEditable);
        };

        const onKey = (e: KeyboardEvent) => {
          // Don't capture keyboard when a text input elsewhere on the page has focus
          // (e.g. the connection modal, search boxes, etc.). The mobile keyboard
          // textarea (data-mobile-keyboard) is allowed through.
          if (isTextInputFocused(true)) return;
          if (e.type === 'keydown') audioPlayerRef.current?.resume();

          const noExtraModifiers = !e.altKey && !e.metaKey;
          const isPasteChord = noExtraModifiers && (
            (e.code === 'KeyV' && e.ctrlKey) ||
            (e.code === 'Insert' && e.shiftKey && !e.ctrlKey)
          );
          const pasteViaEvent = clipboardService.usesPasteEvent && isPasteChord;
          const isBrowserClipboard =
            (e.code === 'KeyC' || e.code === 'KeyV') && e.ctrlKey && noExtraModifiers;
          if (!isBrowserClipboard && !pasteViaEvent) e.preventDefault();

          // Some browsers report the pre-toggle state on a lock key's keydown;
          // the matching keyup reports the new one and corrects it.
          syncLockKeys(e);

          let action = rdpKeyAction(e, unicodeKeyboardRef.current);
          const held = heldUnicodeRef.current;
          if (e.type === 'keyup' && held.has(e.code)) {
            action = { kind: 'unicode', pressed: false, key: held.get(e.code)! };
            held.delete(e.code);
          } else if (action?.kind === 'unicode' && action.pressed) {
            held.set(e.code, action.key);
          }
          if (!action) return;

          const forward = () => {
            if (action.pressed) {
              pushEventRef.current?.('key');
            }
            if (action.kind === 'scancode') {
              applyEvents(action.pressed ? DeviceEvent.keyPressed(action.scancode) : DeviceEvent.keyReleased(action.scancode));
            } else {
              applyEvents(action.pressed ? DeviceEvent.unicodePressed(action.key) : DeviceEvent.unicodeReleased(action.key));
            }
          };

          if (heldKeys) {
            heldKeys.push(forward);
          } else if (pasteViaEvent && e.type === 'keydown') {
            heldKeys = [forward];
            heldKeysTimer = setTimeout(releaseHeldKeys, PASTE_HOLD_MS);
          } else {
            forward();
          }
        };

        const onPaste = (e: ClipboardEvent) => {
          if (isTextInputFocused(false)) {
            releaseHeldKeys();
            return;
          }
          clipboardService.handlePaste(e).catch(() => {}).finally(releaseHeldKeys);
        };

        const onBlur = () => {
          if (heldKeysTimer) clearTimeout(heldKeysTimer);
          heldKeysTimer = null;
          heldKeys = null;
          session.releaseAllInputs();
          heldUnicodeRef.current.clear();
          lastLocks = ''; // re-sync on the next event — locks may change while away
        };
        const onContextMenu = (e: Event) => e.preventDefault();
        const isFileDrag = (e: DragEvent) =>
          !!e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files');

        const onFileDragEnter = (e: DragEvent) => {
          if (!isFileDrag(e) || !fileTransferProviderRef.current) return;
          e.preventDefault();
          setIsDraggingFiles(true);
        };
        const onFileDragOver = (e: DragEvent) => {
          if (!isFileDrag(e) || !fileTransferProviderRef.current) return;
          e.preventDefault();
          setIsDraggingFiles(true);
        };
        const onFileDragLeave = (e: DragEvent) => {
          // Only clear when leaving the viewport entirely
          if (e.relatedTarget == null) setIsDraggingFiles(false);
        };
        const onFileDrop = async (e: DragEvent) => {
          if (!isFileDrag(e) || !fileTransferProviderRef.current) return;
          e.preventDefault();
          setIsDraggingFiles(false);
          setFileTransferOpen(true);
          await fileTransferRef.current?.handleNativeDrop(e);
        };

        // Start clipboard monitoring now that session is ready
        clipboardService.setSession(session);
        clipboardService.startMonitoring();

        // Wire file transfer provider session
        if (ftProvider) {
          ftProvider.setSession(session);
        }

        canvas.addEventListener('mousemove', onMouseMove);
        canvas.addEventListener('mousedown', onMouseDown);
        canvas.addEventListener('mouseup', onMouseUp);
        canvas.addEventListener('wheel', onWheel, { passive: false });
        canvas.addEventListener('contextmenu', onContextMenu);
        // Hidden tabs stay mounted, so only the active one may react to window-level input
        const tabIsActive = () => isActiveRef.current;
        const onKeyActive = whenActive(tabIsActive, onKey);
        const onPasteActive = whenActive(tabIsActive, onPaste);
        const onFileDragEnterActive = whenActive(tabIsActive, onFileDragEnter);
        const onFileDragOverActive = whenActive(tabIsActive, onFileDragOver);
        const onFileDragLeaveActive = whenActive(tabIsActive, onFileDragLeave);
        const onFileDropActive = whenActive(tabIsActive, onFileDrop);
        releaseInputsRef.current = onBlur;
        // Capture phase: our handler runs before the browser acts on shortcuts
        window.addEventListener('keydown', onKeyActive, true);
        window.addEventListener('keyup', onKeyActive, true);
        window.addEventListener('paste', onPasteActive, false);
        window.addEventListener('blur', onBlur, false);
        window.addEventListener('dragenter', onFileDragEnterActive, false);
        window.addEventListener('dragover', onFileDragOverActive, false);
        window.addEventListener('dragleave', onFileDragLeaveActive, false);
        window.addEventListener('drop', onFileDropActive, false);

        const termination = await session.run();
        const endReason = terminationReason(termination);

        void browserDrive?.closeAll();
        browserDrive = null;
        setDriveRoot(null);
        setDriveOpen(false);
        audioPlayerRef.current?.dispose();
        audioPlayerRef.current = null;
        clipboardService.dispose();
        if (ftProvider?.dispose) ftProvider.dispose();
        setFileTransferProvider(null);
        fileTransferProviderRef.current = null;
        resizeObserver?.disconnect();
        if (resizeTimer) clearTimeout(resizeTimer);
        stopScaleWatch();
        canvas.removeEventListener('mousemove', onMouseMove);
        canvas.removeEventListener('mousedown', onMouseDown);
        canvas.removeEventListener('mouseup', onMouseUp);
        canvas.removeEventListener('wheel', onWheel);
        canvas.removeEventListener('contextmenu', onContextMenu);
        releaseInputsRef.current = null;
        window.removeEventListener('keydown', onKeyActive, true);
        window.removeEventListener('keyup', onKeyActive, true);
        window.removeEventListener('paste', onPasteActive);
        window.removeEventListener('blur', onBlur);
        window.removeEventListener('dragenter', onFileDragEnterActive);
        window.removeEventListener('dragover', onFileDragOverActive);
        window.removeEventListener('dragleave', onFileDragLeaveActive);
        window.removeEventListener('drop', onFileDropActive);

        if (!cancelled) showDisconnect(adminDisconnected ? ADMIN_DISCONNECT_REASON : describeTermination(endReason));
      } catch (err) {
        stopScaleWatch();
        void browserDrive?.closeAll();
        browserDrive = null;
        setDriveRoot(null);
        if (!cancelled) {
          // The close event arrives just before run() rejects, so an admin disconnect also lands here.
          if (adminDisconnected) { showDisconnect(ADMIN_DISCONNECT_REASON); return; }
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const e = err as any;
          let msg: string;
          if (e && typeof e.kind === 'function') {
            const kindNum: number = e.kind();
            const kindNames: Record<number, string> = {
              0: 'General', 1: 'WrongPassword', 2: 'LogonFailure',
              3: 'AccessDenied', 4: 'RDCleanPath', 5: 'ProxyConnect', 6: 'NegotiationFailure',
            };
            const kindName = kindNames[kindNum] ?? `Unknown(${kindNum})`;
            // A rejected logon must not be retried with the same typed password.
            if (kindNum === 1 || kindNum === 2) promptedCredentialsRef.current = null;
            const backtrace = typeof e.backtrace === 'function' ? e.backtrace() : '';

            // Translate internal error codes into user-friendly messages
            if (kindNum === 4 /* RDCleanPath */) {
              msg = 'Could not establish a secure connection to the remote host. '
                + 'This usually means the server\'s TLS certificate is self-signed or untrusted. '
                + 'Try editing the connection and disabling "Certificate validation".';
            } else if (kindNum === 1 /* WrongPassword */) {
              msg = 'Authentication failed — the username or password is incorrect.';
            } else if (kindNum === 2 /* LogonFailure */) {
              msg = 'Logon failed — check the credentials or verify the account is not locked.';
            } else if (kindNum === 3 /* AccessDenied */) {
              msg = 'Access denied — the account does not have permission to log on via RDP.';
            } else if (kindNum === 5 /* ProxyConnect */) {
              msg = 'Could not reach the remote host. Check that the hostname and port are correct and the server is online.';
            } else if (kindNum === 6 /* NegotiationFailure */) {
              msg = 'Protocol negotiation failed — the remote host may not support the required security level.';
            } else if (kindNum === 0 && backtrace && isMidActivationRedirectError(backtrace)) {
              setStatus('Following remote desktop handoff...');
              setReconnectCount((n) => n + 1);
              return;
            } else if (
              kindNum === 0 && backtrace && !disableDisplayControlRef.current
              && (backtrace.includes('invalid state')
                // Some servers send a truncated Deactivate All PDU when Display Control resizes
                || (backtrace.includes('ShareControlHeader') && backtrace.includes('not enough bytes')))
            ) {
              // Some non-Windows RDP servers reject the Display Control channel.
              // Retry without RDPEDISP, but keep CredSSP enabled because GNOME
              // remote desktop requires NLA during its handoff flow.
              disableDisplayControlRef.current = true;
              setStatus('Retrying in compatibility mode...');
              setReconnectCount((n) => n + 1);
              return;
            } else {
              msg = `Connection error [${kindName}]${backtrace ? ': ' + backtrace : ''}`;
            }
          } else {
            msg = err instanceof Error ? err.message : String(err);
          }
          console.error('[RDP] Session error:', err, msg);
          showDisconnect(msg);
        }
      }
    };

    run();

    return () => {
      cancelled = true;
      inUseResolveRef.current?.(false); // a pending heads-up must not keep the effect waiting
      credentialResolveRef.current?.(null); // nor a pending sign-in
      window.removeEventListener('gatwy:unauthorized', onRevoked);
      resizeObserver?.disconnect();
      canvasStyleGuard?.disconnect();
      if (resizeTimer) clearTimeout(resizeTimer);
      stopScaleWatch();
      // Stop the compositor rAF loop and size observer used for cursor recording
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (mediaRecorderRef.current as any)?._stopRaf?.();

      const capturedSessionId = rdpSessionIdRef.current;
      rdpSessionIdRef.current = null;

      const mr = mediaRecorderRef.current;
      mediaRecorderRef.current = null;

      // Flush remaining activity events before stopping
      flushEventsRef.current?.();
      pushEventRef.current = null;
      flushEventsRef.current = null;

      if (mr && mr.state !== 'inactive') {
        // Wire up onstop BEFORE calling stop() so it fires after the last chunk upload
        if (capturedSessionId) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (mr as any)._finalizeOnStop?.(capturedSessionId);
        }
        mr.stop();
      } else if (capturedSessionId) {
        // Recorder never started (recording disabled) — still mark session ended
        fetch(`/api/v1/sessions/${capturedSessionId}/recording/finalize`, {
          method: 'POST',
          credentials: 'include',
        }).catch(() => {});
      }

      if (sessionRef.current) {
        try { sessionRef.current.shutdown(); } catch { /* ignore */ }
        sessionRef.current = null;
      }
      audioPlayerRef.current?.dispose();
      audioPlayerRef.current = null;
      void browserDrive?.closeAll(); // commit any write the host left open
      browserDrive = null;
    };
    // reconnectCount is intentionally included: incrementing it re-runs this effect
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, tab.connectionId, onStatusChange, reconnectCount]);

  return (
    <div ref={outerRef} className="absolute inset-0 flex flex-col bg-black overflow-hidden">
      <div ref={containerRef} className="flex-1 w-full relative">
        {/* Drag-and-drop blur overlay — covers the full RDP canvas */}
        {isDraggingFiles && (
          <div className="absolute inset-0 z-50 flex flex-col items-center justify-center gap-3 backdrop-blur-sm bg-black/40 pointer-events-none">
            <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="1.5">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="17 8 12 3 7 8" />
              <line x1="12" y1="3" x2="12" y2="15" />
            </svg>
            <span className="text-white text-lg font-semibold drop-shadow">Drop files to upload</span>
          </div>
        )}
        <RdpTouchScreen hostRef={containerRef} enabled={isTouch && status === 'Connected' && touchMode === 'touchscreen'} />
        <VncTouchPad hostRef={containerRef} enabled={isTouch && status === 'Connected' && touchMode === 'touchpad'} />
      </div>

      {/* Mobile soft-keyboard FAB — touch devices only */}
      <RdpMobileKeyboard connected={status === 'Connected'} />

      {/* Heads-up: another user is already connected to this host */}
      {inUsePrompt && (
        <div className="absolute inset-0 bg-black/70 backdrop-blur-xs flex items-center justify-center z-20">
          <div className="bg-surface border border-border rounded-xl p-6 shadow-2xl flex flex-col items-center gap-4 w-80 max-w-[calc(100%-1.5rem)]">
            <div className="w-12 h-12 rounded-full bg-amber-500/15 flex items-center justify-center">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-amber-400">
                <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                <line x1="12" y1="9" x2="12" y2="13" />
                <circle cx="12" cy="17" r="0.5" fill="currentColor" />
              </svg>
            </div>
            <div className="text-center">
              <h3 className="text-text-primary font-semibold">Host already in use</h3>
              <p className="text-text-secondary text-xs mt-1 break-words">
                Another user is already connected to this host. Connecting may disconnect them.
              </p>
            </div>
            <div className="flex flex-col sm:flex-row gap-3 w-full">
              <button onClick={() => inUseResolveRef.current?.(false)}
                className="flex-1 py-2 px-3 text-sm border border-border rounded-lg hover:bg-surface-hover text-text-secondary transition-colors">
                Cancel
              </button>
              <button onClick={() => inUseResolveRef.current?.(true)}
                className="flex-1 py-2 px-3 text-sm bg-accent text-white rounded-lg hover:bg-accent-hover font-medium transition-colors">
                Connect anyway
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Sign-in for a connection saved without a username or password */}
      {credentialPrompt && (
        <RdpCredentialPrompt
          initialUsername={credentialPrompt.username}
          onSubmit={(username, password) => credentialResolveRef.current?.({ username, password })}
          onCancel={() => credentialResolveRef.current?.(null)}
        />
      )}

      {/* Disconnect overlay */}
      <DisconnectOverlay
        show={disconnected}
        message={disconnectMessage}
        onExit={() => onClose(tab.id)}
        onReconnect={handleReconnect}
      />

      {/* Right-side flyout panel */}
      {/* Backdrop — closes panel when clicking the session canvas */}
      {panelOpen && (
        <div
          className="absolute inset-0 z-10"
          onClick={() => setPanelOpen(false)}
        />
      )}

      {/* Tab trigger — always visible on the right edge */}
      <div className="absolute right-0 top-1/2 -translate-y-1/2 z-30">
        <button
          onClick={() => setPanelOpen((o) => !o)}
          title="Session controls"
          className="flex flex-col items-center justify-center gap-2 w-7 py-4 bg-black/60 hover:bg-black/80 text-gray-400 hover:text-white transition-colors rounded-l-md"
          style={{ writingMode: 'vertical-rl' }}
        >
          <span
            className={`w-2.5 h-2.5 rounded-full shrink-0 ${
              disconnected ? 'bg-red-500' : status === 'Connected' ? 'bg-green-500' : 'bg-yellow-500'
            }`}
            style={{ writingMode: 'horizontal-tb' }}
          />
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ writingMode: 'horizontal-tb' }} className={`transition-transform ${panelOpen ? 'rotate-180' : ''}`}>
            <polyline points="15 18 9 12 15 6" />
          </svg>
        </button>
      </div>

      {/* Flyout panel */}
      <div
        className={`absolute right-5 top-1/2 -translate-y-1/2 z-20 w-52 bg-surface/95 backdrop-blur-xs border border-border rounded-xl shadow-2xl flex flex-col gap-1 p-3 transition-all duration-200 ${
          panelOpen ? 'opacity-100 translate-x-0 pointer-events-auto' : 'opacity-0 translate-x-4 pointer-events-none'
        }`}
      >
        {/* Status */}
        <div className="flex items-center gap-2 px-1 py-1.5 border-b border-border mb-1">
          <span
            className={`w-2.5 h-2.5 rounded-full shrink-0 ${
              disconnected ? 'bg-red-500' : status === 'Connected' ? 'bg-green-500' : 'bg-yellow-500'
            }`}
          />
          <span className="text-sm text-text-primary font-medium truncate">
            {disconnected ? 'Disconnected' : status}
          </span>
        </div>

        {/* Connection name */}
        <div className="px-1 py-0.5">
          <p className="text-xs text-text-secondary truncate">{tab.name}</p>
          {monitorInfo && (
            <p className={`text-xs mt-0.5 ${monitorInfo.reported !== null && monitorInfo.reported < monitorInfo.requested ? 'text-amber-400' : 'text-text-secondary'}`}>
              {monitorInfo.reported === null || monitorInfo.reported >= monitorInfo.requested
                ? `${monitorInfo.requested} virtual monitors`
                : `Host allowed ${monitorInfo.reported} of ${monitorInfo.requested} monitors`}
            </p>
          )}
        </div>

        {/* Fullscreen */}
        <button
          onClick={() => { toggleFullscreen(); setPanelOpen(false); }}
          className="flex items-center gap-3 px-2 py-2 rounded-lg hover:bg-surface-hover text-text-primary text-sm transition-colors text-left w-full"
        >
          {isFullscreen ? (
            <>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M8 3v3a2 2 0 0 1-2 2H3m18 0h-3a2 2 0 0 1-2-2V3m0 18v-3a2 2 0 0 1 2-2h3M3 16h3a2 2 0 0 1 2 2v3" />
              </svg>
              Exit Fullscreen
            </>
          ) : (
            <>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3" />
              </svg>
              Fullscreen
            </>
          )}
        </button>

        {/* Unicode keyboard */}
        <button
          onClick={() => setUnicodeKeyboard(v => !v)}
          role="switch"
          aria-checked={unicodeKeyboard}
          title="Send typed characters directly instead of key positions, so the remote keyboard layout does not matter (e.g. special characters in passwords on the logon screen). Shortcuts still use key positions."
          className="flex items-center gap-3 px-2 py-2 rounded-lg hover:bg-surface-hover text-text-primary text-sm transition-colors text-left w-full"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <rect x="2" y="6" width="20" height="12" rx="2" />
            <path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10" />
          </svg>
          <span className="flex-1">Unicode keyboard</span>
          <span className={`w-8 h-4 rounded-full relative shrink-0 transition-colors ${unicodeKeyboard ? 'bg-accent' : 'bg-border'}`}>
            <span className={`absolute top-0.5 w-3 h-3 rounded-full bg-white transition-all ${unicodeKeyboard ? 'left-4' : 'left-0.5'}`} />
          </span>
        </button>

        {/* Sound */}
        <button
          onClick={() => setSoundOn(v => !v)}
          disabled={!connectionAudio}
          role="switch"
          aria-checked={connectionAudio && soundOn}
          title="Play the remote desktop's audio here. Off means the audio channel is not requested on the next connection, saving bandwidth."
          className="flex items-center gap-3 px-2 py-2 rounded-lg hover:bg-surface-hover text-text-primary text-sm transition-colors text-left w-full disabled:opacity-50 disabled:hover:bg-transparent"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
            {connectionAudio && soundOn ? (
              <path d="M15.54 8.46a5 5 0 0 1 0 7.07M19.07 4.93a10 10 0 0 1 0 14.14" />
            ) : (
              <path d="M23 9l-6 6M17 9l6 6" />
            )}
          </svg>
          <span className="flex-1">Sound</span>
          <span className={`w-8 h-4 rounded-full relative shrink-0 transition-colors ${connectionAudio && soundOn ? 'bg-accent' : 'bg-border'}`}>
            <span className={`absolute top-0.5 w-3 h-3 rounded-full bg-white transition-all ${connectionAudio && soundOn ? 'left-4' : 'left-0.5'}`} />
          </span>
        </button>
        {!connectionAudio && (
          <p className="text-xs text-text-secondary px-2 pb-1 leading-relaxed">
            Audio is turned off for this connection.
          </p>
        )}
        {connectionAudio && soundOn && !audioChannelOpen && status === 'Connected' && (
          <p className="text-xs text-text-secondary px-2 pb-1 leading-relaxed">
            Sound starts on the next reconnect.
          </p>
        )}

        {/* Touch mode — finger-primary devices only */}
        {isTouch && (
          <div className="flex flex-col gap-1.5 px-2 py-2">
            <span className="text-sm text-text-primary">Touch</span>
            <div className="flex rounded-md border border-border overflow-hidden">
              {(['touchscreen', 'touchpad'] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => changeTouchMode(mode)}
                  className={`flex-1 px-2 py-1.5 text-[11px] transition-colors ${
                    touchMode === mode ? 'bg-accent text-white' : 'text-text-secondary hover:bg-surface-hover'
                  }`}
                >
                  {mode === 'touchscreen' ? 'Touchscreen' : 'Touchpad'}
                </button>
              ))}
            </div>
            <p className="text-[11px] text-text-secondary leading-tight">
              {touchMode === 'touchpad'
                ? 'Move like a laptop trackpad. Tap to click. Hold then drag, or tap then drag, to move windows. Aim with one finger, then tap a second finger for right-click. Two-finger drag scrolls.'
                : 'Tap where you want to click. Drag to move windows or select. Long-press or two-finger tap for right-click. Two-finger drag scrolls.'}
            </p>
          </div>
        )}

        {/* Keyboard note */}
        {!isFullscreen && (
          <p className="text-xs text-text-secondary px-2 pb-1 leading-relaxed">
            Enter fullscreen to capture Ctrl+Tab, F-keys and other browser shortcuts.
          </p>
        )}

        {/* File Transfer */}
        {fileTransferProvider && (
          <button
            onClick={() => { setFileTransferOpen(o => !o); setDriveOpen(false); setPanelOpen(false); }}
            className="flex items-center gap-3 px-2 py-2 rounded-lg hover:bg-surface-hover text-text-primary text-sm transition-colors text-left w-full"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" y1="15" x2="12" y2="3" />
            </svg>
            File Transfer
          </button>
        )}

        {/* Browser drive */}
        {driveRoot && (
          <button
            onClick={() => { setDriveOpen(o => !o); setFileTransferOpen(false); setPanelOpen(false); }}
            className="flex items-center gap-3 px-2 py-2 rounded-lg hover:bg-surface-hover text-text-primary text-sm transition-colors text-left w-full"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <rect x="2" y="13" width="20" height="8" rx="2" />
              <path d="M5.5 13 8 4h8l2.5 9" />
              <circle cx="17" cy="17" r="0.5" fill="currentColor" />
            </svg>
            Browser drive
          </button>
        )}
      </div>

      {/* Browser drive panel */}
      <RdpDrivePanel
        root={driveRoot}
        visible={driveOpen}
        changeCount={driveChangeCount}
        accepted={driveAccepted}
        onClose={() => setDriveOpen(false)}
      />

      {/* File Transfer Panel */}
      <RdpFileTransfer
        ref={fileTransferRef}
        provider={fileTransferProvider}
        visible={fileTransferOpen}
        connectionId={tab.connectionId}
        onClose={() => setFileTransferOpen(false)}
      />
    </div>
  );
}
