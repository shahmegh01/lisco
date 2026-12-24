// Sales documents: quotations, proforma invoices, tax invoices and credit notes.
//
// The flow: quotation -> (accepted) -> proforma invoice -> tax invoice -> credit note. A quotation
// or proforma is never edited once made: it is revised (QT-...-R1) instead, and a tax invoice is
// locked (GST) and can only be cancelled or reduced with a credit note.
//
// A salesperson works only on their own visitors' documents; an admin on everyone's. Only an
// admin records payments, issues credit notes and cancels tax invoices.
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const multer = require('multer');
const db = require('../db');
const config = require('../config');
const inbox = require('../utils/inbox');
const outbox = require('../utils/outbox');
const docs = require('../utils/documents');
const sales = require('../utils/sales');
const print = require('../utils/printTemplates');
const branches = require('../utils/branches');
const { logActivity } = require('../utils/activity');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { InputError, text, isUniqueViolation, queryString, EMAIL_FORMAT_RE } = require('../utils/validate');
const { authorizeEnquiryAccess } = require('./enquiries');

const router = express.Router();
const publicRouter = express.Router();
const { nowStr } = sales;

function fail(res, err) {
  if (err instanceof InputError || err instanceof docs.DocumentError || err instanceof print.TemplateError) return res.status(err.status).json({ error: err.message });
  if (err instanceof inbox.InboxError) return res.status(err.status || 400).json({ error: err.message });
  if (outbox.channelError(err)) return res.status(err.status || 502).json({ error: err.message });
  console.error('[documents]', err);
  return res.status(500).json({ error: 'Something went wrong with this document. Please try again.' });
}

function addDays(days) {
  const d = new Date(Date.now() + 5.5 * 3600000);
  d.setUTCDate(d.getUTCDate() + days);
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
    customerId: docRow.customer_id || null,
    sourceDocumentId: docRow.source_document_id,
    revisionOfId: docRow.revision_of_id || null,
    revisionNo: Number(docRow.revision_no || 0),
    status: docRow.status,
    stage: docRow.stage,
    stageLabel: docs.STAGE_LABELS[docRow.stage] || docRow.stage,
    stageReason: docRow.stage_reason || '',
    stageAt: docRow.stage_at || null,
    error: docRow.send_error || '',
    customer: {
      name: docRow.customer_name, company: docRow.customer_company, gstin: docRow.customer_gstin,
      address: docRow.customer_address, state: docRow.customer_state, phone: docRow.customer_phone, email: docRow.customer_email,
      shippingAddress: docRow.shipping_address || '', shippingState: docRow.shipping_state || '',
    },
    supplyType: docRow.supply_type,
    currency: docRow.currency_code || 'INR',
    exchangeRate: Number(docRow.exchange_rate || 1),
    totals: {
      subtotal: Number(docRow.subtotal), discount: Number(docRow.discount_total), taxable: Number(docRow.taxable_total),
      cgst: Number(docRow.cgst_total), sgst: Number(docRow.sgst_total), igst: Number(docRow.igst_total), grand: Number(docRow.grand_total),
      grandInr: Number(docRow.grand_total_inr || docRow.grand_total),
    },
    amountPaid: Number(docRow.amount_paid || 0),
    paymentStatus: docRow.payment_status || '',
    printTemplateId: docRow.print_template_id || null,
    validUntil: docRow.valid_until,
    notes: docRow.notes || '',
    terms: docRow.terms || '',
    reason: docRow.reason || '',
    createdAt: docRow.created_at,
    sentAt: docRow.sent_at,
    conversationId: docRow.conversation_id || null,
    sentVia: docRow.sent_via || null,
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// Settings: company, bank, defaults per document type, WhatsApp templates, logo and signature
// ---------------------------------------------------------------------------

router.get('/settings', requireAuth, requireAdmin, async (req, res) => {
  try {
    const settings = await docs.getSettings();
    res.json({ settings, states: Object.values(docs.GST_STATES), publicBaseUrl: config.publicBaseUrl, printEngine: print.printAvailable() ? 'chrome' : 'builtin' });
  } catch (err) {
    fail(res, err);
  }
});

const SETTING_LIMITS = {
  seller_name: 160, seller_gstin: 15, seller_address: 400, seller_state: 60, seller_phone: 40, seller_email: 160,
  seller_website: 200, bank_name: 120, bank_account_name: 160, bank_account_number: 34, bank_ifsc: 11, bank_branch: 120,
  upi_id: 80, quotation_validity_days: 3, proforma_validity_days: 3, invoice_due_days: 3,
  quotation_terms: 4000, proforma_terms: 4000, invoice_terms: 4000,
  doc_quotation_template: 120, doc_proforma_template: 120, doc_invoice_template: 120, doc_credit_note_template: 120, doc_template_language: 10,
  doc_quotation_template_language: 10, doc_proforma_template_language: 10, doc_invoice_template_language: 10, doc_credit_note_template_language: 10,
};

async function saveSetting(key, value) {
  const ts = nowStr();
  const existing = await db.get('SELECT setting_key FROM app_settings WHERE setting_key = ?', [key]);
  if (existing) await db.run('UPDATE app_settings SET setting_value = ?, updated_at = ? WHERE setting_key = ?', [value, ts, key]);
  else await db.run('INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)', [key, value, ts]);
}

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
    for (const k of ['quotation_validity_days', 'proforma_validity_days', 'invoice_due_days']) {
      if (updates[k] !== undefined && (!/^\d{1,3}$/.test(updates[k]) || Number(updates[k]) > 365)) throw new InputError('Days must be 0 to 365');
    }
    for (const k of ['doc_quotation_template', 'doc_proforma_template', 'doc_invoice_template', 'doc_credit_note_template']) {
      if (updates[k] && !/^[a-z0-9_]+$/.test(updates[k])) throw new InputError('Template names use lowercase letters, numbers and _ only');
    }
    for (const k of Object.keys(updates).filter((x) => x.endsWith('_language'))) {
      if (updates[k] && !/^[a-z]{2,3}(_[A-Za-z]{2,4})?$/.test(updates[k])) throw new InputError('Language must be a WhatsApp language code, e.g. en, en_US, hi or gu');
    }
    for (const [k, v] of Object.entries(updates)) await saveSetting(k, v);
    await branches.syncDefaultsFromSettings(Object.keys(updates));
    await logActivity({ actorUserId: req.user.id, entityType: 'settings', action: 'billing_settings_updated', details: { keys: Object.keys(updates) }, ipAddress: req.ip });
    res.json({ ok: true, settings: await docs.getSettings() });
  } catch (err) {
    fail(res, err);
  }
});

