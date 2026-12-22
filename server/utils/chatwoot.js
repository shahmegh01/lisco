// LISCO <-> Chatwoot connector.
//
// Chatwoot owns every customer conversation (WhatsApp included). LISCO only:
//   1. creates the Chatwoot account, an automation user and one Chatwoot login per LISCO user
//      (admins become administrators, salespeople become agents) through the Platform API;
//   2. pushes each captured visitor to Chatwoot as a contact, with the exhibition details;
//   3. optionally starts a WhatsApp conversation with an approved template (the welcome message),
//      assigned to the salesperson who captured the visitor;
//   4. hands out one-time sign-in links so nobody needs a second password.
const crypto = require('node:crypto');
const db = require('../db');
const config = require('../config');

const REQUEST_TIMEOUT_MS = 15000;

// Fields an admin can map onto the {{1}}, {{2}}... variables of the welcome template.
const TEMPLATE_FIELDS = {
  customer_name: 'Visitor name',
  company_name: 'Your company name',
  visitor_company: 'Visitor company',
  exhibition_name: 'Exhibition name',
  salesperson_name: 'Salesperson name',
  enquiry_code: 'Enquiry ID',
  products: 'Products of interest',
};
const DEFAULT_TEMPLATE_PARAMS = ['customer_name', 'company_name', 'exhibition_name'];

// Contact attributes LISCO fills in; they are registered in Chatwoot so they show on the contact page.
const CONTACT_ATTRIBUTES = [
  { key: 'lisco_enquiry', name: 'LISCO enquiry ID' },
  { key: 'lisco_exhibition', name: 'Exhibition' },
  { key: 'lisco_products', name: 'Products of interest' },
  { key: 'lisco_salesperson', name: 'Captured by' },
  { key: 'lisco_designation', name: 'Designation' },
  { key: 'lisco_website', name: 'Website' },
];

class ChatwootError extends Error {
  constructor(message, status = 0, body = null) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

function isConfigured() {
  return Boolean(config.chatwoot.url && config.chatwoot.platformToken);
}

async function getSetting(key, fallback = '') {
  const row = await db.get('SELECT setting_value FROM app_settings WHERE setting_key = ?', [key]);
  return row ? row.setting_value : fallback;
}

async function setSetting(key, value) {
  const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const existing = await db.get('SELECT setting_key FROM app_settings WHERE setting_key = ?', [key]);
  if (existing) {
    await db.run('UPDATE app_settings SET setting_value = ?, updated_at = ? WHERE setting_key = ?', [String(value ?? ''), nowStr, key]);
  } else {
    await db.run('INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)', [key, String(value ?? ''), nowStr]);
  }
}

function describeError(body, status) {
  if (!body) return `Chatwoot answered ${status}`;
  if (typeof body === 'string') return body.slice(0, 300);
  const parts = [body.message, body.error, Array.isArray(body.errors) ? body.errors.join(', ') : body.errors]
    .filter((p) => p && typeof p === 'string');
  if (body.attributes && Array.isArray(body.attributes)) parts.push(body.attributes.join(', '));
  return parts.join(' - ') || `Chatwoot answered ${status}`;
}

async function request(method, path, { token, body } = {}) {
  const url = `${config.chatwoot.url.replace(/\/+$/, '')}${path}`;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        // Hyphenated: proxies (Caddy, nginx) drop header names that contain underscores.
        'api-access-token': token,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    const reason = err.name === 'TimeoutError' ? 'timed out' : err.message;
    throw new ChatwootError(`Could not reach Chatwoot at ${config.chatwoot.url} (${reason})`);
  }
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  if (!res.ok) throw new ChatwootError(describeError(parsed, res.status), res.status, parsed);
  return parsed;
}

// Sends a file (a quotation PDF) as a message attachment. Same auth as app().
async function appUpload(path, fields, file) {
  const [accountId, token] = await Promise.all([getSetting('chatwoot_account_id'), getSetting('chatwoot_api_token')]);
  if (!accountId || !token) throw new ChatwootError('Chatwoot is not connected yet. Open Integrations in the admin and click Connect.');
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
  form.append('attachments[]', new Blob([file.buffer], { type: file.type }), file.name);
  const url = `${config.chatwoot.url.replace(/\/+$/, '')}/api/v1/accounts/${accountId}${path}`;
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: { Accept: 'application/json', 'api-access-token': token }, body: form, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (err) {
    throw new ChatwootError(`Could not reach Chatwoot at ${config.chatwoot.url} (${err.name === 'TimeoutError' ? 'timed out' : err.message})`);
  }
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  if (!res.ok) throw new ChatwootError(describeError(parsed, res.status), res.status, parsed);
  return parsed;
}

