// WhatsApp Cloud API (Meta), used directly. Sends text, templates and files; receives messages
// and delivery updates through Meta's webhook; keeps a copy of the account's message templates.
const crypto = require('node:crypto');
const db = require('../db');
const config = require('../config');
const inbox = require('./inbox');

// How long to wait for Meta (tests may set config.whatsapp.timeoutMs to wait less).
const TIMEOUT_MS = 20000;
const timeoutMs = () => Number(config.whatsapp.timeoutMs) || TIMEOUT_MS;

class WhatsAppError extends Error {
  constructor(message, status = 502, code = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function isConfigured() {
  return Boolean(config.whatsapp.phoneNumberId && config.whatsapp.accessToken);
}

function canManageTemplates() {
  return Boolean(config.whatsapp.wabaId && config.whatsapp.accessToken);
}

function base() {
  return `${config.whatsapp.graphUrl}/${config.whatsapp.apiVersion}`;
}

// Meta's error object, in words a person can act on: its title, message and details, each said
// once ("(#131030) " code prefixes dropped, a part that only repeats another left out), then the
// code for support, e.g. "Recipient phone number not in allowed list: Add recipient phone number
// to recipient list and try again. (code 131030)". Never an empty reason.
function describeMetaError(err, status) {
  const fallback = status ? `WhatsApp refused the request without saying why (error ${status})` : 'WhatsApp did not say why';
  if (!err || typeof err !== 'object') return fallback;
  const clean = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '')
    .replace(/^\s*\(#\d+\)\s*/, '').replace(/\s+/g, ' ').trim();
  // A part's words, padded so "error" is found in "an error here" but not in "terror".
  const words = (s) => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
  const parts = [];
  for (const raw of [err.error_user_title, err.error_user_msg, err.title, err.message, err.error_data?.details]) {
    const s = clean(raw);
    const w = s ? words(s) : '';
    if (!w.trim()) continue;
    // Keep the fuller of two parts when one only repeats the other.
    if (parts.some((p) => words(p).includes(w))) continue;
    for (let i = parts.length - 1; i >= 0; i -= 1) if (w.includes(words(parts[i]))) parts.splice(i, 1);
    parts.push(s);
  }
  const code = clean(err.code);
  const text = parts.map((p, i) => (i < parts.length - 1 ? p.replace(/[.:;\s]+$/, '') : p)).join(': ');
  return `${text || fallback}${code ? ` (code ${code})` : ''}`;
}

// What people are told when WhatsApp could not be reached at all (no answer, or too late). The
// low-level reason goes to the server log only.
const UNREACHABLE = 'Could not reach WhatsApp. Check the internet connection and try again.';
const TOO_SLOW = 'WhatsApp took too long to answer. Try again.';

const timedOut = (err) => Boolean(err) && (err.name === 'TimeoutError' || err.name === 'AbortError');

// The low-level reason something failed, for the server log: the error and its cause (such as
// "TypeError: fetch failed: ECONNREFUSED"), never the address asked for or anything sent with it,
// so no access token or phone number. Long runs of digits are hidden all the same.
function logReason(err) {
  const parts = [err && err.name, err && err.message, err && err.cause && (err.cause.code || err.cause.message)];
  return parts.filter(Boolean).map(String).join(': ').replace(/\d{7,}/g, '…').slice(0, 200);
}

// Which call failed, for the server log: the method and the words of the address ("POST messages",
// "GET message_templates"), never its ids or its query (a paging link carries the access token).
function requestLabel(method, path) {
  let pathname = '';
  try { pathname = new URL(path, 'http://graph.invalid').pathname; } catch { pathname = ''; }
  const words = pathname.split('/').filter((s) => s && !/\d/.test(s));
  return `${method} ${words.join('/') || 'details'}`;
}

function logUnreachable(method, path, err) {
  console.error(`[whatsapp] ${requestLabel(method, path)}: no answer from WhatsApp (${logReason(err)})`);
}

async function graph(method, path, { json, form, raw = false } = {}) {
  if (!config.whatsapp.accessToken) throw new WhatsAppError('WhatsApp is not set up yet: the access token (WHATSAPP_ACCESS_TOKEN) is missing. See Settings › Channels.', 400);
  const url = path.startsWith('http') ? path : `${base()}${path}`;
  const headers = { Authorization: `Bearer ${config.whatsapp.accessToken}` };
  let body;
  if (json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(json);
  } else if (form) {
    body = form;
  }
  let res;
  try {
    res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs()) });
  } catch (err) {
    logUnreachable(method, path, err);
    throw new WhatsAppError(timedOut(err) ? TOO_SLOW : UNREACHABLE);
  }
  if (raw) {
    if (!res.ok) {
      console.error(`[whatsapp] ${requestLabel(method, path)}: WhatsApp answered ${res.status}`);
      throw new WhatsAppError('WhatsApp did not hand over the file.', 502);
    }
    return res;
  }
  // The answer itself can break off or time out half-way: that is no answer either (not an empty
  // one, which would, for example, empty the copy of the template list).
  let answer;
  try {
    answer = await res.text();
  } catch (err) {
    logUnreachable(method, path, err);
    throw new WhatsAppError(timedOut(err) ? TOO_SLOW : UNREACHABLE);
  }
  // A 200 answer that isn't JSON (a proxy's or a hotel Wi-Fi's own page, for example) didn't come
  // from WhatsApp: treat it as no answer, not as an empty one.
  let data = {};
  let readable = true;
  try { data = answer ? JSON.parse(answer) : {}; } catch { readable = false; data = {}; }
  if (!data || typeof data !== 'object') { readable = false; data = {}; }
  if (res.ok && !readable) {
    console.error(`[whatsapp] ${requestLabel(method, path)}: the answer (${res.status}) was not WhatsApp's JSON`);
    throw new WhatsAppError(UNREACHABLE);
  }
  if (!res.ok || data.error) throw new WhatsAppError(describeMetaError(data.error, res.status), res.ok ? 502 : (res.status >= 500 ? 502 : 400), data.error?.code || null);
  return data;
}

