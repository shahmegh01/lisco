// The welcome-message library (admin only). Each entry names a WhatsApp template approved by Meta
// and which visitor details fill its placeholders. Exhibitions choose an entry; the default entry
// covers every exhibition that has not chosen one.
const express = require('express');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { logActivity } = require('../utils/activity');
const { InputError, text, safeId } = require('../utils/validate');
const whatsapp = require('../utils/whatsapp');
const { TEMPLATE_FIELDS } = require('../utils/welcome');

const router = express.Router();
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
  if (err instanceof whatsapp.WhatsAppError) return res.status(err.status || 502).json({ error: err.message });
  console.error('[welcome-templates]', err);
  return res.status(500).json({ error: 'Something went wrong with the welcome message. Please try again.' });
}

const metaEnabled = () => whatsapp.canManageTemplates();

function checkParams(list) {
  if (!Array.isArray(list) || list.length > 10) throw new InputError('Placeholders must be a list of at most 10 fields');
  for (const p of list) {
    if (typeof p !== 'string' || !Object.prototype.hasOwnProperty.call(TEMPLATE_FIELDS, p)) throw new InputError('Choose each field from the list of visitor details');
  }
  return list.join(',');
}

// Said (as `warning`, with the entry saved all the same) when the name could not be checked.
const NOT_CHECKED = {
  notSetUp: 'Saved, but the template name could not be checked with Meta yet: the WhatsApp Business account is not set up.',
  unreachable: 'Saved, but the template name could not be checked with Meta yet: its list of templates could not be fetched. Try "Refresh from Meta" later.',
};

// The template must be one Meta has, approved, with no document, picture or video header, and get
// one field for each of its blanks: otherwise every welcome would fail at Meta. It is checked
// against the copy of Meta's list; when none was fetched yet, the list is fetched first (as
// "Refresh from Meta" does). When it can't be (WhatsApp is not set up, or Meta could not be
// reached), the admin is not held up: the entry is saved and the warning returned is shown.
async function checkTemplate(templateName, language, fields) {
  let all = await whatsapp.listTemplates();
  if (!all.length) {
    if (!whatsapp.canManageTemplates()) return NOT_CHECKED.notSetUp;
    try {
      await whatsapp.syncTemplates();
    } catch (err) {
      console.error('[welcome-templates] could not fetch the templates from Meta:', err.message);
      return NOT_CHECKED.unreachable;
    }
    all = await whatsapp.listTemplates();
  }
  const lang = String(language || 'en').toLowerCase();
  const t = all.find((x) => x.name === templateName && String(x.language || 'en').toLowerCase() === lang);
  if (!t) {
    const languages = all.filter((x) => x.name === templateName).map((x) => x.language);
    if (languages.length) throw new InputError(`Template "${templateName}" is at Meta in ${languages.join(', ')}, not in ${language}. Choose that language.`);
    throw new InputError(`Meta has no template called "${templateName}". Check the name, or click "Refresh from Meta" if it was just made.`);
  }
  if (t.welcomeProblem) throw new InputError(`${t.welcomeProblem}.`);
  const n = t.variableCount;
  if (fields.length !== n) {
    throw new InputError(n
      ? `Template "${templateName}" has ${n} blank${n === 1 ? '' : 's'}, so choose ${n} field${n === 1 ? '' : 's'} to fill ${n === 1 ? 'it' : 'them'} (you chose ${fields.length}).`
      : `Template "${templateName}" has no blanks, so choose no fields (you chose ${fields.length}).`);
  }
  return '';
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
  const rows = await db.query('SELECT * FROM welcome_templates ORDER BY is_default DESC, label, id');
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
    res.json({ templates: await listAll(), metaEnabled: metaEnabled(), fields: TEMPLATE_FIELDS });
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
    const warning = await checkTemplate(templateName, common.language, b.params || []);
    const id = await saveEntry(req, { ...common, templateName, params });
    await logActivity({ actorUserId: req.user.id, entityType: 'welcome_template', entityId: id, action: 'welcome_template.create', details: { label: common.label, templateName }, ipAddress: req.ip || '' });
    res.status(201).json({ id, templates: await listAll(), ...(warning ? { warning } : {}) });
  } catch (err) {
    fail(res, err);
  }
});

