// Welcome messages for a newly captured visitor: a WhatsApp template and/or an email, each chosen
// per exhibition (or the default), filled in with the visitor's details, sent from the visitor's
// conversation so replies land with the salesperson who captured them.
const db = require('../db');
const config = require('../config');
const inbox = require('./inbox');
const whatsapp = require('./whatsapp');
const email = require('./email');
const outbox = require('./outbox');

// Visitor details a template can use, as {{field}} in emails and mapped onto {{1}}, {{2}} in WhatsApp.
const TEMPLATE_FIELDS = {
  customer_name: 'Visitor name',
  company_name: 'Your company name',
  visitor_company: 'Visitor company',
  exhibition_name: 'Exhibition name',
  salesperson_name: 'Salesperson name',
  enquiry_code: 'Enquiry ID',
  products: 'Products of interest',
};

async function getSetting(key, fallback = '') {
  const row = await db.get('SELECT setting_value FROM app_settings WHERE setting_key = ?', [key]);
  return row ? row.setting_value : fallback;
}

async function setSetting(key, value) {
  const existing = await db.get('SELECT setting_key FROM app_settings WHERE setting_key = ?', [key]);
  if (existing) await db.run('UPDATE app_settings SET setting_value = ?, updated_at = ? WHERE setting_key = ?', [String(value ?? ''), inbox.nowStr(), key]);
  else await db.run('INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)', [key, String(value ?? ''), inbox.nowStr()]);
}

async function loadEnquiry(enquiryId) {
  const en = await db.get(
    `SELECT en.*, u.name AS salesperson_name, ex.name AS exhibition_name, ex.code AS exhibition_code,
            ex.welcome_template_id AS exhibition_welcome_template_id, ex.email_template_id AS exhibition_email_template_id,
            ex.wa_welcome_enabled AS exhibition_wa_welcome_enabled, ex.email_welcome_enabled AS exhibition_email_welcome_enabled
     FROM enquiries en
     JOIN users u ON u.id = en.salesperson_id
     JOIN exhibitions ex ON ex.id = en.exhibition_id
     WHERE en.id = ?`,
    [enquiryId]
  );
  if (!en) return null;
  const lines = await db.query(
    `SELECT COALESCE(NULLIF(ep.product_name, ''), p.name) AS product_name
     FROM enquiry_products ep LEFT JOIN products p ON p.id = ep.product_id
     WHERE ep.enquiry_id = ? ORDER BY ep.id`,
    [enquiryId]
  );
  en.products_text = lines.map((l) => l.product_name).filter(Boolean).join(', ');
  return en;
}

function templateValue(field, en, companyName) {
  switch (field) {
    case 'customer_name': return en.contact_name || 'there';
    case 'company_name': return companyName;
    case 'visitor_company': return en.company_name || '';
    case 'exhibition_name': return en.exhibition_name || '';
    case 'salesperson_name': return en.salesperson_name || '';
    case 'enquiry_code': return en.enquiry_code || '';
    case 'products': return en.products_text || 'our products';
    default: return '';
  }
}

function fillFields(text, en, companyName) {
  return String(text || '').replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (m, field) => (TEMPLATE_FIELDS[field] ? templateValue(field, en, companyName) : m));
}

function parseParams(raw) {
  return String(raw || '').split(',').map((x) => x.trim()).filter((x) => TEMPLATE_FIELDS[x]);
}

async function resolveWhatsAppTemplate(en) {
  let row = null;
  if (en.exhibition_welcome_template_id) row = await db.get('SELECT * FROM welcome_templates WHERE id = ?', [en.exhibition_welcome_template_id]);
  if (!row) row = await db.get('SELECT * FROM welcome_templates WHERE is_default = 1 ORDER BY id LIMIT 1');
  if (!row) return null;
  return { name: row.template_name, language: row.language || 'en', params: parseParams(row.params), label: row.label };
}

async function resolveEmailTemplate(en) {
  let row = null;
  if (en.exhibition_email_template_id) row = await db.get('SELECT * FROM email_templates WHERE id = ?', [en.exhibition_email_template_id]);
  if (!row) row = await db.get('SELECT * FROM email_templates WHERE is_default = 1 ORDER BY id LIMIT 1');
  return row || null;
}

function visitorLabel(en) {
  const who = en.contact_name || en.company_name || en.mobile || en.email || 'a visitor';
  return en.contact_name && en.company_name ? `${en.contact_name} (${en.company_name})` : who;
}

