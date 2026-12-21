declare module '@devolutions/iron-remote-desktop-rdp' {
  export function init(logLevel: string): Promise<void>;

  export const Backend: {
    DesktopSize: new (width: number, height: number) => DesktopSize;
    InputTransaction: new () => InputTransaction;
    SessionBuilder: new () => SessionBuilder;
    ClipboardData: new () => ClipboardData;
    DeviceEvent: typeof DeviceEvent;
  };

  export interface DesktopSize {
    width: number;
    height: number;
    free(): void;
  }

  export interface InputTransaction {
    addEvent(event: DeviceEvent): void;
    free(): void;
  }

  export interface SessionBuilder {
    destination(dest: string): SessionBuilder;
    proxyAddress(addr: string): SessionBuilder;
    /** Subprotocols offered on the proxy WebSocket; an empty array offers none. */
    webSocketProtocols(protocols: string[]): SessionBuilder;
    authToken(token: string): SessionBuilder;
    desktopSize(size: DesktopSize): SessionBuilder;
    renderCanvas(canvas: HTMLCanvasElement): SessionBuilder;
    setCursorStyleCallback(cb: (style: string) => void): SessionBuilder;
    setCursorStyleCallbackContext(ctx: unknown): SessionBuilder;
    extension(ext: Extension): SessionBuilder;
    connect(): Promise<Session>;
    free(): void;
  }

  export interface Session {
    run(): Promise<SessionTerminationInfo>;
    shutdown(): void;
    /** Set the remote session's Num/Caps/Scroll/Kana Lock state. */
    synchronizeLockKeys(scrollLock: boolean, numLock: boolean, capsLock: boolean, kanaLock: boolean): void;
    invokeExtension(ext: Extension): unknown;
    free(): void;
  }

  export interface SessionTerminationInfo {
    /** Why the session ended, as IronRDP words it; see lib/rdpTermination.ts. */
    reason(): string;
  }

  export interface ClipboardData {
    addText(text: string): void;
    addBinary(data: Uint8Array): void;
    free(): void;
  }

  export class DeviceEvent {
    static mouseButtonPressed(button: number): DeviceEvent;
    static mouseButtonReleased(button: number): DeviceEvent;
    static mouseMove(x: number, y: number): DeviceEvent;
    static wheelRotations(vertical: boolean, amount: number, unit: number): DeviceEvent;
    static keyPressed(scancode: number): DeviceEvent;
    static keyReleased(scancode: number): DeviceEvent;
    static unicodePressed(unicode: number): DeviceEvent;
    static unicodeReleased(unicode: number): DeviceEvent;
    free(): void;
  }

  export interface Extension {
    free(): void;
  }

  export function preConnectionBlob(pcb: string): Extension;
  export function displayControl(enable: boolean): Extension;
  export function enableCredssp(enable: boolean): Extension;

  /** What the server needs to authenticate the user. */
  export type CredentialsRequirement = 'username' | 'password' | 'username-and-password';

  export interface Credentials {
    username: string;
    password: string;
    domain?: string;
    kdcProxyUrl?: string;
  }

  /**
   * The only way to pass the account since 0.9: the builder's username/password/serverDomain are ignored.
   * Required while CredSSP is offered. Runs once before the connection opens; a rejection ends it.
   */
  export function credentialsCallback(
    callback: (requirement: CredentialsRequirement) => Credentials | Promise<Credentials>,
  ): Extension;

  /** The client name Windows shows for the session (first 15 UTF-16 code units). */
  export function clientName(name: string): Extension;

  /** For Session.invokeExtension: stop (false) or resume (true) the server's display updates. */
  export function displayUpdates(allow: boolean): Extension;

  export type AudioMessage =
    | { type: 'wave'; sampleRate: number; channels: number; data: Uint8Array }
    | { type: 'volume'; left: number; right: number }
    | { type: 'close' };

  /** Offer H.264 (AVC420), decoded by WebCodecs; only offered when the browser supports it. */
  export function gfxH264(enable: boolean): Extension;

  /** TS_PERF_* flags of the Extended Info Packet; without it IronRDP sends 0x86. */
  export function performanceFlags(flags: number): Extension;

  /** One monitor in desktop coordinates; right and bottom are inclusive. */
  export interface MonitorRect {
    left: number;
    top: number;
    right: number;
    bottom: number;
    primary: boolean;
  }

  /** Up to 16 monitors, exactly one primary at (0, 0); overrides the desktop size with their union. */
  export function monitorLayout(monitors: MonitorRect[]): Extension;

  /** The server's layout at startup and whenever it changes. */
  export function monitorLayoutCallback(callback: (monitors: MonitorRect[]) => void): Extension;

  /** Folders announced to the host as redirected drives, served by the page. */
  export function drives(list: { deviceId: number; name: string }[]): Extension;

  /** Every file-system request of the host for a redirected drive; each needs a driveReply. */
  export function driveRequestCallback(cb: (request: import('../lib/rdpDrive').DriveRequest) => void): Extension;

  /** For Session.invokeExtension: the answer to a drive request. */
  export function driveReply(reply: import('../lib/rdpDrive').DriveReply): Extension;

  /** Windows input locale identifier to ask for, such as 0x409 (US); 0 leaves the server's default. */
  export function keyboardLayout(layoutId: number): Extension;

  /** Windows display scale to ask for, in whole percent (100 to 500); pair it with a desktop size in device pixels. */
  export function desktopScaleFactor(percent: number): Extension;

  /** Remote audio; playback is the page's job. */
  export function audioPlayback(callback: (message: unknown) => void): Extension;
}

declare module '@devolutions/iron-remote-desktop' {
  // This module registers the <iron-remote-desktop> custom element
  // No explicit exports needed — the side effect of importing registers the element
}
