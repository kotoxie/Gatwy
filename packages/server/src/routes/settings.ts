import { Router, type Request, type Response, type NextFunction } from 'express';
import { largeJson, SETTINGS_JSON_LIMIT } from '../middleware/bodyParsers.js';
import crypto from 'crypto';
import { authRequired, userCan } from '../middleware/auth.js';
import { logAudit } from '../services/audit.js';
import { getAllSettings, getSetting, setSettings } from '../services/settings.js';
import { encrypt, usingFileKey } from '../services/encryption.js';
import { execute, queryAll } from '../db/helpers.js';
import { resolveClientIp, validateTrustedProxies } from '../services/ip.js';
import { isValidIpRule } from '../services/cidr.js';
import { sessionsActionLimiter } from '../middleware/rateLimit.js';
import {
  getSiemStatus, loadSiemConfig, saveSiemConfig, sendSiemTest, validateSiemConfig, SIEM_FACILITIES,
  type SiemConfig,
} from '../services/siemForwarder.js';

const router = Router();

interface IpRuleRow {
  id: string;
  type: 'allow' | 'deny';
  cidr: string;
  description: string | null;
}

// GET /public — unauthenticated, returns safe public settings needed before login
router.get('/public', (_req: Request, res: Response) => {
  const PUBLIC_KEYS = [
    'app.name',
    'app.logo',
    'health_monitor.enabled',
    'session.auto_close_disconnected_enabled',
    'ssh.font_family',
    'ssh.font_size',
    'ssh.cursor_style',
    'ssh.cursor_blink',
    'ssh.theme',
    'ssh.scrollback',
    'auth.oidc_enabled',
    'auth.oidc_button_label',
    'auth.ldap_enabled',
    'auth.local_enabled',
    'security.idle_timeout_minutes',
  ];
  const settings: Record<string, string> = {};
  for (const key of PUBLIC_KEYS) {
    settings[key] = getSetting(key);
  }
  settings['system.insecure_key'] = String(usingFileKey);
  res.json({ settings });
});

// All routes below require authentication
router.use(authRequired);

router.get('/ip-rules', (req: Request, res: Response) => {
  if (!userCan(req, 'settings.security')) {
    res.status(403).json({ error: 'Insufficient permissions' });
    return;
  }

  const mode = getSetting('security.ip_rules_mode') as 'allowlist' | 'denylist';
  const enabled = getSetting('security.ip_rules_enabled') === 'true';
  const rules = queryAll<IpRuleRow>('SELECT id, type, cidr, description FROM ip_rules ORDER BY rowid');
  res.json({ enabled, mode, currentIp: resolveClientIp(req), rules });
});

router.put('/ip-rules', (req: Request, res: Response) => {
  if (!userCan(req, 'settings.security')) {
    res.status(403).json({ error: 'Insufficient permissions' });
    return;
  }

  const body = req.body as {
    enabled?: boolean;
    mode?: 'allowlist' | 'denylist';
    rules?: Array<{ id?: string; type?: 'allow' | 'deny'; cidr?: string; description?: string }>;
  };

  if (!body || typeof body !== 'object') {
    res.status(400).json({ error: 'Invalid payload' });
    return;
  }

  const enabled = !!body.enabled;
  const mode = body.mode === 'denylist' ? 'denylist' : 'allowlist';
  const rules = Array.isArray(body.rules) ? body.rules : [];
  const normalizedRules: Array<{ id?: string; type: 'allow' | 'deny'; cidr: string; description: string }> = [];

  for (const rule of rules) {
    if (!rule || (rule.type !== 'allow' && rule.type !== 'deny') || !rule.cidr?.trim()) {
      res.status(400).json({ error: 'Invalid IP rule' });
      return;
    }
    if (!isValidIpRule(rule.cidr)) {
      // A malformed rule would silently never match (and in an allowlist lock everyone out)
      res.status(400).json({ error: `Invalid IP address or CIDR range: ${rule.cidr.trim()}` });
      return;
    }

    normalizedRules.push({
      id: rule.id,
      type: rule.type,
      cidr: rule.cidr.trim(),
      description: (rule.description ?? '').trim(),
    });
  }

  execute('DELETE FROM ip_rules');
  for (const rule of normalizedRules) {
    execute(
      'INSERT INTO ip_rules (id, type, cidr, description, created_by) VALUES (?, ?, ?, ?, ?)',
      [rule.id ?? crypto.randomUUID(), rule.type, rule.cidr, rule.description || null, req.user!.userId],
    );
  }

  setSettings({
    'security.ip_rules_enabled': String(enabled),
    'security.ip_rules_mode': mode,
  });

  logAudit({
    userId: req.user!.userId,
    eventType: 'security.ip_rules_updated',
    details: { enabled, mode, ruleCount: normalizedRules.length },
    ipAddress: req.ip,
  });

  res.json({ success: true });
});

// ── SIEM forwarding (settings.manage) ─────────────────────────────────────────
// Kept off the generic PUT / so every value is validated before the forwarder uses it.

