/**
 * Forwards every audit event to a SIEM as an RFC 5424 syslog message, over UDP (RFC 5426),
 * TCP (RFC 6587 octet counting) or TLS (RFC 5425).
 *
 * Delivery is best-effort and never blocks or fails the request that logged the event:
 * TCP/TLS keep one connection open, queue a bounded number of messages while it is down
 * and reconnect with backoff. Errors are only recorded in the status (and the console),
 * never written to the audit log, which would forward them again.
 */
import dgram from 'dgram';
import net from 'net';
import os from 'os';
import tls from 'tls';
import { getSetting, setSettings } from './settings.js';
import { queryOne } from '../db/helpers.js';

export type SiemTransport = 'udp' | 'tcp' | 'tls';

export interface SiemConfig {
  enabled: boolean;
  host: string;
  port: number;
  transport: SiemTransport;
  facility: number;
  hostname: string;
  tlsRejectUnauthorized: boolean;
  tlsCa: string;
}

export interface SiemStatus {
  sent: number;
  dropped: number;
  queued: number;
  connected: boolean;
  lastSentAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
}

export interface SiemEvent {
  userId?: string | null;
  eventType: string;
  target?: string;
  details?: Record<string, unknown>;
  ipAddress?: string;
}

export const SIEM_SETTING_KEYS = {
  enabled: 'siem.enabled',
  host: 'siem.host',
  port: 'siem.port',
  transport: 'siem.transport',
  facility: 'siem.facility',
  hostname: 'siem.hostname',
  tlsRejectUnauthorized: 'siem.tls_reject_unauthorized',
  tlsCa: 'siem.tls_ca',
} as const;

export const SIEM_DEFAULTS: Record<string, string> = {
  'siem.enabled': 'false',
  'siem.host': '',
  'siem.port': '514',
  'siem.transport': 'udp',
  'siem.facility': '16', // local0
  'siem.hostname': '',
  'siem.tls_reject_unauthorized': 'true',
  'siem.tls_ca': '',
};

/** Syslog facilities offered in the UI (RFC 5424 numeric codes). */
export const SIEM_FACILITIES: readonly number[] = [1, 4, 10, 13, 16, 17, 18, 19, 20, 21, 22, 23];

/** Private enterprise number reserved for documentation (RFC 5612), used for the structured data ID. */
const SD_ID = 'gatwy@32473';
const APP_NAME = 'gatwy';
/** Largest datagram we send; most collectors accept at least this much (RFC 5426 requires 2048). */
const UDP_MAX_BYTES = 8192;
/** Messages kept while a TCP/TLS connection is down; older ones are dropped first. */
const MAX_QUEUE = 1000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;
const CONNECT_TIMEOUT_MS = 10_000;

// ── Formatting ──────────────────────────────────────────────────────────────

const ERROR_EVENTS = new Set(['db.quarantined', 'backup.auto.run_failed']);

/** RFC 5424 severity: 3 error, 4 warning, 5 notice, 6 informational. */
export function severityFor(eventType: string): number {
  if (ERROR_EVENTS.has(eventType)) return 3;
  if (/(failed|blocked|denied|locked|mismatch|forced)/.test(eventType)) return 4;
  if (/^(user|role|settings|security|credential|admin)\./.test(eventType) || eventType === 'auth.password_changed') return 5;
  return 6;
}

/** Keeps printable US-ASCII without spaces, as HOSTNAME, APP-NAME and MSGID require. */
function headerField(value: string, maxLength: number): string {
  const clean = value.replace(/[^\x21-\x7e]/g, '').slice(0, maxLength);
  return clean || '-';
}

