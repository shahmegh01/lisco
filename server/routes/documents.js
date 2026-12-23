// Quotations and proforma invoices: draft, create, download, send on WhatsApp or by email.
// A salesperson works only on their own visitors' documents; an admin on everyone's.
const express = require('express');
const db = require('../db');
const config = require('../config');
const inbox = require('../utils/inbox');
const outbox = require('../utils/outbox');
const docs = require('../utils/documents');
const { logActivity } = require('../utils/activity');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { InputError, text, isUniqueViolation, queryString, EMAIL_FORMAT_RE } = require('../utils/validate');
const { authorizeEnquiryAccess } = require('./enquiries');

const router = express.Router();
const publicRouter = express.Router();

const nowStr = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

function fail(res, err) {
  if (err instanceof InputError || err instanceof docs.DocumentError) return res.status(err.status).json({ error: err.message });
  if (err instanceof inbox.InboxError) return res.status(err.status || 400).json({ error: err.message });
  if (outbox.channelError(err)) return res.status(err.status || 502).json({ error: err.message });
  console.error('[documents]', err);
  return res.status(500).json({ error: 'Something went wrong with this document. Please try again.' });
}

function addDays(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

async function enquiryFor(enquiryId, user) {
  const id = Number(enquiryId);
  if (!Number.isInteger(id) || id <= 0) throw new InputError('Choose a valid enquiry');
  const { row, error, status } = await authorizeEnquiryAccess(id, user);
  if (error) throw new InputError(error, status);
  return row;
}

async function documentFor(id, user) {
  const docId = Number(id);
  if (!Number.isInteger(docId) || docId <= 0) throw new InputError('Document not found', 404);
  const docRow = await db.get('SELECT * FROM sales_documents WHERE id = ?', [docId]);
  if (!docRow) throw new InputError('Document not found', 404);
  const enquiry = await enquiryFor(docRow.enquiry_id, user);
  return { docRow, enquiry };
}

async function itemsOf(docId) {
  return db.query('SELECT * FROM sales_document_items WHERE document_id = ? ORDER BY id', [docId]);
}

function view(docRow, extra = {}) {
  const type = docs.DOC_TYPES[docRow.doc_type] || docs.DOC_TYPES.quotation;
  return {
    id: docRow.id,
    type: docRow.doc_type,
    typeLabel: type.label,
    number: docRow.doc_number,
    enquiryId: docRow.enquiry_id,
    sourceDocumentId: docRow.source_document_id,
    status: docRow.status,
    error: docRow.send_error || '',
    customer: {
      name: docRow.customer_name, company: docRow.customer_company, gstin: docRow.customer_gstin,
      address: docRow.customer_address, state: docRow.customer_state, phone: docRow.customer_phone, email: docRow.customer_email,
    },
    supplyType: docRow.supply_type,
    totals: {
      subtotal: Number(docRow.subtotal), discount: Number(docRow.discount_total), taxable: Number(docRow.taxable_total),
      cgst: Number(docRow.cgst_total), sgst: Number(docRow.sgst_total), igst: Number(docRow.igst_total), grand: Number(docRow.grand_total),
    },
    validUntil: docRow.valid_until,
    notes: docRow.notes || '',
    terms: docRow.terms || '',
    createdAt: docRow.created_at,
    sentAt: docRow.sent_at,
    conversationId: docRow.conversation_id || null,
    sentVia: docRow.sent_via || null,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Settings (company, bank, terms, WhatsApp templates)
// ---------------------------------------------------------------------------

router.get('/settings', requireAuth, requireAdmin, async (req, res) => {
  try {
    const settings = await docs.getSettings();
    res.json({ settings, states: Object.values(docs.GST_STATES), publicBaseUrl: config.publicBaseUrl });
  } catch (err) {
    fail(res, err);
  }
});

const SETTING_LIMITS = {
  seller_name: 160, seller_gstin: 15, seller_address: 400, seller_state: 60, seller_phone: 40, seller_email: 160,
  seller_website: 200, bank_name: 120, bank_account_name: 160, bank_account_number: 34, bank_ifsc: 11, bank_branch: 120,
  upi_id: 80, quotation_validity_days: 3, proforma_validity_days: 3, quotation_terms: 4000, proforma_terms: 4000,
  doc_quotation_template: 120, doc_proforma_template: 120, doc_template_language: 10,
};

router.put('/settings', requireAuth, requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const updates = {};
    for (const [key, max] of Object.entries(SETTING_LIMITS)) {
      if (b[key] === undefined) continue;
      updates[key] = text(b[key], key.replace(/_/g, ' '), { max });
    }
    if (updates.seller_gstin && !docs.GSTIN_RE.test(updates.seller_gstin.toUpperCase())) throw new InputError('Company GSTIN is not valid (15 characters, e.g. 24ABCDE1234F1Z5)');
    if (updates.seller_gstin) updates.seller_gstin = updates.seller_gstin.toUpperCase();
    if (updates.seller_email && !EMAIL_FORMAT_RE.test(updates.seller_email)) throw new InputError('Company email is not valid');
    if (updates.bank_ifsc && !/^[A-Za-z]{4}0[A-Za-z0-9]{6}$/.test(updates.bank_ifsc)) throw new InputError('IFSC must be 11 characters, e.g. HDFC0001234');
    if (updates.bank_ifsc) updates.bank_ifsc = updates.bank_ifsc.toUpperCase();
    if (updates.seller_state) updates.seller_state = docs.normaliseState(updates.seller_state);
    for (const k of ['quotation_validity_days', 'proforma_validity_days']) {
      if (updates[k] !== undefined && (!/^\d{1,3}$/.test(updates[k]) || Number(updates[k]) > 365)) throw new InputError('Validity must be 0 to 365 days');
    }
    for (const k of ['doc_quotation_template', 'doc_proforma_template']) {
      if (updates[k] && !/^[a-z0-9_]+$/.test(updates[k])) throw new InputError('Template names use lowercase letters, numbers and _ only');
    }
    const ts = nowStr();
    for (const [k, v] of Object.entries(updates)) {
      const existing = await db.get('SELECT setting_key FROM app_settings WHERE setting_key = ?', [k]);
      if (existing) await db.run('UPDATE app_settings SET setting_value = ?, updated_at = ? WHERE setting_key = ?', [v, ts, k]);
      else await db.run('INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)', [k, v, ts]);
    }
    await logActivity({ actorUserId: req.user.id, entityType: 'settings', action: 'billing_settings_updated', details: { keys: Object.keys(updates) }, ipAddress: req.ip });
    res.json({ ok: true, settings: await docs.getSettings() });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// Draft: everything the form needs, filled from the enquiry (or from a quotation).
// ---------------------------------------------------------------------------

router.get('/draft', requireAuth, async (req, res) => {
  try {
    const type = queryString(req.query.type) || 'quotation';
    if (!docs.DOC_TYPES[type]) throw new InputError('Unknown document type');
    const settings = await docs.getSettings();
    let enquiry;
    let items;
    let customer;
    let notes = '';
    let supplyType = 'auto';
    const fromId = Number(req.query.fromId || 0);
    if (fromId) {
      const { docRow, enquiry: en } = await documentFor(fromId, req.user);
      enquiry = en;
      items = (await itemsOf(docRow.id)).map((i) => ({
        product_id: i.product_id, name: i.name, hsn_code: i.hsn_code, quantity: Number(i.quantity), unit_label: i.unit_label,
        unit_price: Number(i.unit_price), discount_pct: Number(i.discount_pct), gst_rate: Number(i.gst_rate),
      }));
      customer = view(docRow).customer;
      notes = docRow.notes ? `${docRow.notes}\n` : '';
      notes += `Against quotation ${docRow.doc_number}.`;
      supplyType = docRow.supply_type;
    } else {
      enquiry = await enquiryFor(req.query.enquiryId, req.user);
      const lines = await db.query(
        `SELECT ep.product_id, COALESCE(NULLIF(ep.product_name, ''), p.name) AS name, ep.quantity,
                COALESCE(NULLIF(ep.unit_label, ''), p.unit_label, 'Unit') AS unit_label,
                COALESCE(p.unit_price, ep.unit_price, 0) AS unit_price,
                COALESCE(p.hsn_code, '') AS hsn_code, COALESCE(p.gst_rate, 18) AS gst_rate
         FROM enquiry_products ep LEFT JOIN products p ON p.id = ep.product_id
         WHERE ep.enquiry_id = ? ORDER BY ep.id`,
        [enquiry.id]
      );
      items = lines.map((l) => ({
        product_id: l.product_id, name: l.name, hsn_code: l.hsn_code, quantity: Number(l.quantity) || 1,
        unit_label: l.unit_label, unit_price: Number(l.unit_price) || 0, discount_pct: 0, gst_rate: Number(l.gst_rate),
      }));
      customer = {
        name: enquiry.contact_name || '', company: enquiry.company_name || '', gstin: '',
        address: [enquiry.address, enquiry.city, enquiry.pincode].filter(Boolean).join(', '),
        state: docs.normaliseState(enquiry.state), phone: enquiry.whatsapp_number || enquiry.mobile || '', email: enquiry.email || '',
      };
    }
    const validity = Number(settings[type === 'proforma' ? 'proforma_validity_days' : 'quotation_validity_days']) || 0;
    const products = await db.query(
      "SELECT id, name, sku, unit_price, unit_label, COALESCE(hsn_code, '') AS hsn_code, COALESCE(gst_rate, 18) AS gst_rate FROM products WHERE is_active = 1 ORDER BY name"
    );
    const missing = [];
    if (!settings.seller_name) missing.push('company name');
    if (!settings.seller_state) missing.push('company state');
    if (type === 'proforma' && !settings.bank_account_number) missing.push('bank details');
    res.json({
      type,
      typeLabel: docs.DOC_TYPES[type].label,
      enquiry: { id: enquiry.id, code: enquiry.enquiry_code, country: enquiry.country || '' },
      customer,
      items,
      supplyType,
      validUntil: validity ? addDays(validity) : '',
      notes,
      terms: settings[type === 'proforma' ? 'proforma_terms' : 'quotation_terms'],
      sellerState: settings.seller_state,
      states: Object.values(docs.GST_STATES),
      products: products.map((p) => ({ ...p, unit_price: Number(p.unit_price), gst_rate: Number(p.gst_rate) })),
      settingsMissing: missing,
      canSendWhatsApp: Boolean(enquiry.whatsapp_number || enquiry.mobile) && Boolean(Number(enquiry.whatsapp_consent)),
      canSendEmail: Boolean(enquiry.email),
    });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

function parseItems(raw) {
  if (!Array.isArray(raw) || raw.length === 0) throw new InputError('Add at least one item');
  if (raw.length > 50) throw new InputError('A document can have at most 50 items');
  return raw.map((it, i) => {
    const n = i + 1;
    if (!it || typeof it !== 'object') throw new InputError(`Item ${n} is not valid`);
    const num = (v, label, min, max) => {
      const x = Number(v);
      if (v === '' || v === null || v === undefined || !Number.isFinite(x)) throw new InputError(`Item ${n}: ${label} must be a number`);
      if (x < min || x > max) throw new InputError(`Item ${n}: ${label} must be between ${min} and ${max}`);
      return docs.round2(x);
    };
    const quantity = num(it.quantity, 'quantity', 0.01, 1000000);
    return {
      product_id: Number.isInteger(Number(it.product_id)) && Number(it.product_id) > 0 ? Number(it.product_id) : null,
      name: text(it.name, `Item ${n} name`, { max: 200, required: true }),
      hsn_code: text(it.hsn_code, `Item ${n} HSN`, { max: 20 }),
      quantity,
      unit_label: text(it.unit_label, `Item ${n} unit`, { max: 40 }) || 'Unit',
      unit_price: num(it.unit_price, 'price', 0, 1000000000),
      discount_pct: num(it.discount_pct ?? 0, 'discount', 0, 100),
      gst_rate: num(it.gst_rate ?? 0, 'GST %', 0, 40),
    };
  });
}

function parseCustomer(raw = {}) {
  const c = {
    name: text(raw.name, 'Customer name', { max: 160 }),
    company: text(raw.company, 'Company', { max: 200 }),
    gstin: text(raw.gstin, 'Customer GSTIN', { max: 15 }).toUpperCase(),
    address: text(raw.address, 'Address', { max: 400 }),
    state: docs.normaliseState(text(raw.state, 'State', { max: 60 })),
    phone: text(raw.phone, 'Phone', { max: 40 }),
    email: text(raw.email, 'Email', { max: 160 }),
  };
  if (!c.name && !c.company) throw new InputError('Enter the customer name or company');
  if (c.gstin && !docs.GSTIN_RE.test(c.gstin)) throw new InputError('Customer GSTIN is not valid (15 characters, e.g. 27ABCDE1234F1Z5)');
  if (c.gstin && !c.state) c.state = docs.stateFromGstin(c.gstin);
  if (c.email && !EMAIL_FORMAT_RE.test(c.email)) throw new InputError('Customer email is not valid');
  return c;
}

async function createDocument({ type, enquiry, body, user, sourceId }) {
  const settings = await docs.getSettings();
  const items = parseItems(body.items);
  const customer = parseCustomer(body.customer);
  const requested = body.supplyType || 'auto';
  if (!docs.SUPPLY_TYPES.includes(requested)) throw new InputError('Unknown tax type');
  const supplyType = docs.resolveSupplyType(requested, settings.seller_state, { ...customer, country: enquiry.country });
  const { lines, totals } = docs.calculate(items, supplyType);
  const validUntil = text(body.validUntil, 'Valid until', { max: 10 });
  if (validUntil && !/^\d{4}-\d{2}-\d{2}$/.test(validUntil)) throw new InputError('Valid until must be a date');
  const notes = text(body.notes, 'Notes', { max: 4000 });
  const terms = text(body.terms, 'Terms', { max: 4000 });
  const seller = {};
  for (const k of Object.keys(docs.SETTING_DEFAULTS)) {
    if (k.startsWith('seller_') || k.startsWith('bank_') || k === 'upi_id') seller[k] = settings[k];
  }

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const number = await docs.nextNumber(type);
    try {
      const docId = await db.transaction(async () => {
        const result = await db.run(
          `INSERT INTO sales_documents (doc_type, doc_number, enquiry_id, source_document_id, created_by, status,
             customer_name, customer_company, customer_gstin, customer_address, customer_state, customer_phone, customer_email,
             supply_type, subtotal, discount_total, taxable_total, cgst_total, sgst_total, igst_total, grand_total,
             valid_until, notes, terms, seller_json, public_token, created_at)
           VALUES (?, ?, ?, ?, ?, 'created', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [type, number, enquiry.id, sourceId || null, user.id,
            customer.name, customer.company, customer.gstin, customer.address, customer.state, customer.phone, customer.email,
            supplyType, totals.subtotal, totals.discount_total, totals.taxable_total, totals.cgst_total, totals.sgst_total, totals.igst_total, totals.grand_total,
            validUntil, notes, terms, JSON.stringify(seller), docs.newToken(), nowStr()]
        );
        const id = result.insertId ?? result.lastInsertRowid ?? result.lastID;
        for (const l of lines) {
          await db.run(
            `INSERT INTO sales_document_items (document_id, product_id, name, hsn_code, quantity, unit_label, unit_price, discount_pct, gst_rate, taxable_amount, tax_amount, line_total)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [id, l.product_id, l.name, l.hsn_code, l.quantity, l.unit_label, l.unit_price, l.discount_pct, l.gst_rate, l.taxable_amount, l.tax_amount, l.line_total]
          );
        }
        return Number(id);
      });
      return docId;
    } catch (err) {
      if (!isUniqueViolation(err) || attempt === 4) throw err;
    }
  }
  throw new docs.DocumentError('Could not number the document. Please try again.', 500);
}

async function pdfFor(docRow) {
  const items = await itemsOf(docRow.id);
  const en = await db.get(
    `SELECT en.enquiry_code, u.name AS salesperson_name, u.phone AS salesperson_phone, ex.name AS exhibition_name
     FROM enquiries en JOIN users u ON u.id = en.salesperson_id JOIN exhibitions ex ON ex.id = en.exhibition_id WHERE en.id = ?`,
    [docRow.enquiry_id]
  );
  return docs.renderPdf(docRow, items, {
    enquiryCode: en?.enquiry_code,
    salespersonName: [en?.salesperson_name, en?.salesperson_phone].filter(Boolean).join(', '),
    exhibitionName: en?.exhibition_name,
  });
}

// Sends the PDF into the visitor's conversation. WhatsApp: as a file inside the 24-hour window,
// otherwise through the approved document template (WhatsApp fetches the PDF from the public
// link). Email: attached to a message in the visitor's email thread.
async function sendDocument(docRow, user, channel = 'whatsapp') {
  const settings = await docs.getSettings();
  const type = docs.DOC_TYPES[docRow.doc_type];
  const fileName = `${docRow.doc_number}.pdf`;
  const customerName = docRow.customer_name || docRow.customer_company || 'Sir/Madam';
  const sellerName = settings.seller_name || 'our company';
  const caption = `Dear ${customerName}, please find attached ${type.label.toLowerCase()} ${docRow.doc_number} from ${sellerName}.`;
  const ts = nowStr();
  let conv = null;
  let result;
  try {
    conv = await inbox.conversationForEnquiry(docRow.enquiry_id, channel);
    const pdf = await pdfFor(docRow);
    if (channel === 'email') {
      const [id] = await outbox.sendReply(user, conv, {
        text: `${caption}\n\nPlease reply to this email if you have any questions.\n\nRegards,\n${user.name}\n${sellerName}`,
        files: [{ buffer: pdf, mime: 'application/pdf', fileName }],
        subject: `${type.label} ${docRow.doc_number} from ${sellerName}`,
      });
      const msg = await db.get('SELECT status, error FROM messages WHERE id = ?', [id]);
      result = { id, sent: msg.status !== 'failed', error: msg.error, via: 'email' };
    } else if (inbox.replyWindow(conv).open) {
      result = { ...(await outbox.sendWhatsAppDocument(user, conv, { buffer: pdf, fileName, caption })), via: 'attachment' };
    } else {
      const name = settings[docRow.doc_type === 'proforma' ? 'doc_proforma_template' : 'doc_quotation_template'];
      if (!name) throw new inbox.InboxError('No WhatsApp template is set for this document type (Billing settings). The visitor has not messaged in the last 24 hours, so only a template can be sent.');
      const link = docs.publicPdfUrl(docRow);
      if (!link) throw new inbox.InboxError('LISCO has no public address (PUBLIC_BASE_URL), so WhatsApp cannot download the PDF. Download it and share it, or send it by email.');
      const [stored] = outbox.storeFiles([{ buffer: pdf, fileName, mime: 'application/pdf' }]);
      result = {
        ...(await outbox.sendTemplate(user, conv, {
          name,
          language: settings.doc_template_language || 'en',
          params: [customerName, docRow.doc_number, sellerName],
          headerDocument: { link, filename: fileName },
          attachment: stored,
        })),
        via: 'template',
      };
    }
  } catch (err) {
    if (!(err instanceof inbox.InboxError) && !outbox.channelError(err)) console.error('[documents] send', err);
    result = { sent: false, error: err instanceof inbox.InboxError || outbox.channelError(err) ? err.message : 'Could not send the document' };
  }
  if (result.sent) {
    await db.run(
      "UPDATE sales_documents SET status = 'sent', send_error = '', conversation_id = ?, message_id = ?, sent_via = ?, sent_by = ?, sent_at = ?, updated_at = ? WHERE id = ?",
      [conv.id, result.id, channel, user.id, ts, ts, docRow.id]
    );
    await logActivity({ actorUserId: user.id, entityType: 'document', entityId: docRow.id, action: 'document_sent', details: { number: docRow.doc_number, channel, via: result.via } });
    return { sent: true, via: result.via, channel, conversationId: Number(conv.id) };
  }
  await db.run("UPDATE sales_documents SET status = 'failed', send_error = ?, sent_via = ?, conversation_id = ?, updated_at = ? WHERE id = ?",
    [String(result.error || 'Not sent').slice(0, 500), channel, conv ? conv.id : null, ts, docRow.id]);
  return { sent: false, error: result.error, channel };
}

function sendChannel(b) {
  return b && b.channel === 'email' ? 'email' : 'whatsapp';
}

router.post('/', requireAuth, async (req, res) => {
  try {
    const b = req.body || {};
    const type = b.type;
    if (!docs.DOC_TYPES[type]) throw new InputError('Choose quotation or proforma invoice');
    let enquiry;
    let sourceId = null;
    if (b.fromId) {
      const { docRow, enquiry: en } = await documentFor(b.fromId, req.user);
      enquiry = en;
      sourceId = docRow.id;
    } else {
      enquiry = await enquiryFor(b.enquiryId, req.user);
    }
    const docId = await createDocument({ type, enquiry, body: b, user: req.user, sourceId });
    await logActivity({ actorUserId: req.user.id, entityType: 'document', entityId: docId, action: 'document_created', details: { type, enquiryId: enquiry.id }, ipAddress: req.ip });
    let docRow = await db.get('SELECT * FROM sales_documents WHERE id = ?', [docId]);
    let send = null;
    if (b.send === true || b.send === 'true') {
      send = await sendDocument(docRow, req.user, sendChannel(b));
      docRow = await db.get('SELECT * FROM sales_documents WHERE id = ?', [docId]);
    }
    res.status(201).json({ document: view(docRow), send });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// List, detail, PDF, send
// ---------------------------------------------------------------------------

router.get('/', requireAuth, async (req, res) => {
  try {
    let where = ' WHERE 1=1';
    const params = [];
    if (req.user.role !== 'admin') {
      where += ' AND en.salesperson_id = ?';
      params.push(req.user.id);
    } else if (req.query.salespersonId) {
      where += ' AND en.salesperson_id = ?';
      params.push(Number(req.query.salespersonId));
    }
    if (req.query.enquiryId) {
      where += ' AND d.enquiry_id = ?';
      params.push(Number(req.query.enquiryId));
    }
    const type = queryString(req.query.type);
    if (type && docs.DOC_TYPES[type]) {
      where += ' AND d.doc_type = ?';
      params.push(type);
    }
    const status = queryString(req.query.status);
    if (status) {
      where += ' AND d.status = ?';
      params.push(status);
    }
    const search = queryString(req.query.search).trim();
    if (search) {
      where += ' AND (d.doc_number LIKE ? OR d.customer_company LIKE ? OR d.customer_name LIKE ? OR en.enquiry_code LIKE ?)';
      const s = `%${search}%`;
      params.push(s, s, s, s);
    }
    const rows = await db.query(
      `SELECT d.*, en.enquiry_code, u.name AS salesperson_name, cu.name AS created_by_name
       FROM sales_documents d
       JOIN enquiries en ON en.id = d.enquiry_id
       JOIN users u ON u.id = en.salesperson_id
       LEFT JOIN users cu ON cu.id = d.created_by
       ${where}
       ORDER BY d.id DESC LIMIT 500`,
      params
    );
    res.json({
      documents: rows.map((r) => view(r, { enquiryCode: r.enquiry_code, salespersonName: r.salesperson_name, createdByName: r.created_by_name })),
    });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/:id', requireAuth, async (req, res) => {
  try {
    const { docRow, enquiry } = await documentFor(req.params.id, req.user);
    const items = await itemsOf(docRow.id);
    res.json({ document: view(docRow, { enquiryCode: enquiry.enquiry_code }), items });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/:id/pdf', requireAuth, async (req, res) => {
  try {
    const { docRow } = await documentFor(req.params.id, req.user);
    const pdf = await pdfFor(docRow);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${docRow.doc_number}.pdf"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(pdf);
  } catch (err) {
    fail(res, err);
  }
});

router.post('/:id/send', requireAuth, async (req, res) => {
  try {
    const { docRow } = await documentFor(req.params.id, req.user);
    const send = await sendDocument(docRow, req.user, sendChannel(req.body));
    const updated = await db.get('SELECT * FROM sales_documents WHERE id = ?', [docRow.id]);
    res.status(send.sent ? 200 : 502).json({ document: view(updated), send, error: send.sent ? undefined : send.error });
  } catch (err) {
    fail(res, err);
  }
});

// WhatsApp downloads the PDF of a template message from here, so it has no login. The 48-hex-digit
// token in the address is the only key; it is never listed anywhere.
publicRouter.get('/:token/:name', async (req, res) => {
  try {
    const token = String(req.params.token || '');
    if (!/^[a-f0-9]{48}$/.test(token)) return res.status(404).end();
    const docRow = await db.get('SELECT * FROM sales_documents WHERE public_token = ?', [token]);
    if (!docRow) return res.status(404).end();
    const pdf = await pdfFor(docRow);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${docRow.doc_number}.pdf"`);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('X-Robots-Tag', 'noindex');
    return res.send(pdf);
  } catch (err) {
    console.error('[documents] public pdf', err);
    return res.status(500).end();
  }
});

router.publicRouter = publicRouter;
module.exports = router;