function requireSending() {
  if (!isConfigured()) throw new WhatsAppError('WhatsApp is not set up yet, so nothing was sent. See Settings › Channels.', 400);
}

async function sendPayload(to, payload) {
  requireSending();
  const data = await graph('POST', `/${config.whatsapp.phoneNumberId}/messages`, {
    json: { messaging_product: 'whatsapp', recipient_type: 'individual', to, ...payload },
  });
  const id = data?.messages?.[0]?.id;
  if (!id) throw new WhatsAppError('WhatsApp did not return a message id');
  return id;
}

function sendText(to, text) {
  return sendPayload(to, { type: 'text', text: { body: String(text).slice(0, 4096), preview_url: true } });
}

// `bodyParams`: values for {{1}}, {{2}}… in order. `headerDocument`: { link, filename } for a PDF header.
function sendTemplate(to, { name, language, bodyParams = [], headerDocument = null }) {
  const components = [];
  if (headerDocument) {
    components.push({ type: 'header', parameters: [{ type: 'document', document: { link: headerDocument.link, filename: headerDocument.filename } }] });
  }
  if (bodyParams.length) {
    components.push({ type: 'body', parameters: bodyParams.map((v) => ({ type: 'text', text: String(v ?? '').slice(0, 1024) || '-' })) });
  }
  return sendPayload(to, { type: 'template', template: { name, language: { code: language || 'en' }, components } });
}

function mediaKind(mime) {
  if (/^image\/(jpeg|png|webp)$/.test(mime)) return 'image';
  if (/^video\/(mp4|3gpp)$/.test(mime)) return 'video';
  if (/^audio\/(aac|amr|mpeg|mp4|ogg)/.test(mime)) return 'audio';
  return 'document';
}

