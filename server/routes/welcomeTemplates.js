// The welcome-message library (admin only). Each entry names a WhatsApp template approved by Meta
// and which visitor details fill its placeholders. Exhibitions choose an entry; the default entry
// covers every exhibition that has not chosen one.
const express = require('express');
const db = require('../db');
const config = require('../config');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { logActivity } = require('../utils/activity');
const { InputError, text } = require('../utils/validate');
const chatwoot = require('../utils/chatwoot');

const router = express.Router();
const GRAPH = 'https://graph.facebook.com/v21.0';
const CATEGORIES = new Set(['UTILITY', 'MARKETING']);

// Example values Meta's reviewers see for each placeholder.
const SAMPLE_VALUES = {
  customer_name: 'Ravi Kumar',
  company_name: 'Apex Industrial Solutions',
  visitor_company: 'Kumar Engineering',
  exhibition_name: 'IND-TECH Industrial Expo 2026',
  salesperson_name: 'Rahul Sharma',
  enquiry_code: 'ENQ-2026-0001',
  products: 'Hydraulic pumps',
};

function fail(res, err) {
  if (err instanceof InputError) return res.status(err.status).json({ error: err.message });
  if (err instanceof chatwoot.ChatwootError) return res.status(502).json({ error: err.message });
  return res.status(500).json({ error: err.message });
}

const metaEnabled = () => Boolean(config.meta.accessToken && config.meta.wabaId);

function checkParams(list) {
  if (!Array.isArray(list) || list.length > 10) throw new InputError('Placeholders must be a list of at most 10 fields');
  for (const p of list) {
    if (!chatwoot.TEMPLATE_FIELDS[p]) throw new InputError(`Unknown placeholder field: ${p}`);
  }
  return list.join(',');
}

function present(row, usage) {
  return {
    id: row.id,
    label: row.label,
    templateName: row.template_name,
    language: row.language,
    params: String(row.params || '').split(',').filter(Boolean),
    isDefault: Boolean(Number(row.is_default)),
    exhibitionCount: usage[row.id] || 0,
    createdAt: row.created_at,
  };
}

async function listAll() {
  const rows = await db.query('SELECT * FROM welcome_templates ORDER BY is_default DESC, label');
  const counts = await db.query('SELECT welcome_template_id AS id, COUNT(*) AS n FROM exhibitions WHERE welcome_template_id IS NOT NULL AND archived_at IS NULL GROUP BY welcome_template_id');
  const usage = Object.fromEntries(counts.map((c) => [c.id, Number(c.n)]));
  return rows.map((r) => present(r, usage));
}

// The first entry, or one marked default, becomes the only default.
async function settleDefault(id, wantDefault) {
  const total = await db.get('SELECT COUNT(*) AS n FROM welcome_templates');
  if (wantDefault || Number(total.n) === 1) {
    await db.run('UPDATE welcome_templates SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END', [id]);
  }
}

async function saveEntry(req, { label, templateName, language, params, isDefault }) {
  const result = await db.run(
    'INSERT INTO welcome_templates (label, template_name, language, params, created_by) VALUES (?, ?, ?, ?, ?)',
    [label, templateName, language, params, req.user.id]
  );
  await settleDefault(result.lastInsertRowid, isDefault);
  return result.lastInsertRowid;
}

function readCommon(b) {
  return {
    label: text(b.label, 'Name', { max: 120, required: true }),
    language: text(b.language, 'Language', { max: 20 }) || 'en',
    isDefault: b.isDefault === true || b.isDefault === 'true',
  };
}

router.get('/', requireAuth, requireAdmin, async (req, res) => {
  try {
    res.json({ templates: await listAll(), metaEnabled: metaEnabled(), fields: chatwoot.TEMPLATE_FIELDS });
  } catch (err) {
    fail(res, err);
  }
});

// Adds a template that already exists at Meta (created there or by the setup script).
router.post('/', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const common = readCommon(b);
    const templateName = text(b.templateName, 'Meta template', { max: 512, required: true });
    const params = checkParams(b.params || []);
    const id = await saveEntry(req, { ...common, templateName, params });
    await logActivity({ actorUserId: req.user.id, entityType: 'welcome_template', entityId: id, action: 'welcome_template.create', details: { label: common.label, templateName }, ipAddress: req.ip || '' });
    res.status(201).json({ id, templates: await listAll() });
  } catch (err) {
    fail(res, err);
  }
});

// Turns "Hello {{customer_name}}, ..." into Meta's numbered form "Hello {{1}}, ..." plus the field list.
function numberPlaceholders(body) {
  const params = [];
  const numbered = body.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (m, field) => {
    if (!chatwoot.TEMPLATE_FIELDS[field]) throw new InputError(`Unknown placeholder {{${field}}}`);
    params.push(field);
    return `{{${params.length}}}`;
  });
  if (/\{\{\s*\d+\s*\}\}/.test(body)) throw new InputError('Use the field buttons for placeholders, not {{1}}, {{2}}');
  if (params.length > 10) throw new InputError('At most 10 placeholders');
  if (/^\s*\{\{/.test(numbered) || /\}\}\s*$/.test(numbered)) throw new InputError('Meta does not accept a message that starts or ends with a placeholder. Add a word before or after it.');
  return { numbered, params };
}

