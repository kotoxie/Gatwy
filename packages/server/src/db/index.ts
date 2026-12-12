import initSqlJs, { type Database } from 'sql.js';
import fs from 'fs';
import path from 'path';
import { config } from '../config.js';

let db: Database;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let SqlModule: any;

// Carries quarantine info from openOrRecoverDatabase to initDb so the audit log
// can be written after the fresh DB is fully initialised.
let lastQuarantineInfo: { path: string; reason: string } | undefined;

export function getDb(): Database {
  if (!db) {
    throw new Error('Database not initialized. Call initDb() first.');
  }
  return db;
}

/**
 * Serializes the live connection to bytes — use this everywhere instead of calling
 * `.export()` directly on `getDb()`. sql.js resets connection-level PRAGMAs as a side
 * effect of `export()` (confirmed for both of these: `journal_mode` reverts to its
 * default 'delete', and — the one that actually matters for data integrity —
 * `foreign_keys` reverts to OFF, silently disabling every `ON DELETE CASCADE`/`SET NULL`
 * in the schema from that call until the next `applyDbPragmas`). Every direct
 * `getDb().export()` call site had this same bug (backup size estimate, backup download,
 * auto-backup) — routing all of them through here, not just the autosave path in
 * `saveDb()`, is what actually closes the gap.
 *
 * Takes an optional connection so scratch databases (e.g. the re-encrypted copy in
 * routes/backup.ts) go through the same path instead of a raw `.export()`.
 */
export function exportDbBytes(database: Database = db): Uint8Array {
  const data = database.export();
  applyDbPragmas(database);
  return data;
}

/**
 * Crash-safe persist: write the full sql.js export to a temp file in the same
 * directory, fsync, then rename over the destination (atomic on the same FS).
 * Never truncates the primary DB mid-write if the process is killed.
 */