const platform = (method, path, body) => request(method, `/platform/api/v1${path}`, { token: config.chatwoot.platformToken, body });

async function app(method, path, body) {
  const [accountId, token] = await Promise.all([getSetting('chatwoot_account_id'), getSetting('chatwoot_api_token')]);
  if (!accountId || !token) throw new ChatwootError('Chatwoot is not connected yet. Open Integrations in the admin and click Connect.');
  return request(method, `/api/v1/accounts/${accountId}${path}`, { token, body });
}

function randomPassword() {
  // Chatwoot wants upper, lower, digit and symbol. Nobody types it: sign-in is by one-time link.
  return `Lc${crypto.randomBytes(18).toString('base64url')}9!`;
}

function chatwootRole(user) {
  return user.role === 'admin' ? 'administrator' : 'agent';
}

// ---------------------------------------------------------------------------
// Provisioning: account, automation user, one login per LISCO user.
// ---------------------------------------------------------------------------

async function ensureAccount() {
  const existingId = await getSetting('chatwoot_account_id');
  if (existingId) {
    try {
      await platform('GET', `/accounts/${existingId}`);
      return Number(existingId);
    } catch (err) {
      if (err.status !== 404 && err.status !== 401) throw err;
    }
  }
  const companyName = await getSetting('company_name', config.companyName);
  const account = await platform('POST', '/accounts', { name: companyName || 'LISCO' });
  await setSetting('chatwoot_account_id', account.id);
  return Number(account.id);
}

async function ensureAutomationUser(accountId) {
  const userId = await getSetting('chatwoot_automation_user_id');
  if (userId) {
    try {
      const user = await platform('GET', `/users/${userId}`);
      await setSetting('chatwoot_api_token', user.access_token);
      await platform('POST', `/accounts/${accountId}/account_users`, { user_id: user.id, role: 'administrator' });
      return user;
    } catch (err) {
      if (err.status !== 404 && err.status !== 401) throw err;
    }
  }
  const companyName = await getSetting('company_name', config.companyName);
  const user = await platform('POST', '/users', {
    name: `${companyName || 'LISCO'} (automatic)`,
    email: `lisco-automation-${accountId}@lisco.local`,
    password: randomPassword(),
    custom_attributes: { lisco_role: 'automation' },
  });
  await platform('POST', `/accounts/${accountId}/account_users`, { user_id: user.id, role: 'administrator' });
  await setSetting('chatwoot_automation_user_id', user.id);
  await setSetting('chatwoot_api_token', user.access_token);
  return user;
}

// Creates or updates the Chatwoot login for one LISCO user. Inactive users lose access to the account.
async function syncUser(user, accountId = null) {
  const acct = accountId || Number(await getSetting('chatwoot_account_id'));
  if (!acct) throw new ChatwootError('Chatwoot is not connected yet.');

  let cwUserId = user.chatwoot_user_id ? Number(user.chatwoot_user_id) : null;
  if (cwUserId) {
    try {
      await platform('PATCH', `/users/${cwUserId}`, { name: user.name, display_name: user.name, email: user.email });
    } catch (err) {
      if (err.status !== 404 && err.status !== 401) throw err;
      cwUserId = null;
    }
  }
  if (!cwUserId) {
    const created = await platform('POST', '/users', {
      name: user.name,
      display_name: user.name,
      email: user.email,
      password: randomPassword(),
      custom_attributes: { lisco_user_id: user.id, lisco_username: user.username },
    });
    cwUserId = Number(created.id);
    await db.run('UPDATE users SET chatwoot_user_id = ? WHERE id = ?', [cwUserId, user.id]);
  }

  if (Number(user.is_active) === 1) {
    await platform('POST', `/accounts/${acct}/account_users`, { user_id: cwUserId, role: chatwootRole(user) });
  } else {
    await platform('DELETE', `/accounts/${acct}/account_users`, { user_id: cwUserId });
  }
  return cwUserId;
}

async function syncAllUsers(accountId = null) {
  const users = await db.query('SELECT id, name, email, username, role, is_active, chatwoot_user_id FROM users ORDER BY id');
  const results = [];
  for (const u of users) {
    try {
      const cwId = await syncUser(u, accountId);
      results.push({ id: u.id, name: u.name, role: u.role, chatwootUserId: cwId, ok: true });
    } catch (err) {
      results.push({ id: u.id, name: u.name, role: u.role, ok: false, error: err.message });
    }
  }
  try {
    await ensureInboxMembers();
  } catch {
    // Membership is retried on the next sync; the logins themselves are already in place.
  }
  return results;
}

