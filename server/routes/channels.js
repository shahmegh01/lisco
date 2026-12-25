// Integrations: WhatsApp and email connection status, automatic welcome switches, template sync,
// a test email, welcome email templates, re-sending a visitor's welcome, and Meta's webhook.
const express = require('express');
const db = require('../db');
const config = require('../config');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { logActivity } = require('../utils/activity');
const { InputError, text } = require('../utils/validate');
const inbox = require('../utils/inbox');
const whatsapp = require('../utils/whatsapp');
const email = require('../utils/email');
const welcome = require('../utils/welcome');

const router = express.Router();

function fail(res, err) {
  if (err instanceof InputError || err instanceof inbox.InboxError) return res.status(err.status || 400).json({ error: err.message });
  if (err instanceof whatsapp.WhatsAppError || err instanceof email.EmailError) return res.status(err.status || 502).json({ error: err.message });
  console.error('[channels]', err);
  return res.status(500).json({ error: 'Something went wrong' });
}

async function statusPayload() {
  const [companyName, templates] = await Promise.all([
    welcome.getSetting('company_name', config.companyName),
    whatsapp.listTemplates(),
  ]);
  return {
    companyName,
    whatsapp: { ...(await whatsapp.status()), templateCount: templates.length, approvedCount: templates.filter((t) => t.status === 'APPROVED').length },
    email: email.status(),
    webhookUrl: config.publicBaseUrl ? `${config.publicBaseUrl}/api/whatsapp/webhook` : null,
    publicBaseUrl: config.publicBaseUrl || null,
    fields: welcome.TEMPLATE_FIELDS,
  };
}

router.get('/status', requireAuth, requireAdmin, async (req, res) => {
  try {
    res.json(await statusPayload());
  } catch (err) {
    fail(res, err);
  }
});

router.put('/settings', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const updates = {};
    if (b.companyName !== undefined) updates.company_name = text(b.companyName, 'Company name', { max: 120, required: true });
    for (const [k, v] of Object.entries(updates)) await welcome.setSetting(k, v);
    await logActivity({ actorUserId: req.user.id, entityType: 'integration', action: 'channels.settings', details: updates, ipAddress: req.ip || '' });
    res.json(await statusPayload());
  } catch (err) {
    fail(res, err);
  }
});