/** Escapes a structured-data parameter value (RFC 5424 §6.3.3). */
function sdValue(value: string): string {
  return value.replace(/[\\"\]]/g, (c) => `\\${c}`);
}

export interface FormatInput {
  event: SiemEvent;
  username: string | null;
  timestamp: Date;
  facility: number;
  hostname: string;
  pid?: number;
}

/** Builds one RFC 5424 message. The free-form part is the event as JSON, marked UTF-8 with a BOM. */
export function formatSyslogMessage({ event, username, timestamp, facility, hostname, pid = process.pid }: FormatInput): string {
  const pri = facility * 8 + severityFor(event.eventType);
  const params: [string, string | null | undefined][] = [
    ['event', event.eventType],
    ['user', username],
    ['userId', event.userId],
    ['target', event.target],
    ['ip', event.ipAddress],
  ];
  const sd = `[${SD_ID}${params
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([k, v]) => ` ${k}="${sdValue(String(v))}"`)
    .join('')}]`;
  const body = JSON.stringify({
    timestamp: timestamp.toISOString(),
    eventType: event.eventType,
    userId: event.userId ?? null,
    username,
    target: event.target ?? null,
    ipAddress: event.ipAddress ?? null,
    details: event.details ?? null,
  });
  return `<${pri}>1 ${timestamp.toISOString()} ${headerField(hostname, 255)} ${APP_NAME} ${headerField(String(pid), 128)} ${headerField(event.eventType, 32)} ${sd} ﻿${body}`;
}

/** RFC 6587 octet-counting frame, required for TLS by RFC 5425 and accepted by TCP collectors. */
export function frameOctetCounted(message: string): Buffer {
  const payload = Buffer.from(message, 'utf8');
  return Buffer.concat([Buffer.from(`${payload.length} `, 'ascii'), payload]);
}

/** Cuts a datagram to UDP_MAX_BYTES without splitting a UTF-8 character. */
export function truncateUtf8(message: string, maxBytes = UDP_MAX_BYTES): Buffer {
  const buf = Buffer.from(message, 'utf8');
  if (buf.length <= maxBytes) return buf;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end);
}

// ── Configuration ───────────────────────────────────────────────────────────

function readSetting(key: string): string {
  return getSetting(key) || SIEM_DEFAULTS[key] || '';
}

export function loadSiemConfig(): SiemConfig {
  const transport = readSetting(SIEM_SETTING_KEYS.transport);
  return {
    enabled: readSetting(SIEM_SETTING_KEYS.enabled) === 'true',
    host: readSetting(SIEM_SETTING_KEYS.host),
    port: parseInt(readSetting(SIEM_SETTING_KEYS.port), 10) || 514,
    transport: transport === 'tcp' || transport === 'tls' ? transport : 'udp',
    facility: parseInt(readSetting(SIEM_SETTING_KEYS.facility), 10) || 16,
    hostname: readSetting(SIEM_SETTING_KEYS.hostname),
    tlsRejectUnauthorized: readSetting(SIEM_SETTING_KEYS.tlsRejectUnauthorized) !== 'false',
    tlsCa: readSetting(SIEM_SETTING_KEYS.tlsCa),
  };
}

const PEM_BEGIN = '-----BEGIN CERTIFICATE-----';
const PEM_END = '-----END CERTIFICATE-----';

// A BEGIN marker followed, after at least one character, by an END marker. Index lookups
// rather than a regex, which backtracks quadratically on input repeating the BEGIN marker.
function looksLikePemCertificate(text: string): boolean {
  const begin = text.indexOf(PEM_BEGIN);
  return begin !== -1 && text.indexOf(PEM_END, begin + PEM_BEGIN.length + 1) !== -1;
}

/** Returns a problem with the submitted settings, or null when they can be saved. */
export function validateSiemConfig(cfg: SiemConfig): string | null {
  if (cfg.host && (cfg.host.length > 253 || !/^[A-Za-z0-9.:_[\]-]+$/.test(cfg.host))) return 'Host must be a hostname or IP address';
  if (cfg.enabled && !cfg.host) return 'Host is required to enable forwarding';
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) return 'Port must be between 1 and 65535';
  if (!['udp', 'tcp', 'tls'].includes(cfg.transport)) return 'Transport must be UDP, TCP or TLS';
  if (!SIEM_FACILITIES.includes(cfg.facility)) return 'Unsupported syslog facility';
  if (cfg.hostname.length > 255 || /[^\x21-\x7e]/.test(cfg.hostname)) return 'Hostname must be printable ASCII without spaces';
  if (cfg.tlsCa.length > 64 * 1024) return 'CA certificate is too large';
  if (cfg.tlsCa && !looksLikePemCertificate(cfg.tlsCa)) return 'CA certificate must be PEM encoded';
  return null;
}