// Logo and signature: PNG, JPG or WebP up to 500 KB, kept in data/branding (not public).
const brandingUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 500 * 1024 },
  fileFilter: (req, file, cb) => cb(null, ['image/png', 'image/jpeg', 'image/webp'].includes(file.mimetype)),
});
const BRANDING_KINDS = { logo: 'seller_logo_file', signature: 'seller_signature_file' };

router.post('/settings/branding/:kind', requireAuth, requireAdmin, (req, res, next) => {
  brandingUpload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'The image must be 500 KB or smaller' : 'Could not read the image' });
    return next();
  });
}, async (req, res) => {
  try {
    const key = BRANDING_KINDS[req.params.kind];
    if (!key) throw new InputError('Unknown image', 404);
    if (!req.file) throw new InputError('Choose a PNG, JPG or WebP image');
    const ext = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[req.file.mimetype];
    fs.mkdirSync(print.BRANDING_DIR, { recursive: true });
    for (const e of ['png', 'jpg', 'webp']) {
      const old = path.join(print.BRANDING_DIR, `${req.params.kind}.${e}`);
      if (fs.existsSync(old)) fs.unlinkSync(old);
    }
    const fileName = `${req.params.kind}.${ext}`;
    fs.writeFileSync(path.join(print.BRANDING_DIR, fileName), req.file.buffer);
    await saveSetting(key, fileName);
    await logActivity({ actorUserId: req.user.id, entityType: 'settings', action: `branding_${req.params.kind}_updated`, ipAddress: req.ip });
    res.json({ ok: true, file: fileName });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/settings/branding/:kind', requireAuth, requireAdmin, async (req, res) => {
  try {
    const key = BRANDING_KINDS[req.params.kind];
    if (!key) throw new InputError('Unknown image', 404);
    const settings = await docs.getSettings();
    const fileName = settings[key];
    const file = fileName ? path.join(print.BRANDING_DIR, fileName) : '';
    if (!file || !fs.existsSync(file)) {
      // ?optional=1: "no image" is a normal answer (the profile menu asks on every page load).
      if (req.query.optional === '1') return res.status(204).end();
      return res.status(404).json({ error: 'No image yet' });
    }
    res.setHeader('Content-Type', print.IMAGE_MIME[fileName.split('.').pop()]);
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(fs.readFileSync(file));
  } catch (err) {
    return fail(res, err);
  }
});