router.post('/whatsapp/templates/sync', requireAuth, requireAdmin, async (req, res) => {
  try {
    const count = await whatsapp.syncTemplates();
    res.json({ count, templates: await whatsapp.listTemplates() });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/email/test', requireAuth, requireAdmin, async (req, res) => {
  try {
    const to = inbox.normalizeEmail(req.body?.to || req.user.email);
    if (!to) throw new InputError('Enter the address to send the test email to');
    await email.verify();
    await email.send({ to, subject: 'LISCO test email', text: `This is a test email from LISCO.\n\nIf you can read this, sending works. Replies to ${config.email.fromAddress} appear in the LISCO inbox.` });
    res.json({ ok: true, to });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/email/poll', requireAuth, requireAdmin, async (req, res) => {
  try {
    if (!email.canReceive()) throw new InputError('Reading replies is not set up yet: the mailbox\'s IMAP server (EMAIL_IMAP_HOST) is missing. See the note below.');
    const result = await email.pollOnce();
    if (result.error) throw new email.EmailError(`Could not read the mailbox: ${result.error}`);
    res.json(result);
  } catch (err) {
    fail(res, err);
  }
});

// Sends (or re-sends after a failure) a visitor's welcome on one channel.
router.post('/enquiries/:id/welcome', requireAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const channel = req.body?.channel === 'email' ? 'email' : 'whatsapp';
    const en = await db.get('SELECT id, salesperson_id, wa_status, email_status FROM enquiries WHERE id = ?', [id]);
    if (!en || (req.user.role !== 'admin' && Number(en.salesperson_id) !== Number(req.user.id))) return res.status(404).json({ error: 'Enquiry not found' });
    const current = channel === 'email' ? en.email_status : en.wa_status;
    if (['sent', 'delivered', 'read'].includes(current)) throw new InputError('The welcome was already sent on this channel');
    const result = await welcome.sendWelcome(id, { channels: [channel], force: true });
    await logActivity({ actorUserId: req.user.id, entityType: 'enquiry', entityId: id, action: 'welcome.send', details: { channel, result }, ipAddress: req.ip || '' });
    res.json({ welcome: welcome.welcomeView(result) });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// Welcome email templates
// ---------------------------------------------------------------------------

function checkFields(textValue) {
  for (const m of String(textValue || '').matchAll(/\{\{\s*([a-z_]+)\s*\}\}/g)) {
    if (!welcome.TEMPLATE_FIELDS[m[1]]) throw new InputError(`Unknown field {{${m[1]}}}`);
  }
}

async function listEmailTemplates() {
  const rows = await db.query(
    `SELECT t.*, (SELECT COUNT(*) FROM exhibitions e WHERE e.email_template_id = t.id AND e.archived_at IS NULL) AS exhibition_count
     FROM email_templates t ORDER BY t.is_default DESC, t.label, t.id`
  );
  return rows.map((r) => ({
    id: Number(r.id), label: r.label, subject: r.subject, body: r.body, isDefault: Boolean(Number(r.is_default)),
    exhibitionCount: Number(r.exhibition_count || 0), updatedAt: inbox.toIso(r.updated_at),
  }));
}

async function settleEmailDefault(id) {
  await db.run('UPDATE email_templates SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END', [id]);
}

function readEmailTemplate(b) {
  const label = text(b.label, 'Name', { max: 120, required: true });
  const subject = text(b.subject, 'Subject', { max: 300, required: true });
  const body = text(b.body, 'Email text', { max: 8000, required: true });
  checkFields(subject);
  checkFields(body);
  return { label, subject, body };
}

router.get('/email-templates', requireAuth, requireAdmin, async (req, res) => {
  try {
    res.json({ templates: await listEmailTemplates(), fields: welcome.TEMPLATE_FIELDS });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/email-templates', requireAuth, requireAdmin, async (req, res) => {
  try {
    const t = readEmailTemplate(req.body || {});
    const r = await db.run('INSERT INTO email_templates (label, subject, body, is_default, created_by) VALUES (?, ?, ?, 0, ?)', [t.label, t.subject, t.body, req.user.id]);
    const count = await db.get('SELECT COUNT(*) AS n FROM email_templates');
    if (req.body?.isDefault === true || Number(count?.n) === 1) await settleEmailDefault(r.lastInsertRowid);
    res.status(201).json({ id: Number(r.lastInsertRowid), templates: await listEmailTemplates() });
  } catch (err) {
    fail(res, err);
  }
});

router.put('/email-templates/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const row = await db.get('SELECT * FROM email_templates WHERE id = ?', [id]);
    if (!row) return res.status(404).json({ error: 'Email template not found' });
    const b = req.body || {};
    if (b.label !== undefined || b.subject !== undefined || b.body !== undefined) {
      const t = readEmailTemplate({ label: b.label ?? row.label, subject: b.subject ?? row.subject, body: b.body ?? row.body });
      await db.run('UPDATE email_templates SET label = ?, subject = ?, body = ?, updated_at = ? WHERE id = ?', [t.label, t.subject, t.body, inbox.nowStr(), id]);
    }
    if (b.isDefault === true) await settleEmailDefault(id);
    res.json({ templates: await listEmailTemplates() });
  } catch (err) {
    fail(res, err);
  }
});

router.delete('/email-templates/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const row = await db.get('SELECT * FROM email_templates WHERE id = ?', [id]);
    if (!row) return res.status(404).json({ error: 'Email template not found' });
    await db.run('UPDATE exhibitions SET email_template_id = NULL WHERE email_template_id = ?', [id]);
    await db.run('DELETE FROM email_templates WHERE id = ?', [id]);
    if (Number(row.is_default)) {
      const next = await db.get('SELECT id FROM email_templates ORDER BY id LIMIT 1');
      if (next) await settleEmailDefault(next.id);
    }
    res.json({ templates: await listEmailTemplates() });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// Meta's webhook (public): verification handshake and signed event deliveries.
// ---------------------------------------------------------------------------

const webhook = express.Router();

webhook.get('/', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && config.whatsapp.verifyToken && token === config.whatsapp.verifyToken) {
    return res.status(200).type('text/plain').send(String(challenge || ''));
  }
  return res.status(403).send('Forbidden');
});

webhook.post('/', async (req, res) => {
  if (!whatsapp.verifySignature(req.rawBody, req.headers['x-hub-signature-256'])) {
    return res.status(401).json({ error: 'Invalid signature' });
  }
  // Meta retries a delivery until it gets a 200; repeats are recognised by message id and skipped.
  try {
    const result = await whatsapp.handleWebhook(req.body);
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    console.error('[whatsapp webhook]', err);
    res.status(500).json({ error: 'Could not process the update' });
  }
});

module.exports = router;
module.exports.webhook = webhook;
module.exports.listEmailTemplates = listEmailTemplates;