// A welcome that could not be sent is worth an admin's attention (a visitor that was skipped on
// purpose, for example without consent, is not).
async function alertFailed(en, channel, error) {
  try {
    const what = channel === 'email' ? 'Welcome email' : 'Welcome WhatsApp';
    const why = String(error || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    await inbox.notifyAdmins('welcome_failed', `${what} to ${visitorLabel(en)} could not be sent${why ? `: ${why}` : ''}`, `/admin/enquiries?enquiry=${en.id}`);
  } catch (err) {
    console.error('[welcome] alert', err);
  }
}

async function mark(enquiryId, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  await db.run(`UPDATE enquiries SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => fields[k]), enquiryId]);
}

async function sendWhatsAppWelcome(en, companyName, { force = false } = {}) {
  if (!force && Number(en.exhibition_wa_welcome_enabled ?? 1) === 0) return mark(en.id, { wa_status: 'skipped', wa_error: 'WhatsApp welcome is switched off for this exhibition' });
  if (!Number(en.whatsapp_consent)) return mark(en.id, { wa_status: 'skipped', wa_error: 'Visitor did not agree to be contacted' });
  if (!inbox.normalizePhone(en.whatsapp_number || en.mobile)) return mark(en.id, { wa_status: 'skipped', wa_error: 'No valid WhatsApp number' });
  if (!whatsapp.isConfigured()) return mark(en.id, { wa_status: 'skipped', wa_error: 'WhatsApp is not set up' });
  const chosen = await resolveWhatsAppTemplate(en);
  if (!chosen) return mark(en.id, { wa_status: 'skipped', wa_error: 'No WhatsApp welcome message chosen' });
  try {
    const conv = await inbox.conversationForEnquiry(en.id, 'whatsapp');
    const values = chosen.params.map((f) => templateValue(f, en, companyName));
    const res = await outbox.sendTemplate(null, conv, { name: chosen.name, language: chosen.language, params: values });
    await mark(en.id, { wa_status: res.sent ? 'sent' : 'failed', wa_error: res.sent ? '' : String(res.error || '').slice(0, 500), wa_message_id: res.id });
    if (!res.sent) await alertFailed(en, 'whatsapp', res.error);
  } catch (err) {
    if (!outbox.channelError(err)) console.error('[welcome] whatsapp', err);
    await mark(en.id, { wa_status: 'failed', wa_error: String(err.message || err).slice(0, 500) });
    await alertFailed(en, 'whatsapp', err.message || err);
  }
}

async function sendEmailWelcome(en, companyName, { force = false } = {}) {
  if (!force && Number(en.exhibition_email_welcome_enabled ?? 1) === 0) return mark(en.id, { email_status: 'skipped', email_error: 'Welcome email is switched off for this exhibition' });
  if (!Number(en.whatsapp_consent)) return mark(en.id, { email_status: 'skipped', email_error: 'Visitor did not agree to be contacted' });
  if (!inbox.normalizeEmail(en.email)) return mark(en.id, { email_status: 'skipped', email_error: 'No valid email address' });
  if (!email.canSend()) return mark(en.id, { email_status: 'skipped', email_error: 'Email is not set up' });
  const tpl = await resolveEmailTemplate(en);
  if (!tpl) return mark(en.id, { email_status: 'skipped', email_error: 'No welcome email chosen' });
  try {
    const conv = await inbox.conversationForEnquiry(en.id, 'email');
    const subject = fillFields(tpl.subject, en, companyName).slice(0, 300);
    if (!conv.subject) await db.run('UPDATE conversations SET subject = ? WHERE id = ?', [subject, conv.id]);
    const res = await outbox.sendSystemEmail(conv, { subject, text: fillFields(tpl.body, en, companyName), userId: en.salesperson_id });
    await mark(en.id, { email_status: res.sent ? 'sent' : 'failed', email_error: res.sent ? '' : String(res.error || '').slice(0, 500), email_message_id: res.id });
    if (!res.sent) await alertFailed(en, 'email', res.error);
  } catch (err) {
    if (!outbox.channelError(err)) console.error('[welcome] email', err);
    await mark(en.id, { email_status: 'failed', email_error: String(err.message || err).slice(0, 500) });
    await alertFailed(en, 'email', err.message || err);
  }
}

// `channels`: which welcomes to send now. A visitor already welcomed on a channel is not welcomed again.
async function sendWelcome(enquiryId, { channels = ['whatsapp', 'email'], force = false } = {}) {
  const en = await loadEnquiry(enquiryId);
  if (!en) return null;
  const companyName = await getSetting('company_name', config.companyName);
  const done = ['sent', 'delivered', 'read'];
  if (channels.includes('whatsapp') && !done.includes(en.wa_status)) await sendWhatsAppWelcome(en, companyName, { force });
  if (channels.includes('email') && !done.includes(en.email_status)) await sendEmailWelcome(en, companyName, { force });
  return db.get('SELECT wa_status, wa_error, email_status, email_error FROM enquiries WHERE id = ?', [enquiryId]);
}

// Runs after the HTTP answer has gone out, so a slow WhatsApp or mail server never holds up the stall.
function queueWelcome(enquiryId) {
  setImmediate(() => {
    sendWelcome(enquiryId).catch((err) => console.error('[welcome]', err));
  });
}

// What a screen shows about an enquiry's welcome messages.
function welcomeView(row) {
  return {
    whatsapp: { status: row.wa_status || 'not_sent', error: row.wa_error || '' },
    email: { status: row.email_status || 'not_sent', error: row.email_error || '' },
  };
}

module.exports = {
  TEMPLATE_FIELDS,
  getSetting,
  setSetting,
  loadEnquiry,
  templateValue,
  fillFields,
  parseParams,
  sendWelcome,
  queueWelcome,
  welcomeView,
};