async function uploadMedia(buffer, mime, fileName) {
  requireSending();
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mime);
  form.append('file', new Blob([buffer], { type: mime }), fileName);
  const data = await graph('POST', `/${config.whatsapp.phoneNumberId}/media`, { form });
  if (!data?.id) throw new WhatsAppError('WhatsApp did not accept the file');
  return data.id;
}

async function sendFile(to, { buffer, mime, fileName, caption = '' }) {
  const kind = mediaKind(mime);
  const mediaId = await uploadMedia(buffer, mime, fileName);
  const media = { id: mediaId };
  if (caption && kind !== 'audio') media.caption = String(caption).slice(0, 1024);
  if (kind === 'document') media.filename = fileName;
  return sendPayload(to, { type: kind, [kind]: media });
}

async function downloadMedia(mediaId) {
  const info = await graph('GET', `/${mediaId}`);
  if (!info?.url) throw new WhatsAppError('WhatsApp did not give a download link for the file');
  const res = await graph('GET', info.url, { raw: true });
  let buffer;
  try {
    buffer = Buffer.from(await res.arrayBuffer());
  } catch (err) {
    logUnreachable('GET', info.url, err); // the connection broke off, or timed out, half-way
    throw new WhatsAppError(timedOut(err) ? TOO_SLOW : UNREACHABLE);
  }
  return { buffer, mime: info.mime_type || res.headers.get('content-type') || 'application/octet-stream' };
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

function bodyOf(components) {
  const body = (components || []).find((c) => String(c.type).toUpperCase() === 'BODY');
  return body?.text || '';
}

function headerFormat(components) {
  const header = (components || []).find((c) => String(c.type).toUpperCase() === 'HEADER');
  return header ? String(header.format || 'TEXT').toUpperCase() : '';
}

// Copies every template of the WhatsApp Business Account into LISCO (name, language, status, text).
async function syncTemplates() {
  if (!canManageTemplates()) throw new WhatsAppError('Templates can\'t be fetched from Meta yet: the WhatsApp Business account is not set up (WHATSAPP_WABA_ID and the access token). See Settings › Channels.', 400);
  const all = [];
  let next = `/${config.whatsapp.wabaId}/message_templates?fields=name,language,status,category,components&limit=100`;
  for (let page = 0; next && page < 20; page += 1) {
    const data = await graph('GET', next);
    // Without its list the answer can't be trusted: never empty the saved copy because of it.
    if (!Array.isArray(data.data)) {
      console.error('[whatsapp] GET message_templates: the answer had no list of templates');
      throw new WhatsAppError(UNREACHABLE);
    }
    all.push(...data.data);
    next = data.paging?.next || null;
  }
  const ts = inbox.nowStr();
  for (const t of all) {
    const values = [String(t.status || ''), String(t.category || ''), bodyOf(t.components), headerFormat(t.components), JSON.stringify(t.components || []), ts];
    const existing = await db.get('SELECT id FROM whatsapp_message_templates WHERE name = ? AND language = ?', [t.name, t.language]);
    if (existing) {
      await db.run('UPDATE whatsapp_message_templates SET status = ?, category = ?, body = ?, header_format = ?, components = ?, synced_at = ? WHERE id = ?', [...values, existing.id]);
    } else {
      await db.run('INSERT INTO whatsapp_message_templates (status, category, body, header_format, components, synced_at, name, language) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [...values, t.name, t.language]);
    }
  }
  // Templates deleted at Meta disappear here too.
  const keep = new Set(all.map((t) => `${t.name}|${t.language}`));
  const local = await db.query('SELECT id, name, language FROM whatsapp_message_templates');
  for (const row of local) {
    if (!keep.has(`${row.name}|${row.language}`)) await db.run('DELETE FROM whatsapp_message_templates WHERE id = ?', [row.id]);
  }
  return all.length;
}

const MEDIA_HEADERS = { DOCUMENT: 'a document', IMAGE: 'a picture', VIDEO: 'a video', LOCATION: 'a location' };
const NOT_APPROVED = {
  PENDING: 'is still waiting for Meta\'s approval',
  IN_APPEAL: 'is still waiting for Meta\'s approval',
  REJECTED: 'was rejected by Meta',
  PAUSED: 'is paused by Meta',
  DISABLED: 'is disabled by Meta',
};

// Why a template can never be a welcome message, whichever fields fill it ('' when it can be one):
// Meta must have approved it, and it can't need a document, picture, video or location header,
// because a welcome is sent with text only.
function welcomeProblem(t) {
  const name = `Template "${t.name}"`;
  if (t.status !== 'APPROVED') return `${name} ${NOT_APPROVED[t.status] || 'is not approved by Meta'}, so WhatsApp will not send it`;
  if (MEDIA_HEADERS[t.headerFormat]) return `${name} needs ${MEDIA_HEADERS[t.headerFormat]} with every message, so it can't be a welcome message`;
  return '';
}

async function listTemplates({ approvedOnly = false } = {}) {
  const rows = await db.query('SELECT * FROM whatsapp_message_templates ORDER BY name, language');
  return rows
    .map((r) => {
      const t = {
        name: r.name,
        language: r.language,
        status: String(r.status || '').toUpperCase(),
        category: r.category,
        body: r.body || '',
        headerFormat: r.header_format || '',
        variableCount: (String(r.body || '').match(/\{\{\s*\d+\s*\}\}/g) || []).length,
        syncedAt: inbox.toIso(r.synced_at),
      };
      t.welcomeProblem = welcomeProblem(t);
      return t;
    })
    .filter((t) => !approvedOnly || t.status === 'APPROVED');
}

async function findTemplate(name, language) {
  let row = await db.get('SELECT * FROM whatsapp_message_templates WHERE name = ? AND LOWER(language) = LOWER(?)', [name, language || 'en']);
  if (!row && canManageTemplates()) {
    await syncTemplates().catch(() => {});
    row = await db.get('SELECT * FROM whatsapp_message_templates WHERE name = ? AND LOWER(language) = LOWER(?)', [name, language || 'en']);
  }
  return row;
}

// Fails with a clear reason when a template cannot be sent yet.
async function approvedTemplate(name, language) {
  const row = await findTemplate(name, language);
  if (!row) throw new WhatsAppError(`Template "${name}" (${language}) was not found at Meta. Create it there, then click "Refresh from Meta".`, 400);
  const status = String(row.status || '').toUpperCase();
  if (status !== 'APPROVED') throw new WhatsAppError(`Template "${name}" is ${status.toLowerCase() || 'not approved'} at Meta, so WhatsApp will not send it yet.`, 400);
  return row;
}

async function createTemplate({ name, language, category, components }) {
  if (!canManageTemplates()) throw new WhatsAppError('New templates can\'t be sent to Meta yet: the WhatsApp Business account is not set up (WHATSAPP_WABA_ID and the access token). See Settings › Channels.', 400);
  const data = await graph('POST', `/${config.whatsapp.wabaId}/message_templates`, { json: { name, language, category, components } });
  await syncTemplates().catch(() => {});
  return data;
}

function renderTemplateText(text, values) {
  return String(text || '').replace(/\{\{\s*(\d+)\s*\}\}/g, (m, n) => (values[Number(n) - 1] !== undefined ? values[Number(n) - 1] : m));
}

// ---------------------------------------------------------------------------
// Webhook (Meta -> LISCO)
// ---------------------------------------------------------------------------

function verifySignature(rawBody, header) {
  const secret = config.whatsapp.appSecret;
  if (!secret || !rawBody) return false;
  const sig = String(header || '');
  if (!sig.startsWith('sha256=')) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(sig.slice(7), 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function inboundText(m) {
  switch (m.type) {
    case 'text': return m.text?.body || '';
    case 'image': case 'video': case 'document': case 'audio': case 'sticker':
      return m[m.type]?.caption || '';
    case 'location': {
      const l = m.location || {};
      return [l.name, l.address, `https://maps.google.com/?q=${l.latitude},${l.longitude}`].filter(Boolean).join('\n');
    }
    case 'contacts':
      return (m.contacts || []).map((c) => [c.name?.formatted_name, ...(c.phones || []).map((p) => p.phone)].filter(Boolean).join(' ')).join('\n');
    case 'button': return m.button?.text || '';
    case 'interactive': return m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || '';
    case 'reaction': return m.reaction?.emoji ? `Reacted ${m.reaction.emoji}` : '';
    default: return `(${m.type || 'unsupported'} message — open WhatsApp on the phone to see it)`;
  }
}

const MIME_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'video/mp4': 'mp4', 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'application/pdf': 'pdf' };

async function handleInbound(m, contacts) {
  const phone = inbox.normalizePhone(m.from);
  if (!phone) return;
  const dup = await db.get('SELECT id FROM messages WHERE external_id = ?', [m.id]);
  if (dup) return;
  const profile = (contacts || []).find((c) => inbox.normalizePhone(c.wa_id) === phone);
  const conv = await inbox.conversationForInbound('whatsapp', { phone, name: profile?.profile?.name || '' });
  if (!conv.contact_name && profile?.profile?.name) {
    await db.run('UPDATE conversations SET contact_name = ? WHERE id = ?', [String(profile.profile.name).slice(0, 200), conv.id]);
  }

  const attachments = [];
  const media = ['image', 'video', 'document', 'audio', 'sticker'].includes(m.type) ? m[m.type] : null;
  let note = '';
  if (media?.id) {
    try {
      const file = await downloadMedia(media.id);
      const fileName = media.filename || `${m.type}-${Date.now()}.${MIME_EXT[file.mime.split(';')[0]] || 'bin'}`;
      attachments.push({ fileName, mime: file.mime.split(';')[0], size: file.buffer.length, storagePath: inbox.saveFile(file.buffer, fileName) });
    } catch (err) {
      // The chat says so in plain words; the reason goes to the server log.
      console.error(`[whatsapp] a ${m.type} a visitor sent could not be saved: ${logReason(err)}`);
      note = `\n(The ${m.type} could not be downloaded. Ask the visitor to send it again.)`;
    }
  }
  const sentAt = m.timestamp ? inbox.nowStr(new Date(Number(m.timestamp) * 1000)) : null;
  await inbox.addMessage({
    conversationId: conv.id,
    direction: 'in',
    kind: m.type === 'text' ? 'text' : m.type,
    body: `${inboundText(m)}${note}`.trim(),
    externalId: m.id,
    status: 'received',
    attachments,
    createdAt: sentAt,
  });
}

const STATUS_MAP = { sent: 'sent', delivered: 'delivered', read: 'read', failed: 'failed' };

async function handleStatus(s) {
  const status = STATUS_MAP[s.status];
  if (!status) return;
  const reason = (Array.isArray(s.errors) ? s.errors : []).map((e) => describeMetaError(e, '')).join('; ')
    || (status === 'failed' ? 'WhatsApp did not say why' : '');
  const msg = await inbox.updateMessageStatus(s.id, status, reason);
  if (msg) {
    // Welcome message outcome shown on the enquiry.
    const en = await db.get('SELECT id, wa_status FROM enquiries WHERE wa_message_id = ?', [msg.id]);
    if (en) {
      const order = ['sent', 'delivered', 'read'];
      if (status === 'failed' || order.indexOf(status) > order.indexOf(en.wa_status)) {
        await db.run('UPDATE enquiries SET wa_status = ?, wa_error = ? WHERE id = ?', [status, status === 'failed' ? reason.slice(0, 500) : '', en.id]);
      }
    }
    // Quotation / proforma delivery.
    const docRow = await db.get('SELECT id, status FROM sales_documents WHERE message_id = ?', [msg.id]);
    if (docRow) {
      const order = ['created', 'failed', 'sent', 'delivered', 'read'];
      if (status === 'failed' || order.indexOf(status) > order.indexOf(docRow.status)) {
        await db.run('UPDATE sales_documents SET status = ?, send_error = ?, updated_at = ? WHERE id = ?', [status, status === 'failed' ? reason.slice(0, 500) : '', inbox.nowStr(), docRow.id]);
      }
    }
  }
}

// Meta reports account problems (restrictions, bans, template rejections) here: tell the admins.
async function handleAccountEvent(field, value) {
  if (field === 'message_template_status_update') {
    await db.run(
      'UPDATE whatsapp_message_templates SET status = ? WHERE name = ? AND LOWER(language) = LOWER(?)',
      [String(value.event || '').toUpperCase(), value.message_template_name, value.message_template_language || 'en']
    );
  }
  const text = field === 'message_template_status_update'
    ? `WhatsApp template "${value.message_template_name}" is now ${String(value.event || '').toLowerCase()}${value.reason && value.reason !== 'NONE' ? ` (${value.reason})` : ''}`
    : `WhatsApp account update: ${value.event || value.decision || field}${value.ban_info ? ' — account restricted' : ''}`;
  const admins = await db.query("SELECT id FROM users WHERE role = 'admin' AND is_active = 1");
  await inbox.notify(admins.map((a) => a.id), 'account', null, null, text);
}

async function handleWebhook(body) {
  if (!body || body.object !== 'whatsapp_business_account') return { ignored: true };
  let handled = 0;
  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      if (change.field === 'messages') {
        // Only messages for our own number; another number on the same app is not ours.
        if (value.metadata?.phone_number_id && config.whatsapp.phoneNumberId && value.metadata.phone_number_id !== config.whatsapp.phoneNumberId) continue;
        for (const m of value.messages || []) {
          await handleInbound(m, value.contacts);
          handled += 1;
        }
        for (const s of value.statuses || []) {
          await handleStatus(s);
          handled += 1;
        }
      } else if (['account_update', 'message_template_status_update', 'account_alerts', 'phone_number_quality_update'].includes(change.field)) {
        await handleAccountEvent(change.field, value);
        handled += 1;
      }
    }
  }
  return { handled };
}

// ---------------------------------------------------------------------------
// Status for the Integrations page
// ---------------------------------------------------------------------------

async function status() {
  const out = {
    configured: isConfigured(),
    templatesEnabled: canManageTemplates(),
    webhookReady: Boolean(config.whatsapp.appSecret && config.whatsapp.verifyToken),
    phoneNumberId: config.whatsapp.phoneNumberId || null,
    wabaId: config.whatsapp.wabaId || null,
    phone: null,
    name: null,
    quality: null,
    health: null,
    error: null,
  };
  if (!out.configured) return out;
  try {
    const p = await graph('GET', `/${config.whatsapp.phoneNumberId}?fields=display_phone_number,verified_name,quality_rating,health_status`);
    out.phone = p.display_phone_number || null;
    out.name = p.verified_name || null;
    out.quality = p.quality_rating || null;
    const h = p.health_status || {};
    out.health = h.can_send_message || null;
    const problems = (h.entities || []).flatMap((e) => (e.errors || []).map((x) => `${e.entity_type}: ${x.error_description || x.possible_solution || x.error_code}`));
    if (problems.length) out.healthProblems = problems.slice(0, 5);
  } catch (err) {
    out.error = err.message;
  }
  return out;
}

module.exports = {
  WhatsAppError,
  describeMetaError,
  isConfigured,
  canManageTemplates,
  sendText,
  sendTemplate,
  sendFile,
  downloadMedia,
  syncTemplates,
  listTemplates,
  findTemplate,
  approvedTemplate,
  createTemplate,
  renderTemplateText,
  verifySignature,
  handleWebhook,
  status,
  mediaKind,
};