function requireSettingsManage(req: Request, res: Response, next: NextFunction): void {
  if (!userCan(req, 'settings.manage')) {
    res.status(403).json({ error: 'Insufficient permissions' });
    return;
  }
  next();
}

/** Reads a SIEM config from a request body, or returns an error message. */
function siemConfigFromBody(body: unknown): SiemConfig | string {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return 'Body must be a JSON object';
  const b = body as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const cfg: SiemConfig = {
    enabled: b.enabled === true,
    host: text(b.host),
    port: typeof b.port === 'number' ? b.port : Number.parseInt(text(b.port), 10),
    transport: text(b.transport) as SiemConfig['transport'],
    facility: typeof b.facility === 'number' ? b.facility : Number.parseInt(text(b.facility), 10),
    hostname: text(b.hostname),
    tlsRejectUnauthorized: b.tlsRejectUnauthorized !== false,
    tlsCa: text(b.tlsCa),
  };
  return validateSiemConfig(cfg) ?? cfg;
}

router.get('/siem', requireSettingsManage, (_req: Request, res: Response) => {
  res.json({ config: loadSiemConfig(), status: getSiemStatus(), facilities: SIEM_FACILITIES });
});

router.put('/siem', requireSettingsManage, (req: Request, res: Response) => {
  const cfg = siemConfigFromBody(req.body);
  if (typeof cfg === 'string') { res.status(400).json({ error: cfg }); return; }
  const before = loadSiemConfig();
  saveSiemConfig(cfg);
  const summary = (c: SiemConfig) => ({
    enabled: c.enabled, host: c.host, port: c.port, transport: c.transport, facility: c.facility,
    hostname: c.hostname, tlsRejectUnauthorized: c.tlsRejectUnauthorized, tlsCa: c.tlsCa ? 'set' : '',
  });
  logAudit({
    userId: req.user!.userId,
    eventType: 'settings.siem_updated',
    details: { before: summary(before), after: summary(cfg) },
    ipAddress: req.ip,
  });
  res.json({ config: loadSiemConfig(), status: getSiemStatus() });
});

router.post('/siem/test', requireSettingsManage, sessionsActionLimiter, async (req: Request, res: Response) => {
  const cfg = siemConfigFromBody({ ...(req.body as object), enabled: true });
  if (typeof cfg === 'string') { res.status(400).json({ error: cfg }); return; }
  try {
    await sendSiemTest(cfg, { userId: req.user!.userId, username: req.user!.username ?? null });
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : 'Test failed' });
  }
});

// GET / — return all settings (settings.manage permission)
router.get('/', (req: Request, res: Response) => {
  if (!userCan(req, 'settings.manage')) {
    res.status(403).json({ error: 'Insufficient permissions' });
    return;
  }
  const settings = getAllSettings();
  settings['system.insecure_key'] = String(usingFileKey);
  res.json({ settings });
});

// PUT / — update settings (settings.manage permission)
// The permission is checked before the large (logo-sized) body parser so only authorised
// users can make the server buffer up to SETTINGS_JSON_LIMIT.
router.put('/', (req: Request, res: Response, next: NextFunction) => {
  if (!userCan(req, 'settings.manage')) {
    res.status(403).json({ error: 'Insufficient permissions' });
    return;
  }
  next();
}, largeJson(SETTINGS_JSON_LIMIT), (req: Request, res: Response) => {
  const updates = req.body as Record<string, string>;
  if (typeof updates !== 'object' || Array.isArray(updates) || updates === null) {
    res.status(400).json({ error: 'Body must be a JSON object of key-value pairs' });
    return;
  }

  // A malformed entry would trust nobody (or, before it was validated, could trust the wrong peers)
  if ('security.trusted_proxies' in updates && updates['security.trusted_proxies'] !== '__unchanged__') {
    const problem = validateTrustedProxies(updates['security.trusted_proxies']);
    if (problem) {
      res.status(400).json({ error: problem });
      return;
    }
  }

  // Fields that must be encrypted before storage
  const ENCRYPTED_FIELDS = ['auth.ldap_bind_password', 'auth.oidc_client_secret'];
  const UNCHANGED_SENTINEL = '__unchanged__';

  // Capture before values for audit diff
  const before: Record<string, string> = {};
  for (const key of Object.keys(updates)) before[key] = getSetting(key);

  const processedUpdates: Record<string, string> = {};
  for (const [key, value] of Object.entries(updates)) {
    if (value === UNCHANGED_SENTINEL) continue;
    // SIEM settings are validated and applied by PUT /siem only.
    if (key.startsWith('siem.')) continue;
    if (ENCRYPTED_FIELDS.includes(key) && value) {
      processedUpdates[key] = encrypt(value);
    } else {
      processedUpdates[key] = value;
    }
  }

  setSettings(processedUpdates);

  logAudit({
    userId: req.user!.userId,
    eventType: 'settings.updated',
    details: { before, after: processedUpdates },
    ipAddress: req.ip,
  });

  res.json({ success: true });
});

export default router;
