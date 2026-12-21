import { Router, type Request, type Response } from 'express';
import { authRequired } from '../middleware/auth.js';
import { whatsNewLimiter } from '../middleware/rateLimit.js';
import { execute, queryOne } from '../db/helpers.js';
import { getSetting } from '../services/settings.js';
import { CURRENT_VERSION } from './version.js';

// The What's New dialog. Its content ships with the client, keyed by version; the
// server only remembers, per user, which version the dialog was last seen for.
const router = Router();
router.use(authRequired);
router.use(whatsNewLimiter);

// GET / — the running version and the last version this user saw the dialog for.
router.get('/', (req: Request, res: Response) => {
  const userId = req.user!.userId;
  const row = queryOne<{ whats_new_seen_version: string | null }>(
    'SELECT whats_new_seen_version FROM users WHERE id = ?',
    [userId],
  );
  if (!row) { res.status(404).json({ error: 'User not found' }); return; }

  let seenVersion = row.whats_new_seen_version;
  if (seenVersion === null) {
    // A user created since the upgrade: nothing in this version is new to them.
    execute('UPDATE users SET whats_new_seen_version = ? WHERE id = ?', [CURRENT_VERSION, userId]);
    seenVersion = CURRENT_VERSION;
  }
  res.json({
    version: CURRENT_VERSION,
    seenVersion,
    enabled: getSetting('version.whats_new_enabled') !== 'false',
  });
});

// POST /seen — the user closed the dialog for the running version.
router.post('/seen', (req: Request, res: Response) => {
  execute('UPDATE users SET whats_new_seen_version = ? WHERE id = ?', [CURRENT_VERSION, req.user!.userId]);
  res.json({ ok: true });
});

export default router;