export function saveSiemConfig(cfg: SiemConfig): void {
  setSettings({
    [SIEM_SETTING_KEYS.enabled]: String(cfg.enabled),
    [SIEM_SETTING_KEYS.host]: cfg.host,
    [SIEM_SETTING_KEYS.port]: String(cfg.port),
    [SIEM_SETTING_KEYS.transport]: cfg.transport,
    [SIEM_SETTING_KEYS.facility]: String(cfg.facility),
    [SIEM_SETTING_KEYS.hostname]: cfg.hostname,
    [SIEM_SETTING_KEYS.tlsRejectUnauthorized]: String(cfg.tlsRejectUnauthorized),
    [SIEM_SETTING_KEYS.tlsCa]: cfg.tlsCa,
  });
  reloadSiemConfig();
}

// ── Transport ───────────────────────────────────────────────────────────────

let config: SiemConfig | null = null;
let udpSocket: dgram.Socket | null = null;
let stream: net.Socket | null = null;
let streamReady = false;
let connecting = false;
let reconnectTimer: NodeJS.Timeout | null = null;
let reconnectDelay = RECONNECT_MIN_MS;
const queue: Buffer[] = [];
const status: SiemStatus = { sent: 0, dropped: 0, queued: 0, connected: false, lastSentAt: null, lastError: null, lastErrorAt: null };
let lastConsoleErrorAt = 0;

function recordError(message: string): void {
  status.lastError = message;
  status.lastErrorAt = new Date().toISOString();
  // Keep the console readable when a collector is down for a long time.
  if (Date.now() - lastConsoleErrorAt > 60_000) {
    lastConsoleErrorAt = Date.now();
    console.error(`[SIEM] ${message}`);
  }
}

function recordSent(): void {
  status.sent++;
  status.lastSentAt = new Date().toISOString();
}

function currentConfig(): SiemConfig {
  if (!config) config = loadSiemConfig();
  return config;
}

function tlsOptions(cfg: SiemConfig): tls.ConnectionOptions {
  return {
    host: cfg.host,
    port: cfg.port,
    servername: net.isIP(cfg.host) ? undefined : cfg.host,
    rejectUnauthorized: cfg.tlsRejectUnauthorized,
    ...(cfg.tlsCa ? { ca: cfg.tlsCa } : {}),
  };
}