// Chatwoot shows an agent only the inboxes they are a member of, so every active LISCO user
// joins the WhatsApp inbox; otherwise a salesperson could not see the chats assigned to them.
async function ensureInboxMembers() {
  const inboxId = Number(await getSetting('chatwoot_whatsapp_inbox_id'));
  if (!inboxId) return { added: 0 };
  const rows = await db.query('SELECT chatwoot_user_id FROM users WHERE is_active = 1 AND chatwoot_user_id IS NOT NULL');
  const userIds = rows.map((r) => Number(r.chatwoot_user_id)).filter((n) => Number.isInteger(n) && n > 0);
  if (!userIds.length) return { added: 0 };
  // "create" only adds the ones that are missing; members added by hand in Chatwoot stay.
  await app('POST', '/inbox_members', { inbox_id: inboxId, user_ids: userIds });
  return { added: userIds.length };
}

async function ensureContactAttributes() {
  let existing = [];
  try {
    existing = await app('GET', '/custom_attribute_definitions?attribute_model=1');
  } catch {
    existing = [];
  }
  const keys = new Set((Array.isArray(existing) ? existing : []).map((d) => d.attribute_key));
  for (const attr of CONTACT_ATTRIBUTES) {
    if (keys.has(attr.key)) continue;
    try {
      await app('POST', '/custom_attribute_definitions', {
        attribute_display_name: attr.name,
        attribute_key: attr.key,
        attribute_model: 'contact_attribute',
        attribute_display_type: 'text',
      });
    } catch {
      // A missing attribute definition only hides the value on the contact page; the data is still saved.
    }
  }
}

// Chatwoot tells LISCO when a message is delivered, read or fails, so the enquiry shows the truth.
async function ensureWebhook() {
  const base = config.chatwoot.webhookBase.replace(/\/+$/, '');
  if (!base) return { configured: false };
  const url = `${base}/api/chatwoot/webhook`;
  const res = await app('GET', '/webhooks');
  const list = res?.payload?.webhooks || res?.payload || [];
  let hook = (Array.isArray(list) ? list : []).find((w) => w.url === url);
  if (!hook) {
    const created = await app('POST', '/webhooks', { url, subscriptions: ['message_updated'] });
    hook = created?.payload?.webhook || created?.payload || created;
  }
  if (hook?.secret) await setSetting('chatwoot_webhook_secret', hook.secret);
  return { configured: true, url };
}