router.delete('/settings/branding/:kind', requireAuth, requireAdmin, async (req, res) => {
  try {
    const key = BRANDING_KINDS[req.params.kind];
    if (!key) throw new InputError('Unknown image', 404);
    const settings = await docs.getSettings();
    if (settings[key]) {
      const file = path.join(print.BRANDING_DIR, settings[key]);
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    await saveSetting(key, '');
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// Lookups used by the form
// ---------------------------------------------------------------------------

async function taxTemplates() {
  const rows = await db.query('SELECT id, name, gst_rate, is_default, is_active FROM tax_templates ORDER BY gst_rate, name, id');
  return rows.map((r) => ({ id: Number(r.id), name: r.name, rate: Number(r.gst_rate), isDefault: Boolean(Number(r.is_default)), isActive: Boolean(Number(r.is_active)) }));
}

async function defaultTax() {
  const all = await taxTemplates();
  return all.find((t) => t.isDefault && t.isActive) || all.find((t) => t.isActive && t.rate === 18) || all.find((t) => t.isActive) || null;
}

function customerFromRecord(c) {
  return {
    name: c.contact_name || '', company: c.company_name || '', gstin: c.gstin || '', address: c.billing_address || '',
    state: c.billing_state || '', phone: c.phone || '', email: c.email || '',
    shippingAddress: c.shipping_address || '', shippingState: c.shipping_state || '',
  };
}

function itemsFromDocument(rows) {
  return rows.map((i) => ({
    product_id: i.product_id, name: i.name, hsn_code: i.hsn_code, quantity: Number(i.quantity), unit_label: i.unit_label,
    unit_price: Number(i.unit_price), discount_pct: Number(i.discount_pct), gst_rate: Number(i.gst_rate),
    tax_template_id: i.tax_template_id ? Number(i.tax_template_id) : null,
  }));
}

// What may be made from a document: type -> allowed source types.
const CONVERSIONS = {
  proforma: ['quotation'],
  invoice: ['quotation', 'proforma'],
  credit_note: ['invoice'],
};

// Checks that `type` can be made from `source` (a conversion) or that it is a revision.
function checkSource(type, source, mode, user) {
  const label = docs.DOC_TYPES[source.doc_type].label.toLowerCase();
  if (mode === 'revise') {
    if (source.doc_type !== type) throw new InputError('A revision has the same type as the original');
    if (!['quotation', 'proforma'].includes(type)) throw new InputError('Tax invoices and credit notes cannot be revised. Cancel it or issue a credit note.');
    if (source.stage === 'revised') throw new InputError(`This ${label} was already revised. Revise the newest version.`);
    if (type === 'proforma' && source.stage !== 'open') throw new InputError(`This proforma invoice is ${docs.STAGE_LABELS[source.stage].toLowerCase()} and cannot be revised`);
    return;
  }
  if (!(CONVERSIONS[type] || []).includes(source.doc_type)) {
    throw new InputError(`A ${docs.DOC_TYPES[type].label.toLowerCase()} cannot be made from a ${label}`);
  }
  if (type === 'credit_note' && user.role !== 'admin') throw new InputError('Only an admin can issue a credit note', 403);
  if (source.doc_type === 'quotation' && ['rejected', 'revised'].includes(source.stage)) {
    throw new InputError(source.stage === 'rejected' ? 'This quotation was rejected. Reopen it first.' : 'This quotation was revised. Use the newest version.');
  }
  if (source.doc_type === 'proforma' && source.stage !== 'open') {
    throw new InputError(`This proforma invoice is ${docs.STAGE_LABELS[source.stage].toLowerCase()}`);
  }
  if (source.doc_type === 'invoice' && source.stage !== 'issued') throw new InputError('This tax invoice was cancelled');
}

// ---------------------------------------------------------------------------
// Draft: everything the form needs, filled from the enquiry, the customer or a document.
// ---------------------------------------------------------------------------

router.get('/draft', requireAuth, async (req, res) => {
  try {
    const type = queryString(req.query.type) || 'quotation';
    if (!docs.DOC_TYPES[type]) throw new InputError('Unknown document type');
    const mode = queryString(req.query.mode) === 'revise' ? 'revise' : 'new';
    const settings = await docs.getSettings();
    let enquiry;
    let items;
    let customer;
    let customerId = null;
    let notes = '';
    let supplyType = 'auto';
    let currency = 'INR';
    let validUntil = null;
    let terms = null;
    let source = null;
    let templateId = null;
    let branchId = null;
    let bankAccountId = null;
    const fromId = Number(req.query.fromId || 0);
    if (fromId) {
      const { docRow, enquiry: en } = await documentFor(fromId, req.user);
      checkSource(type, docRow, mode, req.user);
      enquiry = en;
      source = docRow;
      items = itemsFromDocument(await itemsOf(docRow.id));
      customer = view(docRow).customer;
      customerId = docRow.customer_id || null;
      supplyType = docRow.supply_type;
      currency = docRow.currency_code || 'INR';
      branchId = docRow.company_branch_id || null;
      bankAccountId = docRow.bank_account_id || null;
      if (mode === 'revise') {
        notes = docRow.notes || '';
        terms = docRow.terms || '';
        validUntil = docRow.valid_until || null;
        templateId = docRow.print_template_id || null;
      } else {
        notes = docRow.notes ? `${docRow.notes}\n` : '';
        notes += `Against ${docs.DOC_TYPES[docRow.doc_type].label.toLowerCase()} ${docRow.doc_number}.`;
      }
    } else {
      if (type === 'credit_note') throw new InputError('A credit note is made from a tax invoice');
      enquiry = await enquiryFor(req.query.enquiryId, req.user);
      const lines = await db.query(
        `SELECT ep.product_id, COALESCE(NULLIF(ep.product_name, ''), p.name) AS name, ep.quantity,
                COALESCE(NULLIF(ep.unit_label, ''), p.unit_label, 'Unit') AS unit_label,
                COALESCE(p.unit_price, ep.unit_price, 0) AS unit_price,
                COALESCE(p.hsn_code, '') AS hsn_code, COALESCE(p.gst_rate, 18) AS gst_rate, p.tax_template_id
         FROM enquiry_products ep LEFT JOIN products p ON p.id = ep.product_id
         WHERE ep.enquiry_id = ? ORDER BY ep.id`,
        [enquiry.id]
      );
      items = lines.map((l) => ({
        product_id: l.product_id, name: l.name, hsn_code: l.hsn_code, quantity: Number(l.quantity) || 1,
        unit_label: l.unit_label, unit_price: Number(l.unit_price) || 0, discount_pct: 0, gst_rate: Number(l.gst_rate),
        tax_template_id: l.tax_template_id ? Number(l.tax_template_id) : null,
      }));
      let record = enquiry.customer_id ? await db.get('SELECT * FROM customers WHERE id = ?', [enquiry.customer_id]) : null;
      if (!record) {
        record = await sales.findMatchingCustomer({ phone: enquiry.whatsapp_number || enquiry.mobile, email: enquiry.email }, req.user);
        if (record && String(record.company_name || '').trim().toLowerCase() !== String(enquiry.company_name || '').trim().toLowerCase()) record = null;
      }
      if (record) {
        customerId = Number(record.id);
        customer = customerFromRecord(record);
        currency = record.currency_code || 'INR';
      } else {
        customer = {
          name: enquiry.contact_name || '', company: enquiry.company_name || '', gstin: '',
          address: [enquiry.address, enquiry.city, enquiry.pincode].filter(Boolean).join(', '),
          state: docs.normaliseState(enquiry.state), phone: enquiry.whatsapp_number || enquiry.mobile || '', email: enquiry.email || '',
          shippingAddress: '', shippingState: '',
        };
      }
    }
    const termsKey = { quotation: 'quotation_terms', proforma: 'proforma_terms', invoice: 'invoice_terms' }[type];
    const daysKey = { quotation: 'quotation_validity_days', proforma: 'proforma_validity_days', invoice: 'invoice_due_days' }[type];
    if (validUntil === null) {
      const days = daysKey ? Number(settings[daysKey]) || 0 : 0;
      validUntil = days ? addDays(days) : '';
    }
    if (terms === null) terms = termsKey ? settings[termsKey] : '';
    const products = await db.query(
      "SELECT id, name, sku, unit_price, unit_label, COALESCE(hsn_code, '') AS hsn_code, COALESCE(gst_rate, 18) AS gst_rate, tax_template_id FROM products WHERE is_active = 1 ORDER BY name, id"
    );
    const branchList = await branches.listBranches({ activeOnly: true });
    const bankList = await branches.listBanks({ activeOnly: true });
    if (branchId && !branchList.some((b) => b.id === Number(branchId))) branchId = null;
    if (bankAccountId && !bankList.some((b) => b.id === Number(bankAccountId))) bankAccountId = null;
    const chosen = await branches.sellerFor({ branchId, bankAccountId }, settings);
    const seller = chosen.seller;
    const missing = [];
    if (!seller.seller_name) missing.push('company name');
    if (!seller.seller_state) missing.push('company state');
    if (type === 'invoice' && !seller.seller_gstin) missing.push('company GSTIN');
    if ((type === 'proforma' || type === 'invoice') && !seller.bank_account_number) missing.push('bank details');
    let creditable = null;
    if (type === 'credit_note' && source) {
      const b = await sales.balanceOf(source);
      creditable = docs.round2(b.total - b.credited);
    }
    const templates = (await print.listTemplates({ docType: type, activeOnly: true })).map((t) => ({ id: Number(t.id), name: t.name, isDefault: Boolean(Number(t.is_default)) }));
    res.json({
      type,
      typeLabel: docs.DOC_TYPES[type].label,
      mode,
      source: source ? { id: source.id, number: source.doc_number, type: source.doc_type, typeLabel: docs.DOC_TYPES[source.doc_type].label, total: Number(source.grand_total) } : null,
      enquiry: { id: enquiry.id, code: enquiry.enquiry_code, country: enquiry.country || '' },
      customerId,
      customer,
      items,
      supplyType,
      currency,
      validUntil,
      dueLabel: docs.dueLabel(type),
      notes,
      terms,
      creditable,
      templateId: templateId || (templates.find((t) => t.isDefault) || templates[0] || {}).id || null,
      templates,
      sellerState: seller.seller_state,
      branches: branchList.map((b) => ({ id: b.id, name: b.name, legalName: b.legalName, gstin: b.gstin, state: b.state, isDefault: b.isDefault })),
      branchId: chosen.branch ? chosen.branch.id : null,
      banks: bankList.map((k) => ({ id: k.id, label: k.label, bankName: k.bankName, last4: k.last4, branchId: k.branchId, isDefault: k.isDefault })),
      bankAccountId: chosen.bank ? chosen.bank.id : null,
      states: Object.values(docs.GST_STATES),
      products: products.map((p) => ({ ...p, unit_price: Number(p.unit_price), gst_rate: Number(p.gst_rate), tax_template_id: p.tax_template_id ? Number(p.tax_template_id) : null })),
      taxes: (await taxTemplates()).filter((t) => t.isActive),
      defaultTaxId: ((await defaultTax()) || {}).id || null,
      currencies: (await docs.getCurrencies({ activeOnly: true })).map((c) => ({ code: c.code, name: c.name, symbol: c.symbol, rate: c.rate_to_inr })),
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

function parseItems(raw, taxesById) {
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
    // A chosen tax rate decides the GST %; without one the typed GST % is used.
    let gstRate;
    let taxId = null;
    let taxName = '';
    if (it.tax_template_id) {
      const t = taxesById.get(Number(it.tax_template_id));
      if (!t) throw new InputError(`Item ${n}: choose a valid tax rate`);
      gstRate = t.rate;
      taxId = t.id;
      taxName = t.name;
    } else {
      gstRate = num(it.gst_rate ?? 0, 'GST %', 0, 40);
      taxName = `GST ${gstRate}%`;
    }
    return {
      product_id: Number.isInteger(Number(it.product_id)) && Number(it.product_id) > 0 ? Number(it.product_id) : null,
      name: text(it.name, `Item ${n} name`, { max: 200, required: true }),
      hsn_code: text(it.hsn_code, `Item ${n} HSN`, { max: 20 }),
      quantity,
      unit_label: text(it.unit_label, `Item ${n} unit`, { max: 40 }) || 'Unit',
      unit_price: num(it.unit_price, 'price', 0, 1000000000),
      discount_pct: num(it.discount_pct ?? 0, 'discount', 0, 100),
      gst_rate: gstRate,
      tax_template_id: taxId,
      tax_name: taxName,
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
    shippingAddress: text(raw.shippingAddress, 'Delivery address', { max: 400 }),
    shippingState: docs.normaliseState(text(raw.shippingState, 'Delivery state', { max: 60 })),
  };
  if (!c.name && !c.company) throw new InputError('Enter the customer name or company');
  if (c.gstin && !docs.GSTIN_RE.test(c.gstin)) throw new InputError('Customer GSTIN is not valid (15 characters, e.g. 27ABCDE1234F1Z5)');
  if (c.gstin && !c.state) c.state = docs.stateFromGstin(c.gstin);
  if (c.email && !EMAIL_FORMAT_RE.test(c.email)) throw new InputError('Customer email is not valid');
  return c;
}

async function createDocument({ type, enquiry, body, user, source, mode }) {
  const settings = await docs.getSettings();
  const taxesById = new Map((await taxTemplates()).map((t) => [t.id, t]));
  const items = parseItems(body.items, taxesById);
  const customer = parseCustomer(body.customer);
  const requested = body.supplyType || 'auto';
  if (!docs.SUPPLY_TYPES.includes(requested)) throw new InputError('Unknown tax type');
  let chosen;
  try {
    chosen = await branches.sellerFor({ branchId: body.branchId, bankAccountId: body.bankAccountId }, settings);
  } catch (err) {
    throw new InputError(err.message);
  }
  const seller = chosen.seller;
  const supplyType = docs.resolveSupplyType(requested, seller.seller_state, { ...customer, country: enquiry.country });
  if (type === 'invoice' && supplyType !== 'export' && !seller.seller_gstin) {
    throw new InputError(chosen.branch && !chosen.branch.isDefault
      ? `Add the GSTIN of ${chosen.branch.name} in Settings > Company & bank before issuing a tax invoice from it`
      : 'Add your company GSTIN in Settings > Company & bank before issuing a tax invoice');
  }

  const currency = await docs.getCurrency(body.currency || 'INR');
  if (String(body.currency || 'INR').toUpperCase() !== currency.code) throw new InputError('Choose a valid currency');
  if (currency.code !== 'INR' && !Number(currency.is_active ?? 1)) throw new InputError(`${currency.code} is switched off in Settings > Currencies`);
  const exchangeRate = currency.code === 'INR' ? 1 : Number(currency.rate_to_inr);
  const { lines, totals } = docs.calculate(items, supplyType, { roundToUnit: currency.code === 'INR' });

  if (type === 'credit_note') {
    const b = await sales.balanceOf(source);
    const creditable = docs.round2(b.total - b.credited);
    if (totals.grand_total > creditable + 0.004) {
      throw new InputError(`A credit note can be at most ${docs.formatMoney(creditable, currency)}: the invoice total less earlier credit notes`);
    }
    if ((source.currency_code || 'INR') !== currency.code) throw new InputError('A credit note uses the same currency as its invoice');
  }
  const reason = text(body.reason, 'Reason', { max: 1000 });
  if (type === 'credit_note' && !reason) throw new InputError('Enter the reason for the credit note');

  const validUntil = text(body.validUntil, docs.dueLabel(type), { max: 10 });
  if (validUntil && !/^\d{4}-\d{2}-\d{2}$/.test(validUntil)) throw new InputError(`${docs.dueLabel(type)} must be a date`);
  const notes = text(body.notes, 'Notes', { max: 4000 });
  const terms = text(body.terms, 'Terms', { max: 4000 });
  let templateId = Number(body.templateId) || null;
  if (templateId) {
    const t = await db.get('SELECT id FROM print_templates WHERE id = ? AND doc_type = ? AND is_active = 1', [templateId, type]);
    if (!t) throw new InputError('Choose a valid print design');
  }

  // The customer record: the chosen one is updated (unless asked not to), otherwise one is made.
  let customerId = Number(body.customerId) || null;
  customerId = await sales.saveDocumentCustomer({
    customerId, customer, enquiry, user, save: body.saveCustomer !== false, country: enquiry.country || 'India', currency: currency.code,
  });

  let revisionOfId = null;
  let revisionNo = 0;
  let fixedNumber = null;
  if (mode === 'revise') {
    revisionOfId = source.revision_of_id || source.id;
    const root = await db.get('SELECT doc_number FROM sales_documents WHERE id = ?', [revisionOfId]);
    const last = await db.get('SELECT MAX(revision_no) AS n FROM sales_documents WHERE id = ? OR revision_of_id = ?', [revisionOfId, revisionOfId]);
    revisionNo = Number(last.n || 0) + 1;
    fixedNumber = docs.revisionNumber(root.doc_number, revisionNo);
  }
  const stage = docs.FIRST_STAGE[type];
  const paymentStatus = ['proforma', 'invoice'].includes(type) ? 'unpaid' : '';

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const number = fixedNumber || await docs.nextNumber(type);
    try {
      const docId = await db.transaction(async () => {
        const result = await db.run(
          `INSERT INTO sales_documents (doc_type, doc_number, enquiry_id, customer_id, source_document_id, revision_of_id, revision_no, created_by, status, stage,
             customer_name, customer_company, customer_gstin, customer_address, customer_state, customer_phone, customer_email, shipping_address, shipping_state,
             supply_type, currency_code, exchange_rate, subtotal, discount_total, taxable_total, cgst_total, sgst_total, igst_total, grand_total, grand_total_inr,
             payment_status, print_template_id, valid_until, notes, terms, reason, seller_json, public_token, created_at, company_branch_id, bank_account_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'created', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [type, number, enquiry.id, customerId, source && mode !== 'revise' ? source.id : (source ? source.source_document_id || null : null), revisionOfId, revisionNo, user.id, stage,
            customer.name, customer.company, customer.gstin, customer.address, customer.state, customer.phone, customer.email, customer.shippingAddress, customer.shippingState,
            supplyType, currency.code, exchangeRate, totals.subtotal, totals.discount_total, totals.taxable_total, totals.cgst_total, totals.sgst_total, totals.igst_total,
            totals.grand_total, docs.round2(totals.grand_total * exchangeRate),
            paymentStatus, templateId, validUntil, notes, terms, reason, JSON.stringify(seller), docs.newToken(), nowStr(),
            chosen.branch ? chosen.branch.id : null, chosen.bank && ['proforma', 'invoice'].includes(type) ? chosen.bank.id : null]
        );
        const id = result.insertId ?? result.lastInsertRowid ?? result.lastID;
        for (const l of lines) {
          await db.run(
            `INSERT INTO sales_document_items (document_id, product_id, name, hsn_code, quantity, unit_label, unit_price, discount_pct, gst_rate, tax_template_id, tax_name, taxable_amount, tax_amount, line_total)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [id, l.product_id, l.name, l.hsn_code, l.quantity, l.unit_label, l.unit_price, l.discount_pct, l.gst_rate, l.tax_template_id, l.tax_name, l.taxable_amount, l.tax_amount, l.line_total]
          );
        }
        // What making this document means for the one it came from.
        if (source) {
          let next = null;
          if (mode === 'revise') next = 'revised';
          else if (source.doc_type === 'quotation') next = 'accepted';
          else if (source.doc_type === 'proforma' && type === 'invoice') next = 'invoiced';
          if (next && next !== source.stage) {
            await db.run('UPDATE sales_documents SET stage = ?, stage_at = ?, stage_by = ?, updated_at = ? WHERE id = ?', [next, nowStr(), user.id, nowStr(), source.id]);
          }
        }
        return Number(id);
      });
      if (source && source.doc_type === 'invoice') await sales.refreshPaymentStatus(source.id);
      if (type === 'invoice') await sales.refreshPaymentStatus(docId);
      return docId;
    } catch (err) {
      if (!isUniqueViolation(err) || attempt === 4 || fixedNumber) throw err;
    }
  }
  throw new docs.DocumentError('Could not number the document. Please try again.', 500);
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

async function printExtras(docRow) {
  const en = await db.get(
    `SELECT en.enquiry_code, u.name AS salesperson_name, u.phone AS salesperson_phone, ex.name AS exhibition_name
     FROM enquiries en JOIN users u ON u.id = en.salesperson_id JOIN exhibitions ex ON ex.id = en.exhibition_id WHERE en.id = ?`,
    [docRow.enquiry_id]
  );
  let sourceNumber = '';
  let sourceLabel = '';
  if (docRow.source_document_id) {
    const src = await db.get('SELECT doc_number, doc_type FROM sales_documents WHERE id = ?', [docRow.source_document_id]);
    if (src) {
      sourceNumber = src.doc_number;
      sourceLabel = docRow.doc_type === 'credit_note' ? 'Against invoice' : `Against ${docs.DOC_TYPES[src.doc_type].label.toLowerCase()}`;
    }
  }
  const balance = ['proforma', 'invoice'].includes(docRow.doc_type) ? await sales.balanceOf(docRow) : null;
  return {
    settings: await docs.getSettings(),
    currency: await docs.getCurrency(docRow.currency_code || 'INR'),
    enquiryCode: en?.enquiry_code,
    salespersonName: en?.salesperson_name,
    salespersonPhone: en?.salesperson_phone,
    exhibitionName: en?.exhibition_name,
    sourceNumber,
    sourceLabel,
    paid: balance ? balance.paid : 0,
    credited: balance ? balance.credited : 0,
  };
}

// The document's print design through Chrome; the built-in PDF if this server cannot print HTML.
async function pdfFor(docRow, { receipt = null } = {}) {
  const items = await itemsOf(docRow.id);
  const extra = await printExtras(docRow);
  if (receipt) extra.receipt = receipt;
  try {
    const template = await print.templateFor(receipt ? 'receipt' : docRow.doc_type, receipt ? null : docRow.print_template_id);
    const html = print.documentHtml(template, print.buildContext(docRow, items, extra));
    const pdf = await print.htmlToPdf(html, { footer: receipt ? receipt.receipt_number : docRow.doc_number });
    if (pdf) return pdf;
  } catch (err) {
    console.error('[documents] print template failed, using the built-in design:', err.message);
  }
  if (receipt) {
    return docs.renderReceiptPdf(docRow, receipt, { currency: extra.currency, paid: extra.paid, balance: docs.round2(Math.max(0, Number(docRow.grand_total) - extra.paid - extra.credited)) });
  }
  return docs.renderPdf(docRow, items, {
    enquiryCode: extra.enquiryCode,
    salespersonName: [extra.salespersonName, extra.salespersonPhone].filter(Boolean).join(', '),
    exhibitionName: extra.exhibitionName,
    sourceNumber: extra.sourceNumber,
    sourceLabel: extra.sourceLabel,
    currency: extra.currency,
  });
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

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
    if (docRow.stage === 'cancelled') throw new inbox.InboxError('This document was cancelled, so it cannot be sent');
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
      const name = settings[`doc_${docRow.doc_type}_template`];
      if (!name) throw new inbox.InboxError(`No WhatsApp template is set for ${type.plural.toLowerCase()} (Settings > Documents). The visitor has not messaged in the last 24 hours, so only a template can be sent. Send it by email or download it instead.`);
      const link = docs.publicPdfUrl(docRow);
      if (!link) throw new inbox.InboxError('LISCO has no public address (PUBLIC_BASE_URL), so WhatsApp cannot download the PDF. Download it and share it, or send it by email.');
      const [stored] = outbox.storeFiles([{ buffer: pdf, fileName, mime: 'application/pdf' }]);
      result = {
        ...(await outbox.sendTemplate(user, conv, {
          name,
          language: settings[`doc_${docRow.doc_type}_template_language`] || settings.doc_template_language || 'en',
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
    if (!docs.DOC_TYPES[type]) throw new InputError('Choose quotation, proforma invoice, tax invoice or credit note');
    const mode = b.mode === 'revise' ? 'revise' : 'new';
    let enquiry;
    let source = null;
    if (b.fromId) {
      const { docRow, enquiry: en } = await documentFor(b.fromId, req.user);
      checkSource(type, docRow, mode, req.user);
      enquiry = en;
      source = docRow;
    } else {
      if (type === 'credit_note') throw new InputError('A credit note is made from a tax invoice');
      if (mode === 'revise') throw new InputError('Choose the document to revise');
      enquiry = await enquiryFor(b.enquiryId, req.user);
    }
    const docId = await createDocument({ type, enquiry, body: b, user: req.user, source, mode });
    await logActivity({
      actorUserId: req.user.id, entityType: 'document', entityId: docId, action: mode === 'revise' ? 'document_revised' : 'document_created',
      details: { type, enquiryId: enquiry.id, from: source ? source.doc_number : undefined }, ipAddress: req.ip,
    });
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
// List and summary
// ---------------------------------------------------------------------------

async function listFilter(q, user) {
  let where = ' WHERE 1=1';
  const params = [];
  if (user.role !== 'admin') {
    where += ' AND en.salesperson_id = ?';
    params.push(user.id);
  } else if (q.salespersonId) {
    where += ' AND en.salesperson_id = ?';
    params.push(Number(q.salespersonId));
  }
  const num = (k, col) => {
    if (q[k]) { where += ` AND ${col} = ?`; params.push(Number(q[k])); }
  };
  num('enquiryId', 'd.enquiry_id');
  num('customerId', 'd.customer_id');
  num('exhibitionId', 'en.exhibition_id');
  const type = queryString(q.type);
  if (type && docs.DOC_TYPES[type]) { where += ' AND d.doc_type = ?'; params.push(type); }
  const status = queryString(q.status);
  if (status) { where += ' AND d.status = ?'; params.push(status); }
  const stage = queryString(q.stage);
  if (stage) { where += ' AND d.stage = ?'; params.push(stage); }
  const pay = queryString(q.paymentStatus);
  if (pay === 'due') where += " AND d.payment_status IN ('unpaid', 'partial') AND d.stage NOT IN ('cancelled', 'revised', 'invoiced')";
  else if (pay) { where += ' AND d.payment_status = ?'; params.push(pay); }
  if (queryString(q.current) === '1') where += " AND d.stage <> 'revised'";
  const from = queryString(q.from);
  if (/^\d{4}-\d{2}-\d{2}$/.test(from)) { where += ' AND d.created_at >= ?'; params.push(`${from} 00:00:00`); }
  const to = queryString(q.to);
  if (/^\d{4}-\d{2}-\d{2}$/.test(to)) { where += ' AND d.created_at <= ?'; params.push(`${to} 23:59:59`); }
  const search = queryString(q.search).trim();
  if (search) {
    where += ' AND (d.doc_number LIKE ? OR d.customer_company LIKE ? OR d.customer_name LIKE ? OR en.enquiry_code LIKE ? OR d.customer_gstin LIKE ?)';
    const s = `%${search}%`;
    params.push(s, s, s, s, s);
  }
  return { where, params };
}

router.get('/', requireAuth, async (req, res) => {
  try {
    await sales.expireQuotations();
    const { where, params } = await listFilter(req.query, req.user);
    const rows = await db.query(
      `SELECT d.*, en.enquiry_code, u.name AS salesperson_name, cu.name AS created_by_name, ex.name AS exhibition_name
       FROM sales_documents d
       JOIN enquiries en ON en.id = d.enquiry_id
       JOIN users u ON u.id = en.salesperson_id
       JOIN exhibitions ex ON ex.id = en.exhibition_id
       LEFT JOIN users cu ON cu.id = d.created_by
       ${where}
       ORDER BY d.id DESC LIMIT 500`,
      params
    );
    res.json({
      documents: rows.map((r) => view(r, {
        enquiryCode: r.enquiry_code, salespersonName: r.salesperson_name, createdByName: r.created_by_name, exhibitionName: r.exhibition_name,
        balance: ['proforma', 'invoice'].includes(r.doc_type) && !['cancelled', 'revised', 'invoiced'].includes(r.stage)
          ? docs.round2(Math.max(0, Number(r.grand_total) - Number(r.amount_paid || 0))) : null,
      })),
    });
  } catch (err) {
    fail(res, err);
  }
});

// Counts for the tabs and badges of the documents page.
router.get('/summary', requireAuth, async (req, res) => {
  try {
    await sales.expireQuotations();
    const { where, params } = await listFilter({ salespersonId: req.query.salespersonId }, req.user);
    const rows = await db.query(
      `SELECT d.doc_type, d.stage, d.payment_status, COUNT(*) AS n
       FROM sales_documents d JOIN enquiries en ON en.id = d.enquiry_id ${where}
       GROUP BY d.doc_type, d.stage, d.payment_status
       ORDER BY d.doc_type, d.stage, d.payment_status`,
      params
    );
    const out = {};
    for (const t of Object.keys(docs.DOC_TYPES)) out[t] = { total: 0, stages: {}, due: 0 };
    for (const r of rows) {
      const o = out[r.doc_type];
      if (!o) continue;
      const n = Number(r.n);
      if (r.stage !== 'revised') o.total += n;
      o.stages[r.stage] = (o.stages[r.stage] || 0) + n;
      if (['unpaid', 'partial'].includes(r.payment_status) && !['cancelled', 'revised', 'invoiced'].includes(r.stage)) o.due += n;
    }
    res.json({ summary: out });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// Detail: the document, its family, payments, history and what can be done next.
// ---------------------------------------------------------------------------

const ACTIVITY_LABELS = {
  document_created: 'Created', document_revised: 'Created as a revision', document_sent: 'Sent', document_accepted: 'Marked accepted',
  document_rejected: 'Marked rejected', document_reopened: 'Reopened', document_cancelled: 'Cancelled', payment_recorded: 'Payment recorded',
  payment_deleted: 'Payment removed',
};

router.get('/:id', requireAuth, async (req, res) => {
  try {
    await sales.expireQuotations();
    const { docRow, enquiry } = await documentFor(req.params.id, req.user);
    const items = await itemsOf(docRow.id);
    const rootId = docRow.revision_of_id || docRow.id;
    const brief = (r) => ({ id: r.id, type: r.doc_type, typeLabel: docs.DOC_TYPES[r.doc_type].label, number: r.doc_number, stage: r.stage, stageLabel: docs.STAGE_LABELS[r.stage], grand: Number(r.grand_total), currency: r.currency_code || 'INR', createdAt: r.created_at });
    const family = await db.query('SELECT * FROM sales_documents WHERE id = ? OR revision_of_id = ? ORDER BY revision_no, id', [rootId, rootId]);
    const derived = await db.query('SELECT * FROM sales_documents WHERE source_document_id = ? ORDER BY id', [docRow.id]);
    const source = docRow.source_document_id ? await db.get('SELECT * FROM sales_documents WHERE id = ?', [docRow.source_document_id]) : null;
    const balance = ['proforma', 'invoice'].includes(docRow.doc_type) ? await sales.balanceOf(docRow) : null;
    const payIds = [docRow.id];
    if (docRow.doc_type === 'invoice' && source && source.doc_type === 'proforma') payIds.push(source.id);
    const payments = balance ? await db.query(
      `SELECT p.*, u.name AS recorded_by_name, d.doc_number AS against_number FROM payments p
       LEFT JOIN users u ON u.id = p.recorded_by JOIN sales_documents d ON d.id = p.document_id
       WHERE p.document_id IN (${payIds.map(() => '?').join(',')}) ORDER BY p.paid_on, p.id`, payIds) : [];
    const familyIds = family.map((f) => f.id);
    const logs = await db.query(
      `SELECT a.action, a.details_json, a.created_at, u.name AS actor FROM activity_logs a LEFT JOIN users u ON u.id = a.actor_user_id
       WHERE a.entity_type = 'document' AND a.entity_id = ? ORDER BY a.id`, [docRow.id]);
    const owner = await db.get('SELECT name FROM users WHERE id = ?', [docRow.created_by]);
    res.json({
      document: view(docRow, { enquiryCode: enquiry.enquiry_code, exhibitionName: enquiry.exhibition_name, salespersonName: enquiry.salesperson_name, createdByName: owner ? owner.name : '' }),
      items: items.map((i) => ({ ...i, quantity: Number(i.quantity), unit_price: Number(i.unit_price), discount_pct: Number(i.discount_pct), gst_rate: Number(i.gst_rate), taxable_amount: Number(i.taxable_amount), tax_amount: Number(i.tax_amount), line_total: Number(i.line_total) })),
      source: source ? brief(source) : null,
      revisions: family.length > 1 ? family.map(brief) : [],
      derived: derived.filter((d) => !familyIds.includes(d.id)).map(brief),
      balance,
      payments: payments.map((p) => ({
        id: p.id, receiptNumber: p.receipt_number, amount: Number(p.amount), currency: p.currency_code, mode: p.mode, modeLabel: docs.PAYMENT_MODES[p.mode] || p.mode,
        reference: p.reference || '', paidOn: p.paid_on, notes: p.notes || '', recordedBy: p.recorded_by_name || '', againstNumber: p.against_number,
      })),
      history: logs.map((l) => {
        let details = {};
        try { details = JSON.parse(l.details_json || '{}') || {}; } catch { details = {}; }
        return { action: l.action, label: ACTIVITY_LABELS[l.action] || l.action, at: l.created_at, by: l.actor || '', details };
      }),
      actions: sales.allowedActions(docRow, req.user, balance),
    });
  } catch (err) {
    fail(res, err);
  }
});

// Accept, reject or reopen a quotation; cancel a proforma, tax invoice or credit note.
const STAGE_ACTIONS = {
  accept: { to: 'accepted', log: 'document_accepted' },
  reject: { to: 'rejected', log: 'document_rejected', needsReason: true },
  reopen: { to: 'open', log: 'document_reopened' },
  cancel: { to: 'cancelled', log: 'document_cancelled', needsReason: true },
};

router.post('/:id/stage', requireAuth, async (req, res) => {
  try {
    const { docRow } = await documentFor(req.params.id, req.user);
    const action = String((req.body || {}).action || '');
    const spec = STAGE_ACTIONS[action];
    if (!spec) throw new InputError('Unknown action');
    const balance = ['proforma', 'invoice'].includes(docRow.doc_type) ? await sales.balanceOf(docRow) : null;
    const allowed = sales.allowedActions(docRow, req.user, balance);
    if (!allowed.includes(action)) {
      if (action === 'cancel' && docRow.doc_type !== 'quotation' && balance && (balance.paid > 0 || balance.credited > 0)) {
        throw new InputError('This document has payments or credit notes against it. Remove the payments first, or issue a credit note.');
      }
      if (action === 'cancel' && ['invoice', 'credit_note'].includes(docRow.doc_type) && req.user.role !== 'admin') throw new InputError('Only an admin can cancel a tax invoice or credit note', 403);
      const verb = { accept: 'accepted', reject: 'rejected', reopen: 'reopened', cancel: 'cancelled' }[action];
      throw new InputError(`This ${docs.DOC_TYPES[docRow.doc_type].label.toLowerCase()} is ${docs.STAGE_LABELS[docRow.stage].toLowerCase()}, so it cannot be ${verb}`);
    }
    const reason = text((req.body || {}).reason, 'Reason', { max: 1000 });
    if (spec.needsReason && !reason) throw new InputError(action === 'reject' ? 'Choose why the quotation was rejected' : 'Enter the reason for cancelling');
    let to = spec.to;
    if (action === 'reopen' && docRow.valid_until && docRow.valid_until < sales.today()) to = 'expired';
    await db.run('UPDATE sales_documents SET stage = ?, stage_reason = ?, stage_at = ?, stage_by = ?, updated_at = ? WHERE id = ?',
      [to, action === 'reopen' || action === 'accept' ? '' : reason, nowStr(), req.user.id, nowStr(), docRow.id]);
    if (docRow.doc_type === 'credit_note' && docRow.source_document_id) await sales.refreshPaymentStatus(docRow.source_document_id);
    await logActivity({ actorUserId: req.user.id, entityType: 'document', entityId: docRow.id, action: spec.log, details: { number: docRow.doc_number, reason: reason || undefined }, ipAddress: req.ip });
    const updated = await db.get('SELECT * FROM sales_documents WHERE id = ?', [docRow.id]);
    res.json({ document: view(updated) });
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
router.pdfFor = pdfFor;
router.documentFor = documentFor;
router.view = view;
router.taxTemplates = taxTemplates;
module.exports = router;