/** Opens a TCP or TLS connection and resolves once it can be written to. */
function openStream(cfg: SiemConfig): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = cfg.transport === 'tls'
      ? tls.connect(tlsOptions(cfg))
      : net.connect({ host: cfg.host, port: cfg.port });
    const readyEvent = cfg.transport === 'tls' ? 'secureConnect' : 'connect';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Connection to ${cfg.host}:${cfg.port} timed out`));
    }, CONNECT_TIMEOUT_MS);
    socket.once(readyEvent, () => { clearTimeout(timer); resolve(socket); });
    socket.once('error', (err) => { clearTimeout(timer); socket.destroy(); reject(err); });
  });
}

function closeTransports(): void {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  if (stream) { stream.removeAllListeners(); stream.destroy(); stream = null; }
  streamReady = false;
  connecting = false;
  status.connected = false;
  if (udpSocket) { udpSocket.close(); udpSocket = null; }
}

function scheduleReconnect(): void {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectStream();
  }, reconnectDelay);
  reconnectTimer.unref();
  reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
}

function flushQueue(): void {
  while (stream && streamReady && queue.length > 0) {
    stream.write(queue.shift()!);
    recordSent();
  }
  status.queued = queue.length;
}

function connectStream(): void {
  const cfg = currentConfig();
  if (!cfg.enabled || cfg.transport === 'udp' || stream || connecting) return;
  connecting = true;
  openStream(cfg).then((socket) => {
    // Settings may have changed while connecting.
    if (config !== cfg) { socket.destroy(); return; }
    connecting = false;
    stream = socket;
    streamReady = true;
    status.connected = true;
    reconnectDelay = RECONNECT_MIN_MS;
    socket.unref();
    socket.on('data', () => { /* collectors do not reply; ignore anything they send */ });
    socket.on('error', (err) => recordError(`${cfg.transport.toUpperCase()} ${cfg.host}:${cfg.port}: ${err.message}`));
    socket.on('close', () => {
      if (stream !== socket) return;
      stream = null;
      streamReady = false;
      status.connected = false;
      scheduleReconnect();
    });
    flushQueue();
  }).catch((err: Error) => {
    if (config !== cfg) return;
    connecting = false;
    recordError(`${cfg.transport.toUpperCase()} ${cfg.host}:${cfg.port}: ${err.message}`);
    scheduleReconnect();
  });
}

function enqueue(frame: Buffer): void {
  queue.push(frame);
  while (queue.length > MAX_QUEUE) { queue.shift(); status.dropped++; }
  status.queued = queue.length;
}

function sendUdp(cfg: SiemConfig, message: string): void {
  if (!udpSocket) {
    udpSocket = dgram.createSocket(net.isIPv6(cfg.host) ? 'udp6' : 'udp4');
    udpSocket.on('error', (err) => recordError(`UDP ${cfg.host}:${cfg.port}: ${err.message}`));
    udpSocket.unref();
  }
  udpSocket.send(truncateUtf8(message), cfg.port, cfg.host, (err) => {
    if (err) { status.dropped++; recordError(`UDP ${cfg.host}:${cfg.port}: ${err.message}`); }
    else recordSent();
  });
}

function hostnameFor(cfg: SiemConfig): string {
  return cfg.hostname || os.hostname();
}

function lookupUsername(userId: string | null | undefined): string | null {
  if (!userId) return null;
  try {
    return queryOne<{ username: string }>('SELECT username FROM users WHERE id = ?', [userId])?.username ?? null;
  } catch {
    return null;
  }
}

/** Called for every audit event. Cheap and synchronous when forwarding is off. */
export function forwardAuditEvent(event: SiemEvent, timestamp = new Date()): void {
  let cfg: SiemConfig;
  try { cfg = currentConfig(); } catch { return; }
  if (!cfg.enabled || !cfg.host) return;
  try {
    const message = formatSyslogMessage({
      event, username: lookupUsername(event.userId), timestamp, facility: cfg.facility, hostname: hostnameFor(cfg),
    });
    if (cfg.transport === 'udp') { sendUdp(cfg, message); return; }
    enqueue(frameOctetCounted(message));
    if (streamReady) flushQueue();
    else connectStream();
  } catch (err) {
    recordError(err instanceof Error ? err.message : String(err));
  }
}

/** Drops the cached settings and connections so the next event uses the saved settings. */
export function reloadSiemConfig(): void {
  closeTransports();
  config = null;
  reconnectDelay = RECONNECT_MIN_MS;
  queue.length = 0;
  status.queued = 0;
}

export function getSiemStatus(): SiemStatus {
  return { ...status };
}

/**
 * Sends one test message with the given settings, outside the normal queue.
 * UDP has no acknowledgement, so success there only means the datagram left this host.
 */
export async function sendSiemTest(cfg: SiemConfig, actor: { userId: string; username: string | null }): Promise<void> {
  const message = formatSyslogMessage({
    event: { userId: actor.userId, eventType: 'siem.test', details: { message: 'Gatwy SIEM forwarding test' } },
    username: actor.username,
    timestamp: new Date(),
    facility: cfg.facility,
    hostname: hostnameFor(cfg),
  });
  if (cfg.transport === 'udp') {
    await new Promise<void>((resolve, reject) => {
      const socket = dgram.createSocket(net.isIPv6(cfg.host) ? 'udp6' : 'udp4');
      socket.once('error', (err) => { socket.close(); reject(err); });
      socket.send(truncateUtf8(message), cfg.port, cfg.host, (err) => {
        socket.close();
        if (err) reject(err); else resolve();
      });
    });
    return;
  }
  const socket = await openStream(cfg);
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.end(frameOctetCounted(message), () => resolve());
  });
}
