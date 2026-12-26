const db = require('../db');

async function logActivity({ actorUserId = null, entityType, entityId = null, action, details = null, ipAddress = '' }) {
  try {
    const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await db.run(
      `INSERT INTO activity_logs (actor_user_id, entity_type, entity_id, action, details_json, ip_address, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        actorUserId,
        entityType,
        entityId,
        action,
        details ? JSON.stringify(details) : null,
        ipAddress || '',
        nowStr,
      ]
    );
  } catch {
    // Non-blocking audit log write
  }
}

// ---------------------------------------------------------------------------
// The history in words: one plain sentence per log entry, for the enquiry drawer and the app.
// A log code ("enquiry.status_change") or a database field name never reaches a person.
// ---------------------------------------------------------------------------

// The words the screens use for an enquiry's status and how it was captured.
const STATUS_LABELS = { new: 'New', contacted: 'Contacted', qualified: 'Qualified', closed: 'Closed' };
const CAPTURE_LABELS = { qr: 'QR scan', ocr: 'Card photo (OCR)', manual: 'Typed by hand' };

const FIELD_LABELS = {
  company_name: 'Company name', contact_name: 'Contact person', mobile: 'Mobile', whatsapp_number: 'WhatsApp number',
  email: 'Email', designation: 'Designation', website: 'Website', address: 'Address', city: 'City', state: 'State',
  country: 'Country', pincode: 'PIN code', notes: 'Notes', status: 'Status',
};
const FOLLOWUP_TYPES = { call: 'Call', whatsapp: 'WhatsApp', email: 'Email', meeting: 'Meeting', demo: 'Demo', task: 'To-do' };
const DOC_LABELS = { quotation: 'Quotation', sales_order: 'Sales order', proforma: 'Proforma invoice', invoice: 'Tax invoice', credit_note: 'Credit note' };
const PAYMENT_MODES = { bank: 'bank transfer', upi: 'UPI', cheque: 'cheque', cash: 'cash', card: 'card' };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const capitalized = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1).replace(/_/g, ' ');
const statusLabel = (s) => STATUS_LABELS[s] || (s ? capitalized(s) : STATUS_LABELS.new);
const captureLabel = (s) => CAPTURE_LABELS[s] || (s ? capitalized(s) : CAPTURE_LABELS.manual);

// A value as a person reads it: one line, and long text cut short.
function short(value, max = 60) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

// 'YYYY-MM-DD' -> "18 Mar" (with the year when it is not this year in India).
function dayLabel(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(day || ''));
  if (!m) return '';
  const thisYear = new Date(Date.now() + 330 * 60000).getUTCFullYear();
  const label = `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] || ''}`.trim();
  return Number(m[1]) === thisYear ? label : `${label} ${m[1]}`;
}

function money(amount, currency) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return '';
  const figure = n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
  return !currency || currency === 'INR' ? `₹${figure}` : `${currency} ${figure}`;
}

function fieldLabel(field) {
  if (FIELD_LABELS[field]) return FIELD_LABELS[field];
  const words = String(field || 'detail').replace(/[_.]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function fieldChange(field, change) {
  const c = change && typeof change === 'object' ? change : {};
  if (field === 'status') return `Status changed from ${statusLabel(c.from)} to ${statusLabel(c.to)}`;
  const label = fieldLabel(field);
  const from = short(c.from);
  const to = short(c.to);
  if (!from && !to) return `${label} changed`;
  if (!from) return `${label} set to ${to}`;
  if (!to) return `${label} removed (was ${from})`;
  return `${label} changed from ${from} to ${to}${field === 'whatsapp_number' && c.followsMobile ? ' along with the mobile' : ''}`;
}

function productsChange(products, names) {
  const lines = (list) => (Array.isArray(list) ? list : []).filter((l) => l && typeof l === 'object');
  const before = new Map(lines(products && products.from).map((l) => [Number(l.product_id), l]));
  const after = new Map(lines(products && products.to).map((l) => [Number(l.product_id), l]));
  const name = (id) => names.get(id) || 'a product';
  const parts = [];
  for (const [id, l] of after) {
    const b = before.get(id);
    if (!b) parts.push(`added ${name(id)} (quantity ${Number(l.quantity) || 1})`);
    else if (Number(b.quantity) !== Number(l.quantity)) parts.push(`${name(id)} quantity changed from ${Number(b.quantity)} to ${Number(l.quantity)}`);
    else if (String(b.requirement_notes || '') !== String(l.requirement_notes || '')) parts.push(`${name(id)} requirement changed`);
  }
  for (const id of before.keys()) if (!after.has(id)) parts.push(`removed ${name(id)}`);
  return parts.length ? `Products changed: ${parts.join(', ')}` : 'Products saved, nothing changed';
}

function followupWhat(d) {
  const type = FOLLOWUP_TYPES[d.followup_type] || 'Follow-up';
  const when = dayLabel(d.date);
  return `${type}${when ? ` on ${when}` : ''}${when && /^\d{2}:\d{2}$/.test(String(d.time || '')) ? ` at ${d.time}` : ''}`;
}

function welcomeResult(d) {
  const channel = d.channel === 'email' ? 'email' : 'whatsapp';
  const name = channel === 'email' ? 'Email' : 'WhatsApp';
  const r = d.result && typeof d.result === 'object' ? d.result : {};
  const status = channel === 'email' ? r.email_status : r.wa_status;
  const error = short(channel === 'email' ? r.email_error : r.wa_error, 120);
  if (['sent', 'delivered', 'read'].includes(status)) return `${name} welcome sent again`;
  if (status === 'pending') return `${name} welcome is being sent again`;
  if (status === 'failed') return `${name} welcome could not be sent${error ? `: ${error}` : ''}`;
  return `${name} welcome not sent${error ? `: ${error}` : ''}`;
}

// One entry of an enquiry's history. `entry`: action, details (parsed) and, for a sales document's
// entries, doc_type, doc_number and currency_code. `names`: product id -> name.
function describeActivity(entry, names = new Map()) {
  const d = entry.details && typeof entry.details === 'object' ? entry.details : {};
  const doc = `${DOC_LABELS[entry.doc_type] || 'Document'} ${entry.doc_number || d.number || ''}`.trim();
  switch (entry.action) {
    case 'enquiry.create': return d.enquiry_code ? `Enquiry ${d.enquiry_code} created` : 'Enquiry created';
    case 'consent.recorded': return d.granted === false ? 'Did not agree to receive messages' : 'Agreed to receive messages';
    case 'enquiry.update': {
      const parts = Object.entries(d).map(([field, change]) => fieldChange(field, change));
      return parts.length ? parts.join('; ') : 'Details saved, nothing changed';
    }
    case 'enquiry.status_change':
      return d.from ? `Status changed from ${statusLabel(d.from)} to ${statusLabel(d.status)}` : `Status changed to ${statusLabel(d.status)}`;
    case 'enquiry.note_added': return d.note ? `Note added: ${short(d.note, 100)}` : 'Note added';
    case 'enquiry.products.update': return productsChange(d.products, names);
    case 'enquiry.followup_added':
    case 'followup.added': return `Follow-up added: ${followupWhat(d)}`;
    case 'followup.updated': return `Follow-up changed: ${followupWhat(d)}`;
    case 'followup.completed': return `Follow-up done: ${followupWhat(d)}`;
    case 'followup.cancelled': return `Follow-up cancelled: ${followupWhat(d)}`;
    case 'followup.pending': return `Follow-up reopened: ${followupWhat(d)}`;
    case 'followup.deleted': return `Follow-up deleted: ${d.title ? short(d.title) : followupWhat(d)}`;
    case 'welcome.send': return welcomeResult(d);
    case 'document_created': return `${doc} created${d.from ? ` from ${d.from}` : ''}`;
    case 'document_revised': return `${doc} created as a revision${d.from ? ` of ${d.from}` : ''}${d.revisionNote ? `: ${short(d.revisionNote, 100)}` : ''}`;
    case 'document_sent': return `${doc} sent by ${d.channel === 'email' ? 'email' : 'WhatsApp'}`;
    case 'document_accepted': return `${doc} accepted`;
    case 'document_rejected': return `${doc} rejected${d.reason ? `: ${short(d.reason, 100)}` : ''}`;
    case 'document_invoiced': return `${doc} invoiced${d.note ? ` (${short(d.note, 100)})` : ''}`;
    case 'document_reopened': return `${doc} reopened${d.reason ? ` (${short(d.reason, 100)})` : ''}`;
    case 'document_cancelled': return `${doc} cancelled${d.reason ? `: ${short(d.reason, 100)}` : ''}`;
    case 'payment_recorded': {
      const mode = PAYMENT_MODES[d.mode];
      return `Payment of ${money(d.amount, entry.currency_code)}${mode ? ` by ${mode}` : ''} recorded for ${doc}`;
    }
    case 'payment_deleted': return `Payment of ${money(d.amount, entry.currency_code)}${d.receipt ? ` (receipt ${d.receipt})` : ''} removed from ${doc}`;
    default: return entry.doc_type ? `${doc} updated` : 'Enquiry updated';
  }
}

// Adds `text` to each history row (rows carry details_json as stored). Product names for product
// changes are looked up once for all rows.
async function describeHistory(rows) {
  const parsed = rows.map((r) => {
    let details = {};
    try { details = JSON.parse(r.details_json || '{}') || {}; } catch { details = {}; }
    return details;
  });
  const ids = new Set();
  rows.forEach((r, i) => {
    if (r.action !== 'enquiry.products.update') return;
    const p = parsed[i].products || {};
    for (const l of [...(Array.isArray(p.from) ? p.from : []), ...(Array.isArray(p.to) ? p.to : [])]) {
      const id = Number(l && l.product_id);
      if (Number.isSafeInteger(id) && id > 0) ids.add(id);
    }
  });
  const names = new Map();
  const list = [...ids].slice(0, 900);
  if (list.length) {
    const found = await db.query(`SELECT id, name FROM products WHERE id IN (${list.map(() => '?').join(', ')})`, list);
    for (const p of found) names.set(Number(p.id), p.name);
  }
  rows.forEach((r, i) => {
    r.text = describeActivity({ ...r, details: parsed[i] }, names);
  });
  return rows;
}

module.exports = {
  logActivity,
  STATUS_LABELS,
  CAPTURE_LABELS,
  statusLabel,
  captureLabel,
  describeActivity,
  describeHistory,
};