function saveDb(): void {
  const data = exportDbBytes();
  const buffer = Buffer.from(data);
  const dbPath = config.dbPath;
  const tmpPath = `${dbPath}.${process.pid}.tmp`;

  try {
    const fd = fs.openSync(tmpPath, 'w');
    try {
      fs.writeFileSync(fd, buffer);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, dbPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch { /* ignore cleanup errors */ }
    throw err;
  }
}

function quarantineCorruptDb(reason: string): void {
  const ts = Date.now();
  const quarantinePath = `${config.dbPath}.corrupt-${ts}`;
  console.warn(
    `[DB] Database disk image is malformed or failed integrity check (${reason}). ` +
    `Quarantining to ${quarantinePath} and starting with a fresh database.`,
  );

  try {
    if (fs.existsSync(config.dbPath)) {
      fs.renameSync(config.dbPath, quarantinePath);
    }
  } catch (e) {
    console.warn(`[DB] Failed to quarantine corrupt DB: ${(e as Error).message}`);
  }

  // Leftover WAL/SHM from older native-SQLite or mistaken WAL use: move aside too.
  for (const suffix of ['-wal', '-shm'] as const) {
    const side = `${config.dbPath}${suffix}`;
    if (!fs.existsSync(side)) continue;
    try {
      fs.renameSync(side, `${side}.corrupt-${ts}`);
    } catch { /* ignore */ }
  }

  lastQuarantineInfo = { path: quarantinePath, reason };
}

/** Returns null if OK, otherwise a short reason string. */
function integrityFailureReason(database: Database): string | null {
  try {
    const check = database.exec('PRAGMA integrity_check');
    const ok =
      check.length > 0
      && check[0].values.length > 0
      && check[0].values[0][0] === 'ok';
    return ok ? null : 'PRAGMA integrity_check failed';
  } catch (e) {
    // sql.js often constructs a Database from bad bytes without throwing;
    // the first PRAGMA/query then surfaces "malformed" / "not a database".
    return (e as Error).message || 'PRAGMA integrity_check threw';
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function openOrRecoverDatabase(SQL: any): Database {
  if (!fs.existsSync(config.dbPath)) {
    return new SQL.Database();
  }

  let database: Database | undefined;
  try {
    const fileBuffer = fs.readFileSync(config.dbPath);
    database = new SQL.Database(fileBuffer) as Database;
    const failure = integrityFailureReason(database);
    if (failure) {
      try { database.close(); } catch { /* ignore */ }
      database = undefined;
      quarantineCorruptDb(failure);
      return new SQL.Database();
    }
    return database;
  } catch (e) {
    try { database?.close(); } catch { /* ignore */ }
    quarantineCorruptDb((e as Error).message || 'open failed');
    return new SQL.Database();
  }
}

function applyDbPragmas(database: Database): void {
  // sql.js persistence is a full-DB export to a single file, not OS-level SQLite
  // page I/O. WAL journal mode is meaningless (and unsafe) with that model: it
  // can leave -wal/-shm sidecar expectations that export/writeFile never honor.
  // Use exec: journal_mode is a returning PRAGMA. sql.js export() later reports
  // DELETE, which is also safe (no -wal/-shm); never set WAL.
  database.exec('PRAGMA journal_mode = MEMORY');
  database.run('PRAGMA foreign_keys = ON');
}

// Auto-save on a timer to avoid data loss
let saveTimer: ReturnType<typeof setInterval>;

function startAutoSave(): void {
  saveTimer = setInterval(() => {
    try { saveDb(); } catch { /* ignore */ }
  }, 5000);
}

/** Test-only hook: stop the autosave interval so a short-lived process (e.g. `node --test`)
 *  can exit. The long-running server never calls this — it relies on process exit handlers. */
export function stopAutoSave(): void {
  if (saveTimer) clearInterval(saveTimer);
}

export async function initDb(): Promise<Database> {
  fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

  const SQL = await initSqlJs();
  SqlModule = SQL;

  db = openOrRecoverDatabase(SQL);
  applyDbPragmas(db);

  runMigrations();

  // Close any sessions that were left open from a previous crash or restart.
  // These will never get their ended_at set by the normal WS close path.
  db.run("UPDATE sessions SET ended_at = datetime('now') WHERE ended_at IS NULL");

  saveDb();
  startAutoSave();

  // Save on process exit (same atomic path as the interval)
  process.on('beforeExit', () => { try { saveDb(); } catch { /* ignore */ } });
  process.on('exit', () => { try { saveDb(); } catch { /* ignore */ } });

  // Emit a critical audit event if the DB was quarantined on this startup.
  // Dynamic import avoids the circular dependency: db/index → audit → db/helpers → db/index.
  if (lastQuarantineInfo) {
    const info = lastQuarantineInfo;
    lastQuarantineInfo = undefined;
    import('../services/audit.js').then(({ logAudit }) => {
      logAudit({
        eventType: 'db.quarantined',
        target: info.path,
        details: { reason: info.reason },
      });
    }).catch(() => { /* ignore */ });
  }

  return db;
}

export function persistDb(): void {
  saveDb();
}

/**
 * Stop the periodic save timer and close the database. Without this a process
 * that opened the DB (e.g. a test run) never exits.
 */
export function closeDb(): void {
  if (saveTimer) clearInterval(saveTimer);
  try { db?.close(); } catch { /* already closed */ }
  db = undefined as unknown as Database;
}

export function restoreDbFromBytes(bytes: Buffer): void {
  const next = new SqlModule.Database(bytes) as Database;
  applyDbPragmas(next);
  const failure = integrityFailureReason(next);
  if (failure) {
    try { next.close(); } catch { /* ignore */ }
    throw new Error(`Backup integrity check failed: ${failure}`);
  }
  const prev = db;
  db = next;
  try {
    // A backup from an older version has an older schema — bring it up to date
    // now rather than leaving routes to hit missing tables until the next restart.
    runMigrations();
    saveDb();
  } catch (err) {
    // Keep the previous in-memory DB if migrating or the atomic persist failed.
    db = prev;
    try { next.close(); } catch { /* ignore */ }
    throw err;
  }
  try { prev?.close(); } catch { /* ignore */ }
}

function runMigrations() {
  db.run(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY
    );
  `);

  // Gate on the SET of applied versions, not on MAX(version): with MAX, a migration whose
  // number is lower than one already applied is skipped forever on every upgraded install
  // — exactly how group_shares went missing when it was first numbered v20 behind an
  // already-applied v21 (see the first test in migrations.test.ts). That happens whenever
  // two branches each add a migration and merge in the opposite order of their numbers.
  // Per-version gating lets the lower-numbered one still run later; the array order below
  // still decides sequence.
  const appliedRows = db.exec('SELECT version FROM schema_version');
  const applied = new Set<number>(
    appliedRows.length > 0 ? appliedRows[0].values.map((row) => row[0] as number) : [],
  );

  const migrations: { version: number; sql?: string; run?: (database: Database) => void }[] = [
    {
      // Single consolidated schema — represents the full current state.
      // New schema changes must be added as version 2, 3, … going forward.
      version: 1,
      sql: `
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          username TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          display_name TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'user',
          theme TEXT,
          email TEXT,
          avatar_text TEXT,
          failed_login_count INTEGER NOT NULL DEFAULT 0,
          locked_until TEXT,
          last_login_at TEXT,
          ssh_prefs_json TEXT,
          mfa_secret TEXT,
          mfa_enabled INTEGER NOT NULL DEFAULT 0,
          auth_provider TEXT NOT NULL DEFAULT 'local',
          provider_id TEXT,
          dismissed_warnings_json TEXT,
          general_prefs_json TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS connection_groups (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          parent_id TEXT REFERENCES connection_groups(id) ON DELETE CASCADE,
          sort_order INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS connections (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          group_id TEXT REFERENCES connection_groups(id) ON DELETE SET NULL,
          name TEXT NOT NULL,
          protocol TEXT NOT NULL CHECK(protocol IN ('ssh', 'rdp', 'smb', 'vnc', 'sftp', 'ftp')),
          host TEXT NOT NULL,
          port INTEGER NOT NULL,
          username TEXT,
          encrypted_password TEXT,
          private_key TEXT,
          extra_config_json TEXT,
          sort_order INTEGER NOT NULL DEFAULT 0,
          recording_enabled INTEGER NOT NULL DEFAULT 1,
          shared INTEGER NOT NULL DEFAULT 0,
          tunnels_json TEXT,
          host_fingerprint TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
          protocol TEXT NOT NULL,
          started_at TEXT NOT NULL DEFAULT (datetime('now')),
          ended_at TEXT,
          recording_path TEXT
        );

        CREATE TABLE IF NOT EXISTS audit_log (
          id TEXT PRIMARY KEY,
          user_id TEXT,
          event_type TEXT NOT NULL,
          target TEXT,
          details_json TEXT,
          ip_address TEXT,
          timestamp TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS ip_rules (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL CHECK(type IN ('allow', 'deny')),
          cidr TEXT NOT NULL,
          description TEXT,
          created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS login_sessions (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          token_hash TEXT NOT NULL UNIQUE,
          browser TEXT,
          os TEXT,
          ip_address TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          last_used_at TEXT NOT NULL DEFAULT (datetime('now')),
          revoked INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS trusted_devices (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          token_hash TEXT NOT NULL UNIQUE,
          browser TEXT,
          os TEXT,
          ip_address TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          expires_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_connections_user ON connections(user_id);
        CREATE INDEX IF NOT EXISTS idx_connection_groups_user ON connection_groups(user_id);
        CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
        CREATE INDEX IF NOT EXISTS idx_audit_log_timestamp ON audit_log(timestamp);
        CREATE INDEX IF NOT EXISTS idx_audit_log_user ON audit_log(user_id);
        CREATE INDEX IF NOT EXISTS idx_login_sessions_user ON login_sessions(user_id);
        CREATE INDEX IF NOT EXISTS idx_login_sessions_token_hash ON login_sessions(token_hash);
        CREATE INDEX IF NOT EXISTS idx_trusted_devices_user ON trusted_devices(user_id);
        CREATE INDEX IF NOT EXISTS idx_trusted_devices_hash ON trusted_devices(token_hash);

        INSERT OR IGNORE INTO settings (key, value) VALUES
          ('app.name', 'Gatwy'),
          ('app.logo', ''),
          ('app.timezone', 'UTC'),
          ('security.session_timeout_minutes', '0'),
          ('security.idle_timeout_minutes', '0'),
          ('security.max_session_minutes', '0'),
          ('security.max_failed_logins', '5'),
          ('security.lockout_minutes', '30'),
          ('security.proxy_detection_enabled', 'true'),
          ('security.ip_rules_enabled', 'false'),
          ('security.ip_rules_mode', 'allowlist'),
          ('audit.retention_days', '90'),
          ('session.recording_enabled', 'false'),
          ('session.recording_retention_days', '90'),
          ('session.recording_retention_days_enabled', 'true'),
          ('session.recording_retention_size_enabled', 'false'),
          ('session.recording_retention_max_size_gb', '10'),
          ('session.recording_path', 'recordings'),
          ('ssh.font_size', '14'),
          ('ssh.font_family', '"Fira Code", monospace'),
          ('ssh.scrollback', '5000'),
          ('ssh.cursor_style', 'block'),
          ('ssh.cursor_blink', 'true'),
          ('ssh.theme', 'vscode-dark'),
          ('rdp.default_port', '3389'),
          ('rdp.default_width', '1920'),
          ('rdp.default_height', '1080'),
          ('health_monitor.enabled', 'true'),
          ('auth.local_enabled', 'true'),
          ('auth.ldap_enabled', 'false'),
          ('auth.ldap_url', ''),
          ('auth.ldap_bind_dn', ''),
          ('auth.ldap_bind_password', ''),
          ('auth.ldap_search_base', ''),
          ('auth.ldap_user_filter', '(uid={username})'),
          ('auth.ldap_username_attr', 'uid'),
          ('auth.ldap_email_attr', 'mail'),
          ('auth.ldap_display_name_attr', 'cn'),
          ('auth.ldap_admin_group_dn', ''),
          ('auth.ldap_tls_reject_unauthorized', 'true'),
          ('auth.oidc_enabled', 'false'),
          ('auth.oidc_provider_url', ''),
          ('auth.oidc_client_id', ''),
          ('auth.oidc_client_secret', ''),
          ('auth.oidc_redirect_uri', ''),
          ('auth.oidc_scope', 'openid email profile'),
          ('auth.oidc_display_name_claim', 'name'),
          ('auth.oidc_username_claim', 'preferred_username'),
          ('auth.oidc_admin_group_claim', ''),
          ('auth.oidc_admin_group_value', ''),
          ('auth.oidc_button_label', 'Sign in with SSO');
      `,
    },
    {
      version: 2,
      // Column is already in the v1 schema for fresh installs; this only runs for
      // existing containers that have a v1 DB without the column.
      run: (database) => {
        try { database.run('ALTER TABLE users ADD COLUMN dismissed_warnings_json TEXT'); } catch { /* already exists */ }
      },
    },
    {
      version: 3,
      sql: `
        CREATE TABLE IF NOT EXISTS file_sessions (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
          protocol TEXT NOT NULL,
          started_at TEXT NOT NULL DEFAULT (datetime('now')),
          ended_at TEXT
        );

        CREATE TABLE IF NOT EXISTS file_session_events (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES file_sessions(id) ON DELETE CASCADE,
          timestamp TEXT NOT NULL DEFAULT (datetime('now')),
          action TEXT NOT NULL,
          path TEXT NOT NULL,
          detail_json TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_file_sessions_user ON file_sessions(user_id);
        CREATE INDEX IF NOT EXISTS idx_file_session_events_session ON file_session_events(session_id);
      `,
    },
    {
      version: 4,
      sql: `
        CREATE TABLE IF NOT EXISTS ssh_commands (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          timestamp TEXT NOT NULL DEFAULT (datetime('now')),
          elapsed REAL NOT NULL DEFAULT 0,
          command TEXT NOT NULL,
          output_preview TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_ssh_commands_session ON ssh_commands(session_id);
      `,
    },
    {
      version: 5,
      run: (database: Database) => {
        // Add 'telnet' to protocol CHECK and add 'tags' column to connections
        // SQLite requires table recreation to change CHECK constraints
        database.run(`CREATE TABLE connections_new (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          group_id TEXT REFERENCES connection_groups(id) ON DELETE SET NULL,
          name TEXT NOT NULL,
          protocol TEXT NOT NULL CHECK(protocol IN ('ssh', 'rdp', 'smb', 'vnc', 'sftp', 'ftp', 'telnet')),
          host TEXT NOT NULL,
          port INTEGER NOT NULL,
          username TEXT,
          encrypted_password TEXT,
          private_key TEXT,
          extra_config_json TEXT,
          sort_order INTEGER NOT NULL DEFAULT 0,
          recording_enabled INTEGER NOT NULL DEFAULT 1,
          shared INTEGER NOT NULL DEFAULT 0,
          tunnels_json TEXT,
          host_fingerprint TEXT,
          tags TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        )`);
        database.run(`INSERT INTO connections_new (id, user_id, group_id, name, protocol, host, port, username, encrypted_password, private_key, extra_config_json, sort_order, recording_enabled, shared, tunnels_json, host_fingerprint, created_at, updated_at)
          SELECT id, user_id, group_id, name, protocol, host, port, username, encrypted_password, private_key, extra_config_json, sort_order, recording_enabled, shared, tunnels_json, host_fingerprint, created_at, updated_at FROM connections`);
        database.run('DROP TABLE connections');
        database.run('ALTER TABLE connections_new RENAME TO connections');
        database.run('CREATE INDEX IF NOT EXISTS idx_connections_user ON connections(user_id)');
      },
    },
    {
      version: 6,
      run: (database: Database) => {
        // --- Roles table ---
        database.run(`CREATE TABLE IF NOT EXISTS roles (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE,
          description TEXT,
          is_builtin INTEGER NOT NULL DEFAULT 0,
          permissions_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        )`);

        // --- Connection shares table ---
        database.run(`CREATE TABLE IF NOT EXISTS connection_shares (
          id TEXT PRIMARY KEY,
          connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
          share_type TEXT NOT NULL CHECK(share_type IN ('role', 'user')),
          target_id TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        )`);
        database.run('CREATE INDEX IF NOT EXISTS idx_connection_shares_conn ON connection_shares(connection_id)');
        database.run('CREATE INDEX IF NOT EXISTS idx_connection_shares_target ON connection_shares(share_type, target_id)');

        // --- Seed built-in roles ---
        const adminPerms = JSON.stringify([
          'connections.create', 'connections.edit_own', 'connections.delete_own',
          'connections.edit_any', 'connections.delete_any', 'connections.share', 'connections.import_export',
          'sessions.view_own', 'sessions.view_any', 'sessions.delete',
          'audit.view_own', 'audit.view_any',
          'users.manage', 'settings.manage', 'settings.auth_providers', 'settings.security', 'settings.backup', 'settings.notifications',
          'roles.manage',
          'protocols.ssh', 'protocols.rdp', 'protocols.vnc', 'protocols.smb', 'protocols.ftp', 'protocols.telnet',
        ]);
        const userPerms = JSON.stringify([
          'connections.create', 'connections.edit_own', 'connections.delete_own', 'connections.share',
          'sessions.view_own',
          'audit.view_own',
          'protocols.ssh', 'protocols.rdp', 'protocols.vnc', 'protocols.smb', 'protocols.ftp', 'protocols.telnet',
        ]);
        database.run(
          `INSERT OR IGNORE INTO roles (id, name, description, is_builtin, permissions_json) VALUES (?, ?, ?, 1, ?)`,
          ['admin', 'Admin', 'Full system access — all permissions enabled', adminPerms],
        );
        database.run(
          `INSERT OR IGNORE INTO roles (id, name, description, is_builtin, permissions_json) VALUES (?, ?, ?, 1, ?)`,
          ['user', 'User', 'Standard user — manage own connections and sessions', userPerms],
        );

        // Migrate existing users.role text to match role IDs
        // The existing values are already 'admin' or 'user' which match our role IDs
      },
    },
    {
      version: 7,
      sql: `
        CREATE TABLE IF NOT EXISTS rdp_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
          elapsed REAL NOT NULL,
          event_type TEXT NOT NULL CHECK(event_type IN ('click', 'key', 'move'))
        );
        CREATE INDEX IF NOT EXISTS idx_rdp_events_session ON rdp_events(session_id);
      `,
    },
    {
      version: 8,
      sql: `
        CREATE TABLE IF NOT EXISTS notification_channels (
          id TEXT PRIMARY KEY,
          enabled INTEGER NOT NULL DEFAULT 0,
          config_json TEXT NOT NULL DEFAULT '{}',
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        INSERT OR IGNORE INTO notification_channels (id, enabled, config_json) VALUES
          ('smtp',     0, '{}'),
          ('telegram', 0, '{}'),
          ('slack',    0, '{}'),
          ('webhook',  0, '{}');

        CREATE TABLE IF NOT EXISTS notification_rules (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1,
          event TEXT NOT NULL,
          condition_logic TEXT NOT NULL DEFAULT 'AND',
          conditions_json TEXT NOT NULL DEFAULT '[]',
          cadence_json TEXT NOT NULL DEFAULT '{"type":"always"}',
          actions_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          last_triggered_at TEXT
        );

        CREATE TABLE IF NOT EXISTS notification_log (
          id TEXT PRIMARY KEY,
          rule_id TEXT,
          rule_name TEXT NOT NULL,
          channel TEXT NOT NULL,
          status TEXT NOT NULL CHECK(status IN ('sent','failed')),
          error TEXT,
          payload_json TEXT,
          sent_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE INDEX IF NOT EXISTS idx_notification_log_sent_at ON notification_log(sent_at);
        CREATE INDEX IF NOT EXISTS idx_notification_log_rule_id ON notification_log(rule_id);
      `,
    },
    {
      version: 9,
      run: (database: Database) => {
        // Add settings.notifications to the existing admin role's permissions_json.
        // Migration v6 used INSERT OR IGNORE so existing rows were never updated.
        const row = database.exec(
          `SELECT permissions_json FROM roles WHERE id = 'admin'`,
        );
        if (!row.length || !row[0].values.length) return;
        const raw = row[0].values[0][0] as string;
        let perms: string[] = [];
        try { perms = JSON.parse(raw) as string[]; } catch { return; }
        if (!perms.includes('settings.notifications')) {
          perms.push('settings.notifications');
          database.run(
            `UPDATE roles SET permissions_json = ? WHERE id = 'admin'`,
            [JSON.stringify(perms)],
          );
        }
      },
    },
    {
      version: 10,
      run: (database: Database) => {
        // Migrate existing single-string event values to JSON arrays
        const rows = database.exec(`SELECT id, event FROM notification_rules`);
        if (!rows.length || !rows[0].values.length) return;
        for (const [id, event] of rows[0].values as [string, string][]) {
          const raw = (event ?? '*').trimStart();
          if (!raw.startsWith('[')) {
            database.run(
              `UPDATE notification_rules SET event = ? WHERE id = ?`,
              [JSON.stringify([raw]), id],
            );
          }
        }
      },
    },
    {
      version: 11,
      run: (database: Database) => {
        // Add per-connection TLS cert validation toggle (C5 security fix)
        try { database.run('ALTER TABLE connections ADD COLUMN skip_cert_validation INTEGER NOT NULL DEFAULT 1'); } catch { /* already exists */ }
      },
    },
    {
      version: 12,
      run: (database: Database) => {
        // Add connections.import_export to the existing user role's permissions_json.
        // The user role was seeded in migration v6 without this permission.
        const row = database.exec(`SELECT permissions_json FROM roles WHERE id = 'user'`);
        if (!row.length || !row[0].values.length) return;
        const raw = row[0].values[0][0] as string;
        let perms: string[] = [];
        try { perms = JSON.parse(raw) as string[]; } catch { return; }
        if (!perms.includes('connections.import_export')) {
          perms.push('connections.import_export');
          database.run(`UPDATE roles SET permissions_json = ? WHERE id = 'user'`, [JSON.stringify(perms)]);
        }
      },
    },
    {
      version: 13,
      run: (database: Database) => {
        // Add 'postgres' and 'mysql' to the connections protocol CHECK constraint.
        // SQLite requires table recreation to change CHECK constraints.
        database.run(`CREATE TABLE connections_v13 (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          group_id TEXT REFERENCES connection_groups(id) ON DELETE SET NULL,
          name TEXT NOT NULL,
          protocol TEXT NOT NULL CHECK(protocol IN ('ssh','rdp','smb','vnc','sftp','ftp','telnet','postgres','mysql')),
          host TEXT NOT NULL,
          port INTEGER NOT NULL,
          username TEXT,
          encrypted_password TEXT,
          private_key TEXT,
          extra_config_json TEXT,
          sort_order INTEGER NOT NULL DEFAULT 0,
          recording_enabled INTEGER NOT NULL DEFAULT 1,
          shared INTEGER NOT NULL DEFAULT 0,
          tunnels_json TEXT,
          host_fingerprint TEXT,
          tags TEXT,
          skip_cert_validation INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        )`);
        database.run(`INSERT INTO connections_v13
          SELECT id, user_id, group_id, name, protocol, host, port, username, encrypted_password,
                 private_key, extra_config_json, sort_order, recording_enabled, shared, tunnels_json,
                 host_fingerprint, tags, skip_cert_validation, created_at, updated_at
          FROM connections`);
        database.run('DROP TABLE connections');
        database.run('ALTER TABLE connections_v13 RENAME TO connections');
        database.run('CREATE INDEX IF NOT EXISTS idx_connections_user ON connections(user_id)');

        // Create db_query_history table
        database.run(`CREATE TABLE IF NOT EXISTS db_query_history (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
          query_text TEXT NOT NULL,
          row_count INTEGER,
          duration_ms INTEGER,
          error TEXT,
          executed_at TEXT NOT NULL DEFAULT (datetime('now'))
        )`);
        database.run('CREATE INDEX IF NOT EXISTS idx_db_query_history_user_conn ON db_query_history(user_id, connection_id)');
        database.run('CREATE INDEX IF NOT EXISTS idx_db_query_history_executed ON db_query_history(executed_at)');

        // Add protocols.postgres and protocols.mysql to admin and user roles
        for (const roleId of ['admin', 'user']) {
          const row = database.exec(`SELECT permissions_json FROM roles WHERE id = '${roleId}'`);
          if (!row.length || !row[0].values.length) continue;
          const raw = row[0].values[0][0] as string;
          let perms: string[] = [];
          try { perms = JSON.parse(raw) as string[]; } catch { continue; }
          let changed = false;
          for (const perm of ['protocols.postgres', 'protocols.mysql']) {
            if (!perms.includes(perm)) { perms.push(perm); changed = true; }
          }
          if (changed) {
            database.run(`UPDATE roles SET permissions_json = ? WHERE id = '${roleId}'`, [JSON.stringify(perms)]);
          }
        }

        // Add db.* default settings
        database.run(`INSERT OR IGNORE INTO settings (key, value) VALUES
          ('db.default_row_limit', '1000'),
          ('db.query_timeout_ms', '30000'),
          ('db.idle_timeout_minutes', '10'),
          ('db.max_pool_connections', '5')`);
      },
    },
    {
      version: 14,
      run: (database: Database) => {
        // Heal databases where v13 was partially applied: the schema_version row
        // was recorded but the connections table was never recreated (so it still
        // carries the old v5 CHECK constraint without 'postgres'/'mysql').
        // Detect by checking the table's CREATE SQL for the new protocols.
        const res = database.exec(
          `SELECT sql FROM sqlite_master WHERE type='table' AND name='connections'`,
        );
        const createSql = (res[0]?.values[0]?.[0] as string) ?? '';
        if (createSql.includes("'mysql'")) return; // already correct, nothing to do

        // Recreate with the full constraint
        database.run(`CREATE TABLE connections_v14 (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          group_id TEXT REFERENCES connection_groups(id) ON DELETE SET NULL,
          name TEXT NOT NULL,
          protocol TEXT NOT NULL CHECK(protocol IN ('ssh','rdp','smb','vnc','sftp','ftp','telnet','postgres','mysql')),
          host TEXT NOT NULL,
          port INTEGER NOT NULL,
          username TEXT,
          encrypted_password TEXT,
          private_key TEXT,
          extra_config_json TEXT,
          sort_order INTEGER NOT NULL DEFAULT 0,
          recording_enabled INTEGER NOT NULL DEFAULT 1,
          shared INTEGER NOT NULL DEFAULT 0,
          tunnels_json TEXT,
          host_fingerprint TEXT,
          tags TEXT,
          skip_cert_validation INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        )`);
        database.run(`INSERT INTO connections_v14
          SELECT id, user_id, group_id, name, protocol, host, port, username, encrypted_password,
                 private_key, extra_config_json, sort_order, recording_enabled, shared, tunnels_json,
                 host_fingerprint, tags, skip_cert_validation, created_at, updated_at
          FROM connections`);
        database.run('DROP TABLE connections');
        database.run('ALTER TABLE connections_v14 RENAME TO connections');
        database.run('CREATE INDEX IF NOT EXISTS idx_connections_user ON connections(user_id)');
      },
    },
    {
      version: 15,
      run: (database: Database) => {
        database.run(`CREATE TABLE IF NOT EXISTS auto_backup_history (
          id TEXT PRIMARY KEY,
          trigger_type TEXT NOT NULL CHECK(trigger_type IN ('scheduled','manual')),
          status TEXT NOT NULL CHECK(status IN ('running','success','failed')),
          started_at TEXT NOT NULL DEFAULT (datetime('now')),
          finished_at TEXT,
          duration_ms INTEGER,
          size_bytes INTEGER,
          filename TEXT,
          destination_mode TEXT NOT NULL CHECK(destination_mode IN ('saved','adhoc')),
          destination_label TEXT,
          include_recordings INTEGER NOT NULL DEFAULT 0,
          error_message TEXT
        )`);
        database.run('CREATE INDEX IF NOT EXISTS idx_auto_backup_history_started ON auto_backup_history(started_at)');
        database.run('CREATE INDEX IF NOT EXISTS idx_auto_backup_history_status ON auto_backup_history(status)');

        database.run(`INSERT OR IGNORE INTO settings (key, value) VALUES
          ('auto_backup.enabled', 'false'),
          ('auto_backup.destination_mode', 'saved'),
          ('auto_backup.connection_id', ''),
          ('auto_backup.remote_path', ''),
          ('auto_backup.schedule_type', 'daily'),
          ('auto_backup.schedule_time', '02:30'),
          ('auto_backup.schedule_weekday', '1'),
          ('auto_backup.include_recordings', 'false'),
          ('auto_backup.retention_count', '14'),
          ('auto_backup.password_enc', ''),
          ('auto_backup.adhoc_enc', ''),
          ('auto_backup.next_run_at', ''),
          ('auto_backup.last_run_at', ''),
          ('auto_backup.last_status', ''),
          ('auto_backup.last_error', ''),
          ('auto_backup.last_filename', ''),
          ('auto_backup.last_size_bytes', '0'),
          ('auto_backup.consecutive_failures', '0'),
          ('auto_backup.auto_disabled', 'false')`);
      },
    },
    {
      version: 16,
      run: (database: Database) => {
        // Passkeys (WebAuthn) support
        database.run(`CREATE TABLE IF NOT EXISTS user_passkeys (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          credential_id TEXT NOT NULL UNIQUE,
          public_key TEXT NOT NULL,
          sign_count INTEGER NOT NULL DEFAULT 0,
          transports TEXT,
          aaguid TEXT,
          name TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          last_used_at TEXT,
          disabled_at TEXT,
          revoked_by TEXT REFERENCES users(id) ON DELETE SET NULL,
          revoked_reason TEXT
        )`);
        database.run('CREATE INDEX IF NOT EXISTS idx_user_passkeys_user ON user_passkeys(user_id)');
        database.run('CREATE INDEX IF NOT EXISTS idx_user_passkeys_credential ON user_passkeys(credential_id)');

        // Passkey challenges (ephemeral, cleaned up periodically)
        database.run(`CREATE TABLE IF NOT EXISTS passkey_challenges (
          id TEXT PRIMARY KEY,
          user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
          challenge TEXT NOT NULL,
          type TEXT NOT NULL CHECK(type IN ('registration', 'authentication')),
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          expires_at TEXT NOT NULL
        )`);
        database.run('CREATE INDEX IF NOT EXISTS idx_passkey_challenges_user ON passkey_challenges(user_id)');

        // Add passkey-related settings
        database.run(`INSERT OR IGNORE INTO settings (key, value) VALUES
          ('security.passkey_enabled', 'true'),
          ('security.passkey_inactive_days', '90')`);

        // Add mfa_method column to users table to track which MFA method is active
        try { database.run('ALTER TABLE users ADD COLUMN mfa_method TEXT'); } catch { /* already exists */ }
      },
    },
    {
      version: 17,
      run: (database: Database) => {
        // OIDC token endpoint auth method
        database.run(`INSERT OR IGNORE INTO settings (key, value) VALUES
          ('auth.oidc_token_auth_method', 'client_secret_basic')`);
      },
    },
    {
      version: 18,
      run: (database: Database) => {
        // Allow protocol='moonlight' on existing installs (SQLite CHECK rewrite).
        const res = database.exec(
          `SELECT sql FROM sqlite_master WHERE type='table' AND name='connections'`,
        );
        const createSql = (res[0]?.values[0]?.[0] as string) ?? '';
        if (!createSql.includes("'moonlight'")) {
          database.run(`CREATE TABLE connections_v18 (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            group_id TEXT REFERENCES connection_groups(id) ON DELETE SET NULL,
            name TEXT NOT NULL,
            protocol TEXT NOT NULL CHECK(protocol IN ('ssh','rdp','smb','vnc','sftp','ftp','telnet','postgres','mysql','moonlight')),
            host TEXT NOT NULL,
            port INTEGER NOT NULL,
            username TEXT,
            encrypted_password TEXT,
            private_key TEXT,
            extra_config_json TEXT,
            sort_order INTEGER NOT NULL DEFAULT 0,
            recording_enabled INTEGER NOT NULL DEFAULT 1,
            shared INTEGER NOT NULL DEFAULT 0,
            tunnels_json TEXT,
            host_fingerprint TEXT,
            tags TEXT,
            skip_cert_validation INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
          )`);
          database.run(`INSERT INTO connections_v18
            SELECT id, user_id, group_id, name, protocol, host, port, username, encrypted_password,
                   private_key, extra_config_json, sort_order, recording_enabled, shared, tunnels_json,
                   host_fingerprint, tags, skip_cert_validation, created_at, updated_at
            FROM connections`);
          database.run('DROP TABLE connections');
          database.run('ALTER TABLE connections_v18 RENAME TO connections');
          database.run('CREATE INDEX IF NOT EXISTS idx_connections_user ON connections(user_id)');
        }

        // Existing stored roles were seeded without protocols.moonlight. Grant it
        // to builtin admin/user so stored users are not silently locked out.
        for (const roleId of ['admin', 'user']) {
          const row = database.exec(`SELECT permissions_json FROM roles WHERE id = '${roleId}'`);
          if (!row.length || !row[0].values.length) continue;
          const raw = row[0].values[0][0] as string;
          let perms: string[] = [];
          try { perms = JSON.parse(raw) as string[]; } catch { continue; }
          if (!perms.includes('protocols.moonlight')) {
            perms.push('protocols.moonlight');
            database.run(
              `UPDATE roles SET permissions_json = ?, updated_at = datetime('now') WHERE id = ?`,
              [JSON.stringify(perms), roleId],
            );
          }
        }
      },
    },
    {
      version: 19,
      run: (database: Database) => {
        try { database.run('ALTER TABLE users ADD COLUMN general_prefs_json TEXT'); } catch { /* already exists */ }
      },
    },
    {
      version: 20,
      run: (database: Database) => {
        // Credential library: reusable username/password or username/key sets
        // that connections can reference instead of storing inline credentials.
        database.run(`CREATE TABLE IF NOT EXISTS credentials (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          type TEXT NOT NULL CHECK(type IN ('password','key')),
          username TEXT,
          encrypted_password TEXT,
          private_key TEXT,
          encrypted_passphrase TEXT,
          shared INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        )`);
        database.run('CREATE INDEX IF NOT EXISTS idx_credentials_user ON credentials(user_id)');
        try { database.run('ALTER TABLE connections ADD COLUMN credential_id TEXT REFERENCES credentials(id) ON DELETE SET NULL'); } catch { /* already exists */ }

        // Grant the new credential permissions to the builtin admin role.
        const row = database.exec(`SELECT permissions_json FROM roles WHERE id = 'admin'`);
        if (!row.length || !row[0].values.length) return;
        let perms: string[] = [];
        try { perms = JSON.parse(row[0].values[0][0] as string) as string[]; } catch { return; }
        let changed = false;
        for (const p of ['credentials.share', 'credentials.use_shared']) {
          if (!perms.includes(p)) { perms.push(p); changed = true; }
        }
        if (changed) {
          database.run(
            `UPDATE roles SET permissions_json = ?, updated_at = datetime('now') WHERE id = 'admin'`,
            [JSON.stringify(perms)],
          );
        }
      },
    },
    {
      version: 21,
      run: (database: Database) => {
        // Optional NTLM domain on password credentials — SMB (and any future
        // domain-aware protocol) can use it instead of retyping it per connection.
        try { database.run('ALTER TABLE credentials ADD COLUMN domain TEXT'); } catch { /* already exists */ }
      },
    },
    {
      version: 22,
      sql: `
        CREATE TABLE IF NOT EXISTS group_shares (
          id TEXT PRIMARY KEY,
          group_id TEXT NOT NULL REFERENCES connection_groups(id) ON DELETE CASCADE,
          share_type TEXT NOT NULL CHECK(share_type IN ('role', 'user')),
          target_id TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_group_shares_group ON group_shares(group_id);
        CREATE INDEX IF NOT EXISTS idx_group_shares_target ON group_shares(share_type, target_id);
      `,
    },
    {
      // Consolidates connection_shares + group_shares into a single polymorphic
      // resource_shares table (proposed by the upstream maintainer, GitHub
      // discussion #48) ahead of the folder-collaboration feature, which needs a
      // shared `capability` (view/edit) concept across both resource types.
      // Zero behaviour change here: every migrated row keeps capability='view',
      // matching the read-only semantics both source tables had. Row `id`s are
      // carried over as-is from their source table — they're already globally
      // unique v4 UUIDs, so reusing them avoids needing an id generator inside
      // a plain SQL migration (no `run:` callback required, see v18 for the
      // established CREATE+backfill+DROP table-rebuild pattern this follows).
      // No real FK on resource_id: SQLite can't target two different tables
      // (connections vs connection_groups) from one column, so the cascade
      // delete connection_shares/group_shares had is gone from here on —
      // callers must clean up resource_shares explicitly on delete.
      version: 23,
      sql: `
        CREATE TABLE IF NOT EXISTS resource_shares (
          id TEXT PRIMARY KEY,
          resource_type TEXT NOT NULL CHECK(resource_type IN ('connection', 'group')),
          resource_id TEXT NOT NULL,
          share_type TEXT NOT NULL CHECK(share_type IN ('role', 'user')),
          target_id TEXT NOT NULL,
          capability TEXT NOT NULL DEFAULT 'view' CHECK(capability IN ('view', 'edit')),
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_resource_shares_resource ON resource_shares(resource_type, resource_id);
        CREATE INDEX IF NOT EXISTS idx_resource_shares_target ON resource_shares(share_type, target_id);

        INSERT INTO resource_shares (id, resource_type, resource_id, share_type, target_id, capability, created_at)
          SELECT id, 'connection', connection_id, share_type, target_id, 'view', created_at FROM connection_shares;
        INSERT INTO resource_shares (id, resource_type, resource_id, share_type, target_id, capability, created_at)
          SELECT id, 'group', group_id, share_type, target_id, 'view', created_at FROM group_shares;

        DROP TABLE connection_shares;
        DROP TABLE group_shares;
      `,
    },
    {
      // NOTE: numbered 24, not 23 — PR #60 (feat/folder-sharing-collaboration, already
      // merged) claims v23 for its resource_shares table,
      // and schema_version.version is a primary key: two migrations with the same number
      // would fail a fresh install's very first startup. Merge ORDER does not matter
      // (runMigrations gates on the set of applied versions, so #60's v23 still runs on
      // an install that already has this v24) — but do NOT renumber this migration once
      // it has shipped: re-running the rebuild below would overwrite every existing
      // username/connection_name snapshot with the LEFT JOIN's live value, i.e. NULL for
      // any user/connection deleted since.
      version: 24,
      run: (database: Database) => {
        // sessions / file_sessions / db_query_history keep user_id/connection_id as plain
        // TEXT — no FK, so no ON DELETE CASCADE — instead of REFERENCES ... ON DELETE
        // CASCADE. Foreign key enforcement WAS active on these two tables, but only in a
        // narrow window: `applyDbPragmas` turns it ON at every startup, before
        // `runMigrations()` runs, and it stayed on in memory until the first save (sql.js
        // silently drops PRAGMA foreign_keys on every db.export(), i.e. every autosave —
        // see db/index.ts saveDb()/exportDbBytes()). Closing that gap (this migration's
        // whole reason to exist) would otherwise CASCADE-delete this history the moment
        // its owning user or connection is deleted. That's wrong for session/query
        // history specifically:
        // GET /sessions, GET /file-sessions and the export routes already LEFT JOIN
        // connections/users expecting the other side might be gone, and DELETE /sessions
        // explicitly unlinks recording files off disk before removing rows — a silent
        // cascade would bypass that and leave orphaned recording files behind, and would
        // erase another user's own session history off a connection the deleter doesn't
        // even own. ssh_commands/rdp_events/file_session_events are unaffected: they hang
        // off session_id (unchanged, no FK loss there), not off user_id/connection_id.
        //
        // The new username/connection_name columns snapshot the readable names at the
        // moment each row is created (routes/sessions.ts, ws/sshProxy.ts, ws/telnetProxy.ts,
        // services/dbSession.ts), so "who" and "where" stay legible even once the live
        // row is gone — the LEFT JOIN'd live name is preferred when it's still there,
        // this snapshot is the fallback (see the updated SELECTs in routes/sessions.ts
        // and routes/file-sessions.ts). Backfilled here from the still-live users/
        // connections rows for every pre-existing history row, via the same LEFT JOIN,
        // so upgrading an install with real history doesn't blank "who"/"where" for
        // everything that happened before this migration.
        //
        // (No PRAGMA foreign_keys handling here — the whole migration run is wrapped in
        // one OFF/ON pair at the bottom of runMigrations(), see the comment there.)
        database.run(`CREATE TABLE sessions_new (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          connection_id TEXT NOT NULL,
          protocol TEXT NOT NULL,
          started_at TEXT NOT NULL DEFAULT (datetime('now')),
          ended_at TEXT,
          recording_path TEXT,
          username TEXT,
          connection_name TEXT
        )`);
        database.run(`INSERT INTO sessions_new (id, user_id, connection_id, protocol, started_at, ended_at, recording_path, username, connection_name)
          SELECT s.id, s.user_id, s.connection_id, s.protocol, s.started_at, s.ended_at, s.recording_path, u.username, c.name
          FROM sessions s
          LEFT JOIN users u ON u.id = s.user_id
          LEFT JOIN connections c ON c.id = s.connection_id`);
        database.run('DROP TABLE sessions');
        database.run('ALTER TABLE sessions_new RENAME TO sessions');
        database.run('CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)');

        database.run(`CREATE TABLE file_sessions_new (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          connection_id TEXT NOT NULL,
          protocol TEXT NOT NULL,
          started_at TEXT NOT NULL DEFAULT (datetime('now')),
          ended_at TEXT,
          username TEXT,
          connection_name TEXT
        )`);
        database.run(`INSERT INTO file_sessions_new (id, user_id, connection_id, protocol, started_at, ended_at, username, connection_name)
          SELECT fs.id, fs.user_id, fs.connection_id, fs.protocol, fs.started_at, fs.ended_at, u.username, c.name
          FROM file_sessions fs
          LEFT JOIN users u ON u.id = fs.user_id
          LEFT JOIN connections c ON c.id = fs.connection_id`);
        database.run('DROP TABLE file_sessions');
        database.run('ALTER TABLE file_sessions_new RENAME TO file_sessions');
        database.run('CREATE INDEX IF NOT EXISTS idx_file_sessions_user ON file_sessions(user_id)');

        database.run(`CREATE TABLE db_query_history_new (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          connection_id TEXT NOT NULL,
          query_text TEXT NOT NULL,
          row_count INTEGER,
          duration_ms INTEGER,
          error TEXT,
          executed_at TEXT NOT NULL DEFAULT (datetime('now')),
          username TEXT,
          connection_name TEXT
        )`);
        database.run(`INSERT INTO db_query_history_new (id, user_id, connection_id, query_text, row_count, duration_ms, error, executed_at, username, connection_name)
          SELECT h.id, h.user_id, h.connection_id, h.query_text, h.row_count, h.duration_ms, h.error, h.executed_at, u.username, c.name
          FROM db_query_history h
          LEFT JOIN users u ON u.id = h.user_id
          LEFT JOIN connections c ON c.id = h.connection_id`);
        database.run('DROP TABLE db_query_history');
        database.run('ALTER TABLE db_query_history_new RENAME TO db_query_history');
        database.run('CREATE INDEX IF NOT EXISTS idx_db_query_history_user_conn ON db_query_history(user_id, connection_id)');
        database.run('CREATE INDEX IF NOT EXISTS idx_db_query_history_executed ON db_query_history(executed_at)');
      },
    },
    {
      // Live "Who's connected" view: grant sessions.view_active to the builtin admin role only.
      // Custom roles opt in from the Roles page.
      version: 25,
      run: (database: Database) => {
        const row = database.exec(`SELECT permissions_json FROM roles WHERE id = 'admin'`);
        if (!row.length || !row[0].values.length) return;
        let perms: string[] = [];
        try { perms = JSON.parse(row[0].values[0][0] as string) as string[]; } catch { return; }
        if (perms.includes('sessions.view_active')) return;
        perms.push('sessions.view_active');
        database.run(
          `UPDATE roles SET permissions_json = ?, updated_at = datetime('now') WHERE id = 'admin'`,
          [JSON.stringify(perms)],
        );
      },
    },
    {
      // mlHostId used to be client-writable through POST/PUT /connections (extraConfig),
      // so any value already stored on an existing install can't be trusted: a user may
      // have planted another user's moonlight-web host id. It is server-managed from now
      // on (only the pairing flow writes it), so clear every stored value — on every
      // protocol, not just moonlight: a value planted on an ssh row would otherwise come
      // back to life when the row is switched to moonlight with a PUT. ensureHost
      // re-registers the host and restores mlHostId on the next /status or /session,
      // restoring pairing from the encrypted store; a connection with no stored pairing
      // has to be paired again.
      version: 26,
      run: (database: Database) => {
        const res = database.exec(`SELECT id, extra_config_json FROM connections WHERE extra_config_json IS NOT NULL`);
        for (const [id, json] of res[0]?.values ?? []) {
          let extra: Record<string, unknown>;
          try { extra = JSON.parse(json as string); } catch { continue; }
          if (!extra || typeof extra !== 'object' || !('mlHostId' in extra)) continue;
          delete extra.mlHostId;
          database.run('UPDATE connections SET extra_config_json = ? WHERE id = ?', [JSON.stringify(extra), id as string]);
        }
      },
    },
    {
      // Disconnect button on the live view: grant sessions.disconnect to the builtin admin role only.
      // Custom roles opt in from the Roles page.
      version: 27,
      run: (database: Database) => {
        const row = database.exec(`SELECT permissions_json FROM roles WHERE id = 'admin'`);
        if (!row.length || !row[0].values.length) return;
        let perms: string[] = [];
        try { perms = JSON.parse(row[0].values[0][0] as string) as string[]; } catch { return; }
        if (perms.includes('sessions.disconnect')) return;
        perms.push('sessions.disconnect');
        database.run(
          `UPDATE roles SET permissions_json = ?, updated_at = datetime('now') WHERE id = 'admin'`,
          [JSON.stringify(perms)],
        );
      },
    },
    {
      // What's New dialog: the last version each user has seen it for. Existing users get ''
      // (seen nothing, so they see the next release's notes). Users created later start
      // at NULL, which the What's New route turns into the running version: nothing is
      // "new" to someone who just joined.
      version: 28,
      run: (database: Database) => {
        try { database.run('ALTER TABLE users ADD COLUMN whats_new_seen_version TEXT'); } catch { /* already exists */ }
        database.run("UPDATE users SET whats_new_seen_version = '' WHERE whats_new_seen_version IS NULL");
      },
    },
  ];

  // Several migrations (v5, v13, v14, v18, v24) rebuild a table via CREATE-new/
  // INSERT-SELECT/DROP-old/RENAME — the only way SQLite lets you change a CHECK
  // constraint or drop a column. With `foreign_keys` ON (the normal running state, see
  // applyDbPragmas), DROP TABLE performs an implicit DELETE FROM over every row of the
  // table being dropped, cascading away any child rows that reference it via ON DELETE
  // CASCADE — before the table is even recreated. Confirmed empirically for both the
  // sessions/file_sessions rebuild in v24 and the connections rebuild in v5: on a
  // seeded database (see the two regression tests in migrations.test.ts), each
  // cascade-deletes the other table's history the moment the DROP runs — the same
  // would happen on any real install carrying that history through the upgrade.
  // Wrapping the *entire* migration run below, rather than each rebuild
  // individually, means a future migration that does the same kind of rebuild is
  // protected automatically, without relying on its author remembering to do this —
  // none of the migrations above rely on a CASCADE/SET NULL actually firing as part of
  // their own logic (checked: none of them DELETE/UPDATE a row expecting side effects
  // on a related table), so disabling enforcement for the whole run changes nothing
  // else. runMigrations() has no surrounding transaction, so toggling the pragma here
  // is not a no-op (SQLite only refuses to change it inside one).
  db.run('PRAGMA foreign_keys = OFF');
  try {
    for (const migration of migrations) {
      if (!applied.has(migration.version)) {
        if (migration.sql) {
          db.run(migration.sql);
        } else if (migration.run) {
          migration.run(db);
        }
        db.run('INSERT INTO schema_version (version) VALUES (?)', [migration.version]);
        console.log(`[DB] Applied migration v${migration.version}`);
      }
    }
  } finally {
    // If a migration threw because the connection itself is unusable, this would throw
    // too and mask the original error — let that one propagate instead.
    try { db.run('PRAGMA foreign_keys = ON'); } catch { /* connection unusable; original error propagates */ }
  }

  // Enforcement was effectively off for the app's whole life before exportDbBytes(), so
  // any database that has been through a user/group/connection delete before this
  // release almost certainly carries orphaned child rows. They are harmless (SQLite only
  // checks a FK when that column is written) and are never auto-cleaned, so surface them
  // once per startup/restore — otherwise an operator has no way to explain them.
  const violations = db.exec('PRAGMA foreign_key_check');
  if (violations.length > 0 && violations[0].values.length > 0) {
    const perTable = new Map<string, number>();
    for (const row of violations[0].values) {
      const table = String(row[0]);
      perTable.set(table, (perTable.get(table) ?? 0) + 1);
    }
    const summary = [...perTable.entries()].map(([t, n]) => `${t}=${n}`).join(', ');
    console.warn(`[DB] foreign_key_check: ${violations[0].values.length} orphaned row(s) reference a missing parent (${summary}) — pre-existing data left behind while FK enforcement was inactive; not modified.`);
  }
}
