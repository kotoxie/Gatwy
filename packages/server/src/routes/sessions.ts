import express, { Router, type Request, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import { v4 as uuid } from 'uuid';
import { queryAll, queryOne, execute, getChanges } from '../db/helpers.js';
import { authRequired, requirePermission, userCan } from '../middleware/auth.js';
import { logAudit } from '../services/audit.js';
import { getSetting } from '../services/settings.js';
import { config } from '../config.js';
import { decryptRecording, encryptRecordingFileInPlace, openRdpRecordingFile, type RdpRecordingWriter } from '../services/encryption.js';
import { resolveClientIp } from '../services/ip.js';
import { recordingSessionGuard } from '../middleware/preBodyGuards.js';
import { sessionsReadLimiter, sessionsActionLimiter, recordingChunkLimiter, rdpFileTransferLimiter } from '../middleware/rateLimit.js';
import { connectionAccessWhere } from '../services/permissions.js';
import { listActiveSessions, getActiveSession, endActiveSession, hasActiveSession, isTargetInUseByOthers, targetKey } from '../ws/activeSessions.js';

const router = Router();
router.use(authRequired);

// Per-session cipher context for RDP recordings. Keyed by session ID.
// Allows each incoming chunk to be encrypted immediately as it arrives.
const rdpWriters = new Map<string, RdpRecordingWriter>();

interface SessionRow {
  id: string;
  user_id: string;
  connection_id: string;
  protocol: string;
  started_at: string;
  ended_at: string | null;
  recording_path: string | null;
  connection_name: string | null;
  username: string | null;
}

// GET /active — live proxied sessions across all users (sessions.view_active, admin-only by default).
// Registered before the '/:id/...' routes; those all need a second path segment, so no clash.
router.get('/active', requirePermission('sessions.view_active'), (_req: Request, res: Response) => {
  const live = listActiveSessions();
  const names = new Map<string, string>();
  const ids = [...new Set(live.map((s) => s.userId))];
  if (ids.length) {
    const rows = queryAll<{ id: string; username: string }>(
      `SELECT id, username FROM users WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    for (const r of rows) names.set(r.id, r.username);
  }
  const now = Date.now();
  res.json({
    sessions: live.map((s) => ({
      id: s.id,
      userId: s.userId,
      username: names.get(s.userId) ?? null,
      protocol: s.protocol,
      connectionName: s.connectionName,
      status: s.status,
      startedAt: new Date(s.startedAt).toISOString(),
      durationMs: now - s.startedAt,
    })),
  });
});

// GET /rdp-in-use?connectionId=... — is someone else already connected to this RDP host? Advisory only:
// it answers a yes or no for a connection the caller can open, and never says who or how many.
router.get('/rdp-in-use', sessionsReadLimiter, requirePermission('protocols.rdp'), (req: Request, res: Response) => {
  const connectionId = typeof req.query.connectionId === 'string' ? req.query.connectionId : '';
  if (!connectionId) { res.status(400).json({ error: 'connectionId required' }); return; }
  const access = connectionAccessWhere('connections', req.user!.userId, req.user!.role);
  const conn = queryOne<{ host: string; port: number }>(
    `SELECT host, port FROM connections WHERE id = ? AND protocol = 'rdp' AND ${access.where}`,
    [connectionId, ...access.params],
  );
  if (!conn) { res.status(404).json({ error: 'Connection not found' }); return; }
  res.json({ inUse: isTargetInUseByOthers('rdp', targetKey(conn.host, conn.port), req.user!.userId) });
});

// POST /active/:id/disconnect — end a live session (sessions.disconnect, admin-only by default).
// The audit event is written before the session is ended so it is recorded even if teardown fails.
router.post('/active/:id/disconnect', sessionsActionLimiter, requirePermission('sessions.disconnect'), (req: Request, res: Response) => {
  const id = String(req.params.id);
  const target = getActiveSession(id);
  if (!target) { res.status(404).json({ error: 'Session not found or already ended' }); return; }
  logAudit({
    userId: req.user!.userId,
    eventType: 'session.disconnect.forced',
    target: target.connectionName,
    details: { sessionId: id, connectionId: target.connectionId, protocol: target.protocol, targetUserId: target.userId },
    ipAddress: resolveClientIp(req),
  });
  endActiveSession(id);
  res.json({ ok: true });
});

// GET / — list sessions (view_any sees all, otherwise own only)
router.get('/', (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const canViewAny = userCan(req, 'sessions.view_any');
  const page = Math.max(1, parseInt(req.query.page as string || '1', 10));
  const limit = Math.min(2000, Math.max(1, parseInt(req.query.limit as string || '50', 10)));
  const offset = (page - 1) * limit;

  const whereClause = canViewAny ? '' : 'WHERE s.user_id = ?';
  const params: unknown[] = canViewAny ? [limit, offset] : [userId, limit, offset];

  const sessions = queryAll<SessionRow>(
    `SELECT s.id, s.user_id, s.connection_id, s.protocol, s.started_at, s.ended_at, s.recording_path,
            COALESCE(c.name, s.connection_name) AS connection_name, COALESCE(u.username, s.username) AS username
     FROM sessions s
     LEFT JOIN connections c ON c.id = s.connection_id
     LEFT JOIN users u ON u.id = s.user_id
     ${whereClause}
     ORDER BY s.started_at DESC
     LIMIT ? OFFSET ?`,
    params,
  );

  res.json({
    sessions: sessions.map((s) => {
      const exists = !!s.recording_path && fs.existsSync(s.recording_path);
      let fileSize: number | null = null;
      if (exists) {
        try { fileSize = fs.statSync(s.recording_path!).size; } catch { /* ignore */ }
      }
      return {
        id: s.id,
        userId: s.user_id,
        protocol: s.protocol,
        startedAt: s.started_at,
        endedAt: s.ended_at,
        hasRecording: exists,
        fileSize,
        connectionName: s.connection_name,
        username: s.username,
      };
    }),
    page,
    limit,
  });
});

const COMMAND_SEARCH_MAX_RESULTS = 200;
const COMMAND_SEARCH_MAX_QUERY = 200;

/** Escapes LIKE wildcards so the query is matched as literal text. */
function likeLiteral(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

// GET /commands/search — find tracked commands across sessions. Same scope as the
// recording list: sessions.view_any searches everyone, otherwise only the caller's own.
// Registered before the '/:id/...' routes; '/:id/commands' never matches 'commands/search'.
router.get('/commands/search', sessionsReadLimiter, (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const canViewAny = userCan(req, 'sessions.view_any');
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const q = str(req.query.q);
  if (!q) { res.status(400).json({ error: 'Search text is required' }); return; }
  if (q.length > COMMAND_SEARCH_MAX_QUERY) { res.status(400).json({ error: 'Search text is too long' }); return; }

  const where: string[] = ["sc.command LIKE ? ESCAPE '\\'"];
  const params: unknown[] = [likeLiteral(q)];
  if (!canViewAny) { where.push('s.user_id = ?'); params.push(userId); }

  const protocol = str(req.query.protocol);
  if (protocol) { where.push('s.protocol = ?'); params.push(protocol); }
  const username = str(req.query.username);
  if (username && canViewAny) { where.push('COALESCE(u.username, s.username) = ?'); params.push(username); }
  const date = /^\d{4}-\d{2}-\d{2}$/;
  const from = str(req.query.from);
  if (from) {
    if (!date.test(from)) { res.status(400).json({ error: 'Invalid from date' }); return; }
    where.push('sc.timestamp >= ?'); params.push(`${from} 00:00:00`);
  }
  const to = str(req.query.to);
  if (to) {
    if (!date.test(to)) { res.status(400).json({ error: 'Invalid to date' }); return; }
    where.push('sc.timestamp <= ?'); params.push(`${to} 23:59:59`);
  }

  // One extra row tells the client the list was cut off.
  params.push(COMMAND_SEARCH_MAX_RESULTS + 1);
  const rows = queryAll<{
    id: string; session_id: string; timestamp: string; elapsed: number; command: string; output_preview: string | null;
    protocol: string; recording_path: string | null; connection_name: string | null; username: string | null;
  }>(
    `SELECT sc.id, sc.session_id, sc.timestamp, sc.elapsed, sc.command, sc.output_preview,
            s.protocol, s.recording_path,
            COALESCE(c.name, s.connection_name) AS connection_name, COALESCE(u.username, s.username) AS username
     FROM ssh_commands sc
     JOIN sessions s ON s.id = sc.session_id
     LEFT JOIN connections c ON c.id = s.connection_id
     LEFT JOIN users u ON u.id = s.user_id
     WHERE ${where.join(' AND ')}
     ORDER BY sc.timestamp DESC, sc.elapsed DESC
     LIMIT ?`,
    params,
  );

  const truncated = rows.length > COMMAND_SEARCH_MAX_RESULTS;
  const recordingExists = new Map<string, boolean>();
  res.json({
    results: rows.slice(0, COMMAND_SEARCH_MAX_RESULTS).map((r) => {
      let hasRecording = recordingExists.get(r.session_id);
      if (hasRecording === undefined) {
        hasRecording = !!r.recording_path && fs.existsSync(r.recording_path);
        recordingExists.set(r.session_id, hasRecording);
      }
      return {
        id: r.id,
        sessionId: r.session_id,
        timestamp: r.timestamp,
        elapsed: r.elapsed,
        command: r.command,
        outputPreview: r.output_preview,
        protocol: r.protocol,
        connectionName: r.connection_name,
        username: r.username,
        hasRecording,
      };
    }),
    truncated,
  });
});

// DELETE / — purge all session history and recordings (sessions.delete permission)
router.delete('/', requirePermission('sessions.delete'), (req: Request, res: Response) => {
  const userId = req.user!.userId;

  // Collect all recording file paths before deleting rows
  const rows = queryAll<{ recording_path: string | null }>('SELECT recording_path FROM sessions', []);
  const totalSessions = rows.length;
  const totalFileSessions = queryAll<{ id: string }>('SELECT id FROM file_sessions', []).length;
  const totalQueryHistory = queryAll<{ id: string }>('SELECT id FROM db_query_history', []).length;

  // Close any in-flight RDP recording writers
  for (const [sid, writer] of rdpWriters) {
    try { writer.close(); } catch { /* ignore */ }
    rdpWriters.delete(sid);
  }

  // Delete recording files from disk
  let deletedRecordings = 0;
  for (const row of rows) {
    if (row.recording_path && fs.existsSync(row.recording_path)) {
      try { fs.unlinkSync(row.recording_path); deletedRecordings++; } catch { /* ignore */ }
    }
  }

  // Delete all session rows
  execute('DELETE FROM sessions', []);

  // Delete all file activity sessions and their events
  execute('DELETE FROM file_session_events', []);
  execute('DELETE FROM file_sessions', []);

  // DB query history no longer cascades off connections/users (it deliberately survives
  // their deletion), and DELETE /db/:connectionId/history 404s once the connection is
  // gone — so this is the only place rows for a deleted connection can ever be removed.
  execute('DELETE FROM db_query_history', []);

  logAudit({
    userId,
    eventType: 'admin.sessions.purge',
    target: 'all',
    details: { deletedSessions: totalSessions, deletedRecordings, deletedFileSessions: totalFileSessions, deletedQueryHistory: totalQueryHistory },
    ipAddress: req.ip,
  });

  res.json({ ok: true, deletedSessions: totalSessions, deletedRecordings, deletedFileSessions: totalFileSessions, deletedQueryHistory: totalQueryHistory });
});

// GET /:id/recording — stream recording file (.cast or .webm) with Range support
router.get('/:id/recording', (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const canViewAny = userCan(req, 'sessions.view_any');
  const { id } = req.params;

  const session = queryOne<{ recording_path: string | null; user_id: string }>(
    'SELECT recording_path, user_id FROM sessions WHERE id = ?',
    [id],
  );

  if (!session) { res.status(404).json({ error: 'Session not found' }); return; }
  if (!canViewAny && session.user_id !== userId) { res.status(403).json({ error: 'Forbidden' }); return; }
  if (!session.recording_path || !fs.existsSync(session.recording_path)) {
    res.status(404).json({ error: 'Recording not found' }); return;
  }

  const filePath = session.recording_path;
  const isWebm = filePath.endsWith('.webm');
  const mimeType = isWebm ? 'video/webm' : 'text/plain';

  // Read and decrypt (handles both encrypted and legacy plaintext files)
  const rawBuf = fs.readFileSync(filePath);
  const decrypted = decryptRecording(rawBuf);
  const fileSize = decrypted.length;

  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Content-Type', mimeType);

  if (isWebm) {
    const rangeHeader = req.headers['range'];
    res.setHeader('Accept-Ranges', 'bytes');
    if (rangeHeader) {
      const match = rangeHeader.match(/bytes=(\d+)-(\d*)/);
      if (!match) { res.status(416).send('Range Not Satisfiable'); return; }
      const start = parseInt(match[1], 10);
      const end = match[2] ? parseInt(match[2], 10) : fileSize - 1;
      if (start > end || end >= fileSize) { res.status(416).send('Range Not Satisfiable'); return; }
      const chunkSize = end - start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
      res.setHeader('Content-Length', chunkSize);
      res.end(decrypted.subarray(start, end + 1));
    } else {
      res.status(200);
      res.setHeader('Content-Length', fileSize);
      res.end(decrypted);
    }
    return;
  }

  res.setHeader('Content-Length', fileSize);
  res.end(decrypted);
});

// POST /rdp-session — create a session row for an RDP recording and return sessionId
router.post('/rdp-session', (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const { connectionId } = req.body as { connectionId?: string };
  if (!connectionId) { res.status(400).json({ error: 'connectionId required' }); return; }

  const role = req.user!.role;
  const access = connectionAccessWhere('connections', userId, role);
  const conn = queryOne<{ id: string; name: string; recording_enabled: number }>(
    `SELECT id, name, recording_enabled FROM connections WHERE id = ? AND ${access.where}`,
    [connectionId, ...access.params],
  );
  if (!conn) { res.status(404).json({ error: 'Connection not found' }); return; }

  const globalRecording = getSetting('session.recording_enabled') === 'true';
  const shouldRecord = globalRecording && conn.recording_enabled === 1;

  if (!shouldRecord) {
    res.json({ sessionId: null, shouldRecord: false });
    return;
  }

  const sessionId = uuid();
  execute(
    'INSERT INTO sessions (id, user_id, connection_id, protocol, username, connection_name) VALUES (?, ?, ?, ?, ?, ?)',
    [sessionId, userId, connectionId, 'rdp', req.user!.username, conn.name],
  );
  res.json({ sessionId, shouldRecord: true });
});

// POST /rdp-file-transfer — audit log an RDP file transfer event (client-side CLIPRDR).
// The server never sees the transfer itself, so this is a client report: it is accepted only from a
// user who may use RDP, has a live RDP session on that connection, and can still open the connection.
router.post('/rdp-file-transfer', rdpFileTransferLimiter, requirePermission('protocols.rdp'), (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const { connectionId, fileName, fileSize, direction } = req.body as {
    connectionId?: unknown; fileName?: unknown; fileSize?: unknown; direction?: unknown;
  };
  if (typeof connectionId !== 'string' || !connectionId || typeof fileName !== 'string' || !fileName
      || (direction !== 'upload' && direction !== 'download')) {
    res.status(400).json({ error: 'connectionId, fileName, and direction (upload|download) are required' });
    return;
  }
  const access = connectionAccessWhere('connections', userId, req.user!.role);
  const conn = queryOne<{ id: string }>(
    `SELECT id FROM connections WHERE id = ? AND protocol = 'rdp' AND ${access.where}`,
    [connectionId, ...access.params],
  );
  if (!conn) { res.status(404).json({ error: 'Connection not found' }); return; }
  if (!hasActiveSession('rdp', connectionId, userId)) {
    res.status(403).json({ error: 'No active RDP session on this connection' });
    return;
  }

  logAudit({
    userId,
    eventType: `session.rdp.file_${direction}`,
    target: connectionId,
    details: {
      fileName: fileName.slice(0, 255),
      fileSize: typeof fileSize === 'number' && Number.isFinite(fileSize) && fileSize >= 0 ? fileSize : 0,
      direction,
    },
    ipAddress: resolveClientIp(req),
  });
  res.json({ ok: true });
});

// POST /:id/recording/chunk — append a binary WebM chunk to the recording file
// SECURITY: express.raw() here (not at the app level) so the body is only read after
// router.use(authRequired) and recordingSessionGuard (ownership) have run.
router.post('/:id/recording/chunk', recordingChunkLimiter, recordingSessionGuard, express.raw({ limit: '100mb', type: '*/*' }), (req: Request, res: Response) => {
  if (!Buffer.isBuffer(req.body)) { res.status(400).json({ error: 'Invalid chunk body' }); return; }
  const userId = req.user!.userId;
  const id = req.params.id as string;
  // Validate UUID format to prevent path traversal in recording file path
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    res.status(400).json({ error: 'Invalid session id' }); return;
  }

  const session = queryOne<{ recording_path: string | null; user_id: string; protocol: string; ended_at: string | null }>(
    'SELECT recording_path, user_id, protocol, ended_at FROM sessions WHERE id = ?',
    [id],
  );
  if (!session) { res.status(404).json({ error: 'Session not found' }); return; }
  if (session.user_id !== userId) { res.status(403).json({ error: 'Forbidden' }); return; }
  // SSH and Telnet recordings are written by the server, never through this route.
  if (session.protocol !== 'rdp') { res.status(400).json({ error: 'Not an RDP session' }); return; }
  if (session.ended_at) { res.status(409).json({ error: 'Session already ended' }); return; }

  // Path is derived from the validated id, never from the stored value
  const filePath = path.join(config.recordingsDir, `${id}.webm`);
  if (!session.recording_path) {
    fs.mkdirSync(config.recordingsDir, { recursive: true });
    execute('UPDATE sessions SET recording_path = ? WHERE id = ?', [filePath, id]);
  }

  try {
    let writer = rdpWriters.get(id);
    if (!writer) {
      // First chunk — create the encrypted file with header and a new cipher context.
      // Fails if the file already exists (writer lost to a restart) rather than truncating it.
      writer = openRdpRecordingFile(filePath);
      rdpWriters.set(id, writer);
    }
    writer.writeChunk(req.body);
  } catch {
    // A failed append leaves the cipher out of step with the file, so later chunks must not reuse it
    rdpWriters.delete(id);
    res.status(500).json({ error: 'Failed to write chunk' }); return;
  }
  res.json({ ok: true });
});

// POST /:id/recording/finalize — mark RDP session as ended
router.post('/:id/recording/finalize', (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const id = req.params.id as string;

  const session = queryOne<{ user_id: string; protocol: string }>(
    'SELECT user_id, protocol FROM sessions WHERE id = ?',
    [id],
  );
  if (!session) { res.status(404).json({ error: 'Session not found' }); return; }
  if (session.user_id !== userId) { res.status(403).json({ error: 'Forbidden' }); return; }
  if (session.protocol !== 'rdp') { res.status(400).json({ error: 'Not an RDP session' }); return; }

  // The client may finalize more than once (recorder stop and tab close), keep the first end time
  execute("UPDATE sessions SET ended_at = COALESCE(ended_at, datetime('now')) WHERE id = ?", [id]);
  // Finalize the in-flight cipher (CTR final() is a no-op but closes cleanly)
  const writer = rdpWriters.get(id);
  if (writer) { writer.close(); rdpWriters.delete(id); }
  // If no writer (e.g. recording was already on disk from a previous run), encrypt in-place as fallback
  const finSession = queryOne<{ recording_path: string | null }>('SELECT recording_path FROM sessions WHERE id = ?', [id]);
  if (finSession?.recording_path && !writer) encryptRecordingFileInPlace(finSession.recording_path);
  res.json({ ok: true });
});

// POST /:id/recording/events — batch-insert RDP input events (mouse/keyboard activity)
router.post('/:id/recording/events', (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const id = req.params.id as string;
  const session = queryOne<{ user_id: string }>('SELECT user_id FROM sessions WHERE id = ?', [id]);
  if (!session) { res.status(404).json({ error: 'Session not found' }); return; }
  if (session.user_id !== userId) { res.status(403).json({ error: 'Forbidden' }); return; }

  const events = req.body as { elapsed: number; type: string }[];
  if (!Array.isArray(events) || events.length === 0) { res.json({ ok: true }); return; }

  try {
    const stmt = 'INSERT INTO rdp_events (session_id, elapsed, event_type) VALUES (?, ?, ?)';
    for (const evt of events) {
      if (typeof evt.elapsed === 'number' && ['click', 'key', 'move'].includes(evt.type)) {
        execute(stmt, [id, evt.elapsed, evt.type]);
      }
    }
    res.json({ ok: true });
  } catch (e) {
    console.error('[sessions] Failed to insert RDP events:', e);
    res.status(500).json({ error: 'Failed to store events' });
  }
});

// GET /:id/recording/events — retrieve RDP input events for activity bar
router.get('/:id/recording/events', (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const canViewAny = userCan(req, 'sessions.view_any');
  const id = req.params.id as string;
  const session = queryOne<{ user_id: string }>('SELECT user_id FROM sessions WHERE id = ?', [id]);
  if (!session) { res.status(404).json({ error: 'Session not found' }); return; }
  if (!canViewAny && session.user_id !== userId) { res.status(403).json({ error: 'Forbidden' }); return; }

  const events = queryAll<{ elapsed: number; event_type: string }>(
    'SELECT elapsed, event_type FROM rdp_events WHERE session_id = ? ORDER BY elapsed ASC',
    [id],
  );
  res.json({ events });
});

// GET /:id/commands — list SSH commands logged for a session
router.get('/:id/commands', (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const canViewAny = userCan(req, 'sessions.view_any');
  const id = req.params.id as string;

  const session = queryOne<{ user_id: string; protocol: string }>(
    'SELECT user_id, protocol FROM sessions WHERE id = ?',
    [id],
  );
  if (!session) { res.status(404).json({ error: 'Session not found' }); return; }
  if (!canViewAny && session.user_id !== userId) { res.status(403).json({ error: 'Forbidden' }); return; }

  const commands = queryAll<{ id: string; timestamp: string; elapsed: number; command: string; output_preview: string | null }>(
    'SELECT id, timestamp, elapsed, command, output_preview FROM ssh_commands WHERE session_id = ? ORDER BY elapsed ASC',
    [id],
  );
  res.json({ commands });
});

// GET /storage — return total bytes used by all recording files (admin only)
router.get('/storage', requirePermission('settings.manage'), (_req: Request, res: Response) => {
  let totalBytes = 0;
  if (fs.existsSync(config.recordingsDir)) {
    for (const f of fs.readdirSync(config.recordingsDir)) {
      try {
        const stat = fs.statSync(path.join(config.recordingsDir, f));
        if (stat.isFile()) totalBytes += stat.size;
      } catch { /* ignore */ }
    }
  }
  res.json({ bytes: totalBytes });
});

// ─── Automatic recording retention purge ──────────────────────────────────────

export function purgeOldRecordings(): void {
  const daysEnabled = getSetting('session.recording_retention_days_enabled') !== 'false';
  const sizeEnabled = getSetting('session.recording_retention_size_enabled') === 'true';

  if (!daysEnabled && !sizeEnabled) return;

  let totalDeleted = 0;

  // Day-based retention: delete recordings older than N days
  if (daysEnabled) {
    const days = parseInt(getSetting('session.recording_retention_days') ?? '90', 10);
    if (days > 0) {
      const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
      // Ended sessions only: a live one still has an open writer, and deleting its file under it
      // leaves an orphan (RDP recreates it without the header) or an unreadable recording.
      const expired = queryAll<{ id: string; recording_path: string | null }>(
        'SELECT id, recording_path FROM sessions WHERE recording_path IS NOT NULL AND ended_at IS NOT NULL AND started_at < ?',
        [cutoff],
      );
      for (const row of expired) {
        // Drop the reference only once the file is gone, so a failed unlink is retried next run
        try {
          if (row.recording_path && fs.existsSync(row.recording_path)) fs.unlinkSync(row.recording_path);
          execute('UPDATE sessions SET recording_path = NULL WHERE id = ?', [row.id]);
          totalDeleted++;
        } catch { /* ignore */ }
      }
    }
  }

  // Size-based retention: if total size exceeds max, delete oldest recordings first (FIFO)
  if (sizeEnabled) {
    const maxGb = parseFloat(getSetting('session.recording_retention_max_size_gb') ?? '10');
    const maxBytes = maxGb * 1024 ** 3;
    if (maxBytes > 0) {
      let currentBytes = 0;
      if (fs.existsSync(config.recordingsDir)) {
        for (const f of fs.readdirSync(config.recordingsDir)) {
          try { currentBytes += fs.statSync(path.join(config.recordingsDir, f)).size; } catch { /* ignore */ }
        }
      }

      if (currentBytes > maxBytes) {
        const rows = queryAll<{ id: string; recording_path: string | null }>(
          'SELECT id, recording_path FROM sessions WHERE recording_path IS NOT NULL AND ended_at IS NOT NULL ORDER BY started_at ASC',
          [],
        );
        let sizeDeleted = 0;
        for (const row of rows) {
          if (currentBytes - sizeDeleted <= maxBytes) break;
          if (row.recording_path && fs.existsSync(row.recording_path)) {
            try {
              const sz = fs.statSync(row.recording_path).size;
              fs.unlinkSync(row.recording_path);
              sizeDeleted += sz;
              execute('UPDATE sessions SET recording_path = NULL WHERE id = ?', [row.id]);
              totalDeleted++;
            } catch { /* ignore */ }
          }
        }
      }
    }
  }

  if (totalDeleted > 0) {
    logAudit({
      userId: 'system',
      eventType: 'recordings.retention_purged',
      details: {
        deleted: totalDeleted,
        daysEnabled,
        sizeEnabled,
        retentionDays: daysEnabled ? parseInt(getSetting('session.recording_retention_days') ?? '90', 10) : null,
        maxSizeGb: sizeEnabled ? parseFloat(getSetting('session.recording_retention_max_size_gb') ?? '10') : null,
      },
    });
  }
}

// Run purge on startup and then every 6 hours. Wrapped: this fires from a bare timer,
// not a request or the autosave loop, so nothing else catches a throw here — same
// defensive pattern as startAutoSave() in db/index.ts. In practice this also matters for
// any short-lived process that imports this router (e.g. a test) and closes the DB
// before this timer's first 5s delay elapses. unref()'d for the same reason `stopAutoSave`
// exists: a background timer must never be the thing keeping a short-lived process alive.
const initialPurgeTimer = setTimeout(() => {
  try { purgeOldRecordings(); } catch (err) { console.error('[sessions] Recording purge failed:', err); }
  const recurringPurgeTimer = setInterval(() => {
    try { purgeOldRecordings(); } catch (err) { console.error('[sessions] Recording purge failed:', err); }
  }, 6 * 60 * 60 * 1000);
  recurringPurgeTimer.unref();
}, 5000);
initialPurgeTimer.unref();

export default router;