function verifyWebhook(rawBody, headers, secret) {
  if (!secret) return false;
  const ts = String(headers['x-chatwoot-timestamp'] || '');
  const sig = String(headers['x-chatwoot-signature'] || '');
  if (!/^\d+$/.test(ts) || !sig.startsWith('sha256=')) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false; // replay window
  const expected = crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  const a = Buffer.from(sig.slice(7), 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Only the welcome template LISCO started counts; later chat messages do not change the enquiry.
const DOC_STATUS = { sent: 'sent', delivered: 'delivered', read: 'read', failed: 'failed' };

// Delivery updates for quotations and proforma invoices, matched by Chatwoot message id.
async function handleDocumentStatus(payload) {
  const messageId = Number(payload.id);
  const status = DOC_STATUS[payload.status];
  if (!messageId || !status) return null;
  const docRow = await db.get('SELECT id, status FROM sales_documents WHERE chatwoot_message_id = ?', [messageId]);
  if (!docRow) return null;
  const order = ['created', 'failed', 'sent', 'delivered', 'read'];
  // Updates can arrive out of order: never move a document back from read to delivered.
  if (status !== 'failed' && order.indexOf(status) <= order.indexOf(docRow.status)) return { updated: docRow.id, status: docRow.status };
  const error = status === 'failed' ? String(payload.content_attributes?.external_error || 'WhatsApp did not deliver the document').slice(0, 500) : '';
  const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
  await db.run('UPDATE sales_documents SET status = ?, send_error = ?, updated_at = ? WHERE id = ?', [status, error, nowStr, docRow.id]);
  return { updated: docRow.id, status, document: true };
}

async function handleWebhook(payload) {
  if (!payload || payload.event !== 'message_updated' || payload.message_type !== 'outgoing') return { ignored: true };
  const docResult = await handleDocumentStatus(payload);
  if (docResult) return docResult;
  if (!payload.additional_attributes || !payload.additional_attributes.template_params) return { ignored: true };
  const conversationId = Number(payload.conversation?.display_id || payload.conversation?.id);
  if (!conversationId) return { ignored: true };
  const en = await db.get(
    "SELECT id FROM enquiries WHERE chatwoot_conversation_id = ? AND chatwoot_status IN ('welcome_sent', 'welcome_failed')",
    [conversationId]
  );
  if (!en) return { ignored: true };
  const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
  if (payload.status === 'failed') {
    const reason = payload.content_attributes?.external_error || 'WhatsApp did not deliver the welcome message';
    await markEnquiry(en.id, { chatwoot_status: 'welcome_failed', chatwoot_error: String(reason).slice(0, 500), chatwoot_synced_at: nowStr });
    return { updated: en.id, status: 'welcome_failed' };
  }
  if (['sent', 'delivered', 'read'].includes(payload.status)) {
    await markEnquiry(en.id, { chatwoot_status: 'welcome_sent', chatwoot_error: payload.status === 'sent' ? '' : `WhatsApp: ${payload.status}`, chatwoot_synced_at: nowStr });
    return { updated: en.id, status: 'welcome_sent' };
  }
  return { ignored: true };
}

// One click in the admin: create everything that is missing and bring every user across.
async function connect() {
  if (!isConfigured()) {
    throw new ChatwootError('Set CHATWOOT_URL and CHATWOOT_PLATFORM_TOKEN in .env and restart LISCO first.');
  }
  const accountId = await ensureAccount();
  await ensureAutomationUser(accountId);
  await ensureContactAttributes();
  let webhook = { configured: false };
  try {
    webhook = await ensureWebhook();
  } catch (err) {
    webhook = { configured: false, error: err.message };
  }
  const users = await syncAllUsers(accountId);
  await setSetting('chatwoot_connected_at', new Date().toISOString());
  return { accountId, users, webhook };
}

// ---------------------------------------------------------------------------
// Links the browser opens.
// ---------------------------------------------------------------------------

function isLocalHost(hostname) {
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(String(hostname || '').toLowerCase());
}

// A page opened on this computer gets the local Chatwoot address; anything else gets the public one.
function browserBaseUrl(req) {
  const local = config.chatwoot.url.replace(/\/+$/, '');
  const pub = (config.chatwoot.publicUrl || local).replace(/\/+$/, '');
  if (req && isLocalHost(req.hostname)) {
    try {
      if (isLocalHost(new URL(local).hostname)) return local;
    } catch {
      // fall through
    }
  }
  return pub;
}

function rebase(url, base) {
  try {
    const u = new URL(url);
    const b = new URL(base);
    return `${b.origin}${b.pathname.replace(/\/+$/, '')}${u.pathname}${u.search}${u.hash}`;
  } catch {
    return url;
  }
}

async function signInLink(user, req, redirectPath = '') {
  let cwUserId = user.chatwoot_user_id ? Number(user.chatwoot_user_id) : null;
  if (!cwUserId) cwUserId = await syncUser(user);
  const { url } = await platform('GET', `/users/${cwUserId}/login`);
  const base = browserBaseUrl(req);
  const link = rebase(url, base);
  return { url: link, baseUrl: base, redirectPath };
}

async function linksFor(row, req) {
  const accountId = await getSetting('chatwoot_account_id');
  if (!accountId) return null;
  const base = browserBaseUrl(req);
  return {
    contactUrl: row.chatwoot_contact_id ? `${base}/app/accounts/${accountId}/contacts/${row.chatwoot_contact_id}` : null,
    conversationUrl: row.chatwoot_conversation_id ? `${base}/app/accounts/${accountId}/conversations/${row.chatwoot_conversation_id}` : null,
  };
}

// ---------------------------------------------------------------------------
// Visitors -> contacts, and the WhatsApp welcome message.
// ---------------------------------------------------------------------------

function toE164(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) digits = `91${digits}`;
  if (digits.length < 8 || digits.length > 15) return '';
  return `+${digits}`;
}

function labelFor(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
}

async function loadEnquiry(enquiryId) {
  const en = await db.get(
    `SELECT en.*, u.name AS salesperson_name, u.chatwoot_user_id AS salesperson_chatwoot_id,
            u.id AS salesperson_user_id, u.email AS salesperson_email, u.username AS salesperson_username,
            u.role AS salesperson_role, u.is_active AS salesperson_active,
            ex.name AS exhibition_name, ex.code AS exhibition_code, ex.welcome_template_id AS exhibition_welcome_template_id
     FROM enquiries en
     JOIN users u ON u.id = en.salesperson_id
     JOIN exhibitions ex ON ex.id = en.exhibition_id
     WHERE en.id = ?`,
    [enquiryId]
  );
  if (!en) return null;
  const lines = await db.query(
    `SELECT COALESCE(NULLIF(ep.product_name, ''), p.name) AS product_name, ep.quantity
     FROM enquiry_products ep LEFT JOIN products p ON p.id = ep.product_id
     WHERE ep.enquiry_id = ? ORDER BY ep.id`,
    [enquiryId]
  );
  en.products_text = lines.map((l) => l.product_name).filter(Boolean).join(', ');
  return en;
}

function contactPayload(en) {
  const phone = toE164(en.whatsapp_number || en.mobile);
  const payload = {
    name: en.contact_name || en.company_name || 'Exhibition visitor',
    additional_attributes: {
      company_name: en.company_name || '',
      city: en.city || '',
      country: en.country || '',
      description: en.notes ? String(en.notes).slice(0, 500) : '',
    },
    custom_attributes: {
      lisco_enquiry: en.enquiry_code,
      lisco_exhibition: en.exhibition_name,
      lisco_products: en.products_text || '',
      lisco_salesperson: en.salesperson_name,
      lisco_designation: en.designation || '',
      lisco_website: en.website || '',
    },
  };
  if (phone) payload.phone_number = phone;
  if (en.email) payload.email = String(en.email).trim().toLowerCase();
  return payload;
}

async function findContact(payload) {
  for (const q of [payload.phone_number, payload.email]) {
    if (!q) continue;
    const res = await app('GET', `/contacts/search?q=${encodeURIComponent(q)}`);
    const list = res?.payload || [];
    const hit = list.find((c) => (payload.phone_number && c.phone_number === payload.phone_number)
      || (payload.email && String(c.email || '').toLowerCase() === payload.email));
    if (hit) return hit;
  }
  return null;
}

// One visitor can be captured by several salespeople (or at several exhibitions). They share one
// Chatwoot contact, so its LISCO fields list every enquiry and salesperson instead of the newest
// enquiry overwriting the others. Each enquiry still has its own conversation and assignee.
async function sharedContactAttributes(contactId, en) {
  const rows = await db.query(
    `SELECT en.enquiry_code, u.name AS salesperson_name, ex.name AS exhibition_name
     FROM enquiries en
     JOIN users u ON u.id = en.salesperson_id
     JOIN exhibitions ex ON ex.id = en.exhibition_id
     WHERE en.chatwoot_contact_id = ? AND en.id <> ?
     ORDER BY en.id`,
    [contactId, en.id]
  );
  if (!rows.length) return null;
  const join = (vals) => Array.from(new Set(vals.filter(Boolean))).join(', ').slice(0, 255);
  return {
    lisco_enquiry: join([...rows.map((r) => r.enquiry_code), en.enquiry_code]),
    lisco_salesperson: join([...rows.map((r) => r.salesperson_name), en.salesperson_name]),
    lisco_exhibition: join([...rows.map((r) => r.exhibition_name), en.exhibition_name]),
  };
}

async function putContact(contactId, en, payload) {
  const shared = await sharedContactAttributes(contactId, en);
  const body = shared
    ? { ...payload, custom_attributes: { ...payload.custom_attributes, ...shared } }
    : payload;
  await app('PUT', `/contacts/${contactId}`, body);
}

async function upsertContact(en) {
  const payload = contactPayload(en);
  let contactId = en.chatwoot_contact_id ? Number(en.chatwoot_contact_id) : null;

  if (contactId) {
    try {
      await putContact(contactId, en, payload);
      return contactId;
    } catch (err) {
      if (err.status !== 404) throw err;
      contactId = null;
    }
  }

  const existing = await findContact(payload);
  if (existing) {
    await putContact(Number(existing.id), en, payload);
    return Number(existing.id);
  }

  const created = await app('POST', '/contacts', payload);
  const contact = created?.payload?.contact || created?.payload || created;
  return Number(contact.id);
}

async function labelContact(contactId, en) {
  const labels = ['lisco', labelFor(en.exhibition_code || en.exhibition_name)].filter(Boolean);
  try {
    const current = await app('GET', `/contacts/${contactId}/labels`);
    const merged = Array.from(new Set([...(current?.payload || []), ...labels]));
    await app('POST', `/contacts/${contactId}/labels`, { labels: merged });
  } catch {
    // Labels are a convenience for filtering in Chatwoot; a failure must not fail the sync.
  }
}

async function welcomeSettings() {
  const [inboxId, templateName, language, autoSend, paramsRaw] = await Promise.all([
    getSetting('chatwoot_whatsapp_inbox_id'),
    getSetting('chatwoot_welcome_template'),
    getSetting('chatwoot_welcome_language', 'en'),
    getSetting('chatwoot_auto_send', 'true'),
    getSetting('chatwoot_welcome_params', DEFAULT_TEMPLATE_PARAMS.join(',')),
  ]);
  const params = String(paramsRaw || '').split(',').map((s) => s.trim()).filter((s) => TEMPLATE_FIELDS[s]);
  return { inboxId: inboxId ? Number(inboxId) : null, templateName, language: language || 'en', autoSend: autoSend === 'true', params };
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

function templateBodyText(template) {
  const body = (template?.components || []).find((c) => String(c.type).toUpperCase() === 'BODY');
  return body?.text || '';
}

function renderTemplateText(text, values) {
  return String(text || '').replace(/\{\{\s*(\d+)\s*\}\}/g, (m, n) => (values[n] !== undefined ? values[n] : m));
}

async function getInbox(inboxId) {
  return app('GET', `/inboxes/${inboxId}`);
}

function parseParams(raw) {
  return String(raw || '').split(',').map((x) => x.trim()).filter((x) => TEMPLATE_FIELDS[x]);
}

// Which welcome message a visitor gets: the one chosen for their exhibition, else the default entry
// of the welcome-message library, else the single template set before the library existed.
async function resolveWelcomeTemplate(en, settings) {
  let row = null;
  if (en.exhibition_welcome_template_id) {
    row = await db.get('SELECT * FROM welcome_templates WHERE id = ?', [en.exhibition_welcome_template_id]);
  }
  if (!row) row = await db.get('SELECT * FROM welcome_templates WHERE is_default = 1 ORDER BY id LIMIT 1');
  if (row) return { name: row.template_name, language: row.language || 'en', params: parseParams(row.params), label: row.label };
  if (!settings.templateName) return null;
  return { name: settings.templateName, language: settings.language, params: settings.params, label: settings.templateName };
}

async function sendWelcome(en, contactId) {
  const settings = await welcomeSettings();
  if (!settings.autoSend) return { sent: false, reason: 'Automatic welcome message is switched off' };
  const chosen = await resolveWelcomeTemplate(en, settings);
  if (!settings.inboxId || !chosen) return { sent: false, reason: 'No WhatsApp inbox or welcome message chosen in Integrations' };
  if (!Number(en.whatsapp_consent)) return { sent: false, reason: 'Visitor did not agree to WhatsApp messages' };
  if (!toE164(en.whatsapp_number || en.mobile)) return { sent: false, reason: 'No valid WhatsApp number' };

  const inbox = await getInbox(settings.inboxId);
  const templates = Array.isArray(inbox?.message_templates) ? inbox.message_templates : [];
  const template = templates.find((t) => t.name === chosen.name
    && String(t.language || '').toLowerCase() === chosen.language.toLowerCase());
  if (!template) {
    throw new ChatwootError(`Template "${chosen.name}" (${chosen.language}) is not in the WhatsApp inbox. Click "Refresh from Meta" in Integrations.`);
  }
  if (String(template.status || '').toLowerCase() !== 'approved') {
    throw new ChatwootError(`Template "${chosen.name}" is ${String(template.status || 'not approved').toLowerCase()} at Meta, so WhatsApp will not send it yet.`);
  }

  const companyName = await getSetting('company_name', config.companyName);
  const values = {};
  chosen.params.forEach((field, i) => { values[String(i + 1)] = templateValue(field, en, companyName); });

  const conversation = await app('POST', '/conversations', {
    inbox_id: settings.inboxId,
    contact_id: contactId,
    assignee_id: en.salesperson_chatwoot_id ? Number(en.salesperson_chatwoot_id) : undefined,
    status: 'open',
    custom_attributes: { lisco_enquiry: en.enquiry_code, lisco_salesperson: en.salesperson_name || '' },
    message: {
      content: renderTemplateText(templateBodyText(template), values) || `Template: ${template.name}`,
      template_params: {
        name: template.name,
        category: template.category,
        language: template.language,
        processed_params: { body: values },
      },
    },
  });
  return { sent: true, conversationId: Number(conversation.id) };
}

// Sends a quotation or proforma PDF to the visitor on WhatsApp, in that enquiry's own conversation.
// Inside WhatsApp's 24-hour reply window the PDF goes as a plain attachment. Outside it, WhatsApp
// only allows an approved template, whose PDF header WhatsApp downloads from `publicUrl`.
async function sendDocument({ enquiryId, file, caption, template, publicUrl }) {
  if (!isConfigured() || !(await getSetting('chatwoot_api_token'))) throw new ChatwootError('Chatwoot is not connected. Open Integrations in the admin and click Connect.');
  const inboxId = Number(await getSetting('chatwoot_whatsapp_inbox_id')) || null;
  if (!inboxId) throw new ChatwootError('Choose the WhatsApp inbox in Integrations first.');

  let en = await loadEnquiry(enquiryId);
  if (!en) throw new ChatwootError('Enquiry not found', 404);
  if (!toE164(en.whatsapp_number || en.mobile)) throw new ChatwootError('This visitor has no valid WhatsApp number.');
  if (!en.chatwoot_contact_id) {
    await syncEnquiry(enquiryId, { sendWelcomeMessage: false });
    en = await loadEnquiry(enquiryId);
    if (!en.chatwoot_contact_id) throw new ChatwootError(en.chatwoot_error || 'Could not add the visitor to Chatwoot.');
  }

  let conversation = null;
  if (en.chatwoot_conversation_id) {
    try {
      conversation = await app('GET', `/conversations/${en.chatwoot_conversation_id}`);
    } catch (err) {
      if (err.status !== 404) throw err;
    }
  }

  if (conversation && conversation.can_reply) {
    const msg = await appUpload(`/conversations/${conversation.id}/messages`, { content: caption, message_type: 'outgoing', private: 'false' }, file);
    return { conversationId: Number(conversation.id), messageId: Number(msg.id), via: 'attachment' };
  }

  if (!template.name) throw new ChatwootError('No WhatsApp template is set for this document type. Set it in Billing settings.');
  const inbox = await getInbox(inboxId);
  const templates = Array.isArray(inbox?.message_templates) ? inbox.message_templates : [];
  const tpl = templates.find((t) => t.name === template.name && String(t.language || '').toLowerCase() === String(template.language || 'en').toLowerCase());
  if (!tpl) throw new ChatwootError(`Template "${template.name}" (${template.language}) is not in the WhatsApp inbox yet. Create it at Meta, then sync templates in Chatwoot.`);
  if (String(tpl.status || '').toLowerCase() !== 'approved') {
    throw new ChatwootError(`Template "${template.name}" is ${String(tpl.status || 'not approved').toLowerCase()} at Meta. Until it is approved, the PDF can only be sent after the visitor messages you (WhatsApp's 24-hour window).`);
  }
  if (!publicUrl) throw new ChatwootError('LISCO has no public address (PUBLIC_BASE_URL), so WhatsApp cannot download the PDF. Download it and share it, or set PUBLIC_BASE_URL.');

  const message = {
    content: renderTemplateText(templateBodyText(tpl), template.params) || caption,
    template_params: {
      name: tpl.name,
      category: tpl.category,
      language: tpl.language,
      processed_params: {
        body: template.params,
        header: { media_url: publicUrl, media_type: 'document', media_name: file.name },
      },
    },
  };

  if (conversation) {
    const msg = await app('POST', `/conversations/${conversation.id}/messages`, { ...message, message_type: 'outgoing' });
    return { conversationId: Number(conversation.id), messageId: Number(msg.id), via: 'template' };
  }

  const created = await app('POST', '/conversations', {
    inbox_id: inboxId,
    contact_id: Number(en.chatwoot_contact_id),
    assignee_id: en.salesperson_chatwoot_id ? Number(en.salesperson_chatwoot_id) : undefined,
    status: 'open',
    custom_attributes: { lisco_enquiry: en.enquiry_code, lisco_salesperson: en.salesperson_name || '' },
    message,
  });
  const conversationId = Number(created.id);
  await markEnquiry(enquiryId, { chatwoot_conversation_id: conversationId });
  // The conversation's first message is the template we just sent.
  let messageId = null;
  try {
    const msgs = await app('GET', `/conversations/${conversationId}/messages`);
    const list = Array.isArray(msgs?.payload) ? msgs.payload : [];
    const outgoing = list.filter((m) => m.message_type === 1 || m.message_type === 'outgoing');
    messageId = outgoing.length ? Number(outgoing[outgoing.length - 1].id) : null;
  } catch {
    messageId = null;
  }
  return { conversationId, messageId, via: 'template' };
}

async function markEnquiry(enquiryId, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  await db.run(
    `UPDATE enquiries SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`,
    [...keys.map((k) => fields[k]), enquiryId]
  );
}

// Brings one enquiry into Chatwoot. Never throws: the outcome is stored on the enquiry.
// `sendWelcomeMessage` is true only for a newly captured visitor (or a manual retry of one).
async function syncEnquiry(enquiryId, { sendWelcomeMessage = false } = {}) {
  const nowStr = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
  if (!isConfigured() || !(await getSetting('chatwoot_api_token'))) {
    await markEnquiry(enquiryId, { chatwoot_status: 'not_connected', chatwoot_error: 'Chatwoot is not connected' });
    return { status: 'not_connected' };
  }
  const en = await loadEnquiry(enquiryId);
  if (!en) return { status: 'missing' };

  let contactId = null;
  try {
    if (!en.salesperson_chatwoot_id) {
      try {
        en.salesperson_chatwoot_id = await syncUser({
          id: en.salesperson_user_id, name: en.salesperson_name, email: en.salesperson_email,
          username: en.salesperson_username, role: en.salesperson_role, is_active: en.salesperson_active,
        });
      } catch {
        en.salesperson_chatwoot_id = null; // the conversation is then left unassigned
      }
    }
    contactId = await upsertContact(en);
    await labelContact(contactId, en);
    // A visitor who already got the welcome message keeps that status when their details are re-synced.
    const syncedStatus = en.chatwoot_conversation_id ? 'welcome_sent' : 'contact_synced';
    await markEnquiry(enquiryId, { chatwoot_contact_id: contactId, chatwoot_status: syncedStatus, chatwoot_error: '', chatwoot_synced_at: nowStr() });

    if (!sendWelcomeMessage || en.chatwoot_conversation_id) {
      return { status: syncedStatus, contactId };
    }

    const welcome = await sendWelcome(en, contactId);
    if (welcome.sent) {
      await markEnquiry(enquiryId, { chatwoot_conversation_id: welcome.conversationId, chatwoot_status: 'welcome_sent', chatwoot_error: '', chatwoot_synced_at: nowStr() });
      return { status: 'welcome_sent', contactId, conversationId: welcome.conversationId };
    }
    // Not an error: the welcome was not due (switched off, no consent, nothing configured).
    await markEnquiry(enquiryId, { chatwoot_error: welcome.reason });
    return { status: 'contact_synced', contactId, note: welcome.reason };
  } catch (err) {
    // The contact may already be in Chatwoot; then only the welcome message needs another try.
    await markEnquiry(enquiryId, {
      chatwoot_status: contactId ? 'welcome_failed' : 'failed',
      chatwoot_error: String(err.message || err).slice(0, 500),
      chatwoot_synced_at: nowStr(),
    });
    return { status: contactId ? 'welcome_failed' : 'failed', contactId, error: err.message };
  }
}

// Keeps a user's Chatwoot login in step after it changes in LISCO. Silent when Chatwoot is not connected.
function queueUserSync(userId) {
  setImmediate(async () => {
    try {
      if (!isConfigured() || !(await getSetting('chatwoot_account_id'))) return;
      const user = await db.get('SELECT id, name, email, username, role, is_active, chatwoot_user_id FROM users WHERE id = ?', [userId]);
      if (user) {
        await syncUser(user);
        await ensureInboxMembers();
      }
    } catch {
      // The next "Sync users" in Integrations repairs it.
    }
  });
}

// Runs the sync after the HTTP answer has gone out, so a slow Chatwoot never slows the stall.
function queueEnquirySync(enquiryId, options) {
  setImmediate(() => {
    syncEnquiry(enquiryId, options).catch(() => {});
  });
}

async function status(req) {
  const [accountId, token, connectedAt, settings] = await Promise.all([
    getSetting('chatwoot_account_id'),
    getSetting('chatwoot_api_token'),
    getSetting('chatwoot_connected_at'),
    welcomeSettings(),
  ]);
  const out = {
    configured: isConfigured(),
    connected: Boolean(accountId && token),
    accountId: accountId ? Number(accountId) : null,
    connectedAt: connectedAt || null,
    baseUrl: isConfigured() ? browserBaseUrl(req) : null,
    reachable: false,
    version: null,
    welcome: settings,
    templateFields: TEMPLATE_FIELDS,
  };
  if (out.configured) {
    try {
      const info = await request('GET', '/api', {});
      out.reachable = true;
      out.version = info?.version || null;
    } catch (err) {
      out.error = err.message;
    }
  }
  return out;
}

// Asks Chatwoot to fetch the inbox's templates from Meta again (new ones, and approval changes).
async function syncTemplates(inboxId) {
  await app('POST', `/inboxes/${inboxId}/sync_templates`);
}

async function listInboxes() {
  const res = await app('GET', '/inboxes');
  const list = res?.payload || [];
  return list.map((ib) => ({
    id: ib.id,
    name: ib.name,
    channelType: ib.channel_type,
    phoneNumber: ib.phone_number || null,
    isWhatsApp: ib.channel_type === 'Channel::Whatsapp',
    templates: (Array.isArray(ib.message_templates) ? ib.message_templates : []).map((t) => ({
      name: t.name,
      language: t.language,
      status: t.status,
      category: t.category,
      body: templateBodyText(t),
      variableCount: (templateBodyText(t).match(/\{\{\s*\d+\s*\}\}/g) || []).length,
    })),
  }));
}

module.exports = {
  ensureInboxMembers,
  ChatwootError,
  TEMPLATE_FIELDS,
  sendDocument,
  DEFAULT_TEMPLATE_PARAMS,
  isConfigured,
  getSetting,
  setSetting,
  connect,
  syncUser,
  syncAllUsers,
  signInLink,
  linksFor,
  browserBaseUrl,
  syncEnquiry,
  queueEnquirySync,
  queueUserSync,
  verifyWebhook,
  handleWebhook,
  status,
  listInboxes,
  syncTemplates,
  welcomeSettings,
  templateValue,
  toE164,
  renderTemplateText,
};