// Turns "Hello {{customer_name}}, ..." into Meta's numbered form "Hello {{1}}, ..." plus the field list.
function numberPlaceholders(body) {
  const params = [];
  const numbered = body.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (m, field) => {
    if (!TEMPLATE_FIELDS[field]) throw new InputError(`Unknown placeholder {{${field}}}`);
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
    if (!metaEnabled()) throw new InputError('New templates can\'t be sent to Meta yet: the WhatsApp Business account is not set up (WHATSAPP_WABA_ID and the access token). See Settings › Channels.', 400);
    const b = req.body || {};
    const common = readCommon(b);
    const body = text(b.body, 'Message', { max: 1024, required: true });
    const category = String(b.category || 'UTILITY').toUpperCase();
    if (!CATEGORIES.has(category)) throw new InputError('Category must be UTILITY or MARKETING');
    const { numbered, params } = numberPlaceholders(body);
    const templateName = templateNameFrom(common.label);

    const component = { type: 'BODY', text: numbered };
    if (params.length) component.example = { body_text: [params.map((p) => SAMPLE_VALUES[p] || 'Sample')] };
    const data = await whatsapp.createTemplate({ name: templateName, language: common.language, category, components: [component] });

    const id = await saveEntry(req, { ...common, templateName, params: params.join(',') });
    await logActivity({ actorUserId: req.user.id, entityType: 'welcome_template', entityId: id, action: 'welcome_template.create_at_meta', details: { label: common.label, templateName, status: data.status }, ipAddress: req.ip || '' });
    res.status(201).json({ id, metaStatus: data.status || 'PENDING', templates: await listAll() });
  } catch (err) {
    fail(res, err);
  }
});

router.put('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = safeId(req.params.id);
    const row = id ? await db.get('SELECT * FROM welcome_templates WHERE id = ?', [id]) : null;
    if (!row) return res.status(404).json({ error: 'Welcome message not found' });
    const b = req.body || {};
    const label = b.label !== undefined ? text(b.label, 'Name', { max: 120, required: true }) : row.label;
    const templateName = b.templateName !== undefined ? text(b.templateName, 'Meta template', { max: 512, required: true }) : row.template_name;
    const language = b.language !== undefined ? (text(b.language, 'Language', { max: 20 }) || 'en') : row.language;
    const params = b.params !== undefined ? checkParams(b.params) : row.params;
    // A changed template, language or field list must still be sendable (renaming alone isn't checked,
    // so a template that Meta is still reviewing can be renamed).
    let warning = '';
    if (templateName !== row.template_name || language !== row.language || params !== (row.params || '')) {
      warning = await checkTemplate(templateName, language, String(params || '').split(',').filter(Boolean));
    }
    await db.run(
      "UPDATE welcome_templates SET label = ?, template_name = ?, language = ?, params = ?, updated_at = ? WHERE id = ?",
      [label, templateName, language, params, new Date().toISOString().slice(0, 19).replace('T', ' '), id]
    );
    if (b.isDefault === true || b.isDefault === 'true') await settleDefault(id, true);
    await logActivity({ actorUserId: req.user.id, entityType: 'welcome_template', entityId: id, action: 'welcome_template.update', details: { label, templateName }, ipAddress: req.ip || '' });
    res.json({ templates: await listAll(), ...(warning ? { warning } : {}) });
  } catch (err) {
    fail(res, err);
  }
});

// Removes the entry from LISCO only; the template stays at Meta. Exhibitions that used it fall back
// to the default, and if the default itself is removed the oldest remaining entry takes over.
router.delete('/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = safeId(req.params.id);
    const row = id ? await db.get('SELECT * FROM welcome_templates WHERE id = ?', [id]) : null;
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

// Fetches templates from Meta again, so new ones and approval changes show up.
router.post('/refresh', requireAuth, requireAdmin, async (req, res) => {
  try {
    const count = await whatsapp.syncTemplates();
    res.json({ ok: true, count });
  } catch (err) {
    fail(res, err);
  }
});

module.exports = router;
module.exports.numberPlaceholders = numberPlaceholders;