function templateNameFrom(label) {
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'welcome';
  return `${slug}_${Date.now().toString(36)}`;
}

// Writes a new template and submits it to Meta for approval. Meta usually decides within minutes.
router.post('/meta', requireAuth, requireAdmin, async (req, res) => {
  try {
    if (!metaEnabled()) throw new InputError('Set META_ACCESS_TOKEN and META_WABA_ID in .env to create templates from LISCO', 400);
    const b = req.body || {};
    const common = readCommon(b);
    const body = text(b.body, 'Message', { max: 1024, required: true });
    const category = String(b.category || 'UTILITY').toUpperCase();
    if (!CATEGORIES.has(category)) throw new InputError('Category must be UTILITY or MARKETING');
    const { numbered, params } = numberPlaceholders(body);
    const templateName = templateNameFrom(common.label);

    const component = { type: 'BODY', text: numbered };
    if (params.length) component.example = { body_text: [params.map((p) => SAMPLE_VALUES[p] || 'Sample')] };
    let metaRes;
    let data;
    try {
      metaRes = await fetch(`${GRAPH}/${config.meta.wabaId}/message_templates`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.meta.accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: templateName, language: common.language, category, components: [component] }),
        signal: AbortSignal.timeout(20000),
      });
      data = await metaRes.json().catch(() => ({}));
    } catch (err) {
      return res.status(502).json({ error: `Could not reach Meta (${err.message})` });
    }
    if (!metaRes.ok) {
      const e = data.error || {};
      return res.status(502).json({ error: `Meta refused the template: ${e.error_user_msg || e.message || metaRes.status}` });
    }

    const id = await saveEntry(req, { ...common, templateName, params: params.join(',') });
    await logActivity({ actorUserId: req.user.id, entityType: 'welcome_template', entityId: id, action: 'welcome_template.create_at_meta', details: { label: common.label, templateName, status: data.status }, ipAddress: req.ip || '' });
    // Chatwoot learns about the new template on its next sync; ask for one now.
    const inboxId = Number(await chatwoot.getSetting('chatwoot_whatsapp_inbox_id')) || null;
    if (inboxId) await chatwoot.syncTemplates(inboxId).catch(() => {});
    res.status(201).json({ id, metaStatus: data.status || 'PENDING', templates: await listAll() });
  } catch (err) {
    fail(res, err);
  }
});

router.put('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const row = await db.get('SELECT * FROM welcome_templates WHERE id = ?', [id]);
    if (!row) return res.status(404).json({ error: 'Welcome message not found' });
    const b = req.body || {};
    const label = b.label !== undefined ? text(b.label, 'Name', { max: 120, required: true }) : row.label;
    const templateName = b.templateName !== undefined ? text(b.templateName, 'Meta template', { max: 512, required: true }) : row.template_name;
    const language = b.language !== undefined ? (text(b.language, 'Language', { max: 20 }) || 'en') : row.language;
    const params = b.params !== undefined ? checkParams(b.params) : row.params;
    await db.run(
      "UPDATE welcome_templates SET label = ?, template_name = ?, language = ?, params = ?, updated_at = ? WHERE id = ?",
      [label, templateName, language, params, new Date().toISOString().slice(0, 19).replace('T', ' '), id]
    );
    if (b.isDefault === true || b.isDefault === 'true') await settleDefault(id, true);
    await logActivity({ actorUserId: req.user.id, entityType: 'welcome_template', entityId: id, action: 'welcome_template.update', details: { label, templateName }, ipAddress: req.ip || '' });
    res.json({ templates: await listAll() });
  } catch (err) {
    fail(res, err);
  }
});

// Removes the entry from LISCO only; the template stays at Meta. Exhibitions that used it fall back
// to the default, and if the default itself is removed the oldest remaining entry takes over.
router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const row = await db.get('SELECT * FROM welcome_templates WHERE id = ?', [id]);
    if (!row) return res.status(404).json({ error: 'Welcome message not found' });
    await db.run('UPDATE exhibitions SET welcome_template_id = NULL WHERE welcome_template_id = ?', [id]);
    await db.run('DELETE FROM welcome_templates WHERE id = ?', [id]);
    if (Number(row.is_default)) {
      const next = await db.get('SELECT id FROM welcome_templates ORDER BY id LIMIT 1');
      if (next) await settleDefault(next.id, true);
    }
    await logActivity({ actorUserId: req.user.id, entityType: 'welcome_template', entityId: id, action: 'welcome_template.delete', details: { label: row.label }, ipAddress: req.ip || '' });
    res.json({ templates: await listAll() });
  } catch (err) {
    fail(res, err);
  }
});

// Fetches templates from Meta again through Chatwoot, so new ones and approvals show up.
router.post('/refresh', requireAuth, requireAdmin, async (req, res) => {
  try {
    const inboxId = Number(await chatwoot.getSetting('chatwoot_whatsapp_inbox_id')) || null;
    if (!inboxId) throw new InputError('Choose the WhatsApp inbox first');
    await chatwoot.syncTemplates(inboxId);
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

module.exports = router;
module.exports.numberPlaceholders = numberPlaceholders;
