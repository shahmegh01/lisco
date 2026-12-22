const express = require('express');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { logActivity } = require('../utils/activity');
const { InputError, text } = require('../utils/validate');
const chatwoot = require('../utils/chatwoot');

const router = express.Router();

function fail(res, err, fallbackStatus = 502) {
  if (err instanceof InputError) return res.status(err.status).json({ error: err.message });
  if (err instanceof chatwoot.ChatwootError) return res.status(fallbackStatus).json({ error: err.message });
  return res.status(500).json({ error: err.message });
}

// Connection state, chosen inbox and template settings. Never returns tokens.
router.get('/status', requireAuth, requireAdmin, async (req, res) => {
  try {
    const status = await chatwoot.status(req);
    status.companyName = await chatwoot.getSetting('company_name', '');
    status.users = await db.query('SELECT id, name, email, role, is_active, chatwoot_user_id FROM users ORDER BY role, name');
    res.json(status);
  } catch (err) {
    fail(res, err, 500);
  }
});

// Creates the Chatwoot account and logins that are missing, then brings every user across.
router.post('/connect', requireAuth, requireAdmin, async (req, res) => {
  try {
    const result = await chatwoot.connect();
    await logActivity({ actorUserId: req.user.id, entityType: 'integration', action: 'chatwoot.connect', details: { accountId: result.accountId }, ipAddress: req.ip || '' });
    res.json(result);
  } catch (err) {
    fail(res, err);
  }
});

router.post('/sync-users', requireAuth, requireAdmin, async (req, res) => {
  try {
    const users = await chatwoot.syncAllUsers();
    res.json({ users });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/inboxes', requireAuth, requireAdmin, async (req, res) => {
  try {
    res.json({ inboxes: await chatwoot.listInboxes() });
  } catch (err) {
    fail(res, err);
  }
});

router.put('/settings', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const updates = {};
    if (b.companyName !== undefined) updates.company_name = text(b.companyName, 'Company name', { max: 120, required: true });
    if (b.autoSend !== undefined) {
      if (![true, false, 'true', 'false'].includes(b.autoSend)) throw new InputError('Auto-send must be true or false');
      updates.chatwoot_auto_send = String(b.autoSend === true || b.autoSend === 'true');
    }
    if (b.inboxId !== undefined) {
      const id = b.inboxId === null || b.inboxId === '' ? '' : Number(b.inboxId);
      if (id !== '' && (!Number.isInteger(id) || id <= 0)) throw new InputError('Choose a valid inbox');
      updates.chatwoot_whatsapp_inbox_id = String(id);
    }
    if (b.templateName !== undefined) updates.chatwoot_welcome_template = text(b.templateName, 'Template name', { max: 512 });
    if (b.language !== undefined) updates.chatwoot_welcome_language = text(b.language, 'Template language', { max: 20 }) || 'en';
    if (b.params !== undefined) {
      if (!Array.isArray(b.params) || b.params.length > 10) throw new InputError('Template variables must be a list');
      for (const p of b.params) {
        if (!chatwoot.TEMPLATE_FIELDS[p]) throw new InputError(`Unknown template field: ${p}`);
      }
      updates.chatwoot_welcome_params = b.params.join(',');
    }
    for (const [k, v] of Object.entries(updates)) {
      await chatwoot.setSetting(k, v);
    }
    if (updates.chatwoot_whatsapp_inbox_id) {
      // A newly chosen inbox needs the team as members, or salespeople cannot see its chats.
      await chatwoot.ensureInboxMembers().catch(() => {});
    }
    await logActivity({ actorUserId: req.user.id, entityType: 'integration', action: 'chatwoot.settings', details: updates, ipAddress: req.ip || '' });
    const status = await chatwoot.status(req);
    status.companyName = await chatwoot.getSetting('company_name', '');
    res.json(status);
  } catch (err) {
    fail(res, err, 400);
  }
});

// Chatwoot -> LISCO: message status updates. Signed with the webhook's secret; anything else is refused.
router.post('/webhook', async (req, res) => {
  try {
    const secret = await chatwoot.getSetting('chatwoot_webhook_secret');
    const raw = req.rawBody ? req.rawBody.toString('utf8') : '';
    if (!chatwoot.verifyWebhook(raw, req.headers, secret)) {
      return res.status(401).json({ error: 'Invalid signature' });
    }
    const result = await chatwoot.handleWebhook(req.body);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// A one-time sign-in link for the person asking, so Chatwoot opens already signed in.
router.get('/sso', requireAuth, async (req, res) => {
  try {
    if (!(await chatwoot.getSetting('chatwoot_account_id'))) {
      return res.status(409).json({ error: 'Chatwoot is not connected yet. An admin can connect it under Integrations.' });
    }
    const user = await db.get('SELECT id, name, email, username, role, is_active, chatwoot_user_id FROM users WHERE id = ?', [req.user.id]);
    const link = await chatwoot.signInLink(user, req);
    res.json(link);
  } catch (err) {
    fail(res, err);
  }
});

// Retry one enquiry. The welcome message is sent only if no conversation was started before.
router.post('/enquiries/:id/sync', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid enquiry ID' });
    const row = await db.get('SELECT id, chatwoot_conversation_id FROM enquiries WHERE id = ?', [id]);
    if (!row) return res.status(404).json({ error: 'Enquiry not found' });
    const sendWelcomeMessage = Boolean(req.body?.sendWelcome) && !row.chatwoot_conversation_id;
    const result = await chatwoot.syncEnquiry(id, { sendWelcomeMessage });
    const updated = await db.get('SELECT * FROM enquiries WHERE id = ?', [id]);
    res.json({ result, chatwoot: await enquiryChatwootView(updated, req) });
  } catch (err) {
    fail(res, err);
  }
});

// Adds every enquiry that is not in Chatwoot yet as a contact. Never sends messages:
// older visitors should not get a "thanks for visiting" days later.
router.post('/enquiries/sync-all', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await db.query(
      "SELECT id FROM enquiries WHERE chatwoot_contact_id IS NULL OR chatwoot_status IN ('failed', 'not_connected', 'not_synced', 'pending') ORDER BY id"
    );
    let ok = 0;
    let failed = 0;
    for (const r of rows) {
      const result = await chatwoot.syncEnquiry(r.id, { sendWelcomeMessage: false });
      if (['failed', 'not_connected'].includes(result.status)) failed += 1;
      else ok += 1;
    }
    res.json({ total: rows.length, synced: ok, failed });
  } catch (err) {
    fail(res, err);
  }
});

async function enquiryChatwootView(row, req) {
  if (!row) return null;
  const links = await chatwoot.linksFor(row, req);
  return {
    status: row.chatwoot_status || 'not_synced',
    error: row.chatwoot_error || '',
    contactId: row.chatwoot_contact_id || null,
    conversationId: row.chatwoot_conversation_id || null,
    syncedAt: row.chatwoot_synced_at || null,
    contactUrl: links?.contactUrl || null,
    conversationUrl: links?.conversationUrl || null,
  };
}

router.enquiryChatwootView = enquiryChatwootView;
module.exports = router;
