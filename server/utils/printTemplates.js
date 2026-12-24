// HTML print templates: admins write HTML + CSS with {{placeholders}} (Handlebars), LISCO fills
// them with a document's details and prints them to PDF with headless Chrome.
//
// Safety: templates may use only Handlebars' built-in helpers (if, unless, each, with), every
// value is HTML-escaped, and Chrome prints with JavaScript switched off and every request
// blocked except inline data: images. If no Chrome is installed the built-in PDF is used.
const fs = require('node:fs');
const path = require('node:path');
const Handlebars = require('handlebars');
const db = require('../db');
const docs = require('./documents');
const { findBrowserExecutable } = require('./urlCrawler');

const TEMPLATE_TYPES = {
  quotation: 'Quotation',
  proforma: 'Proforma invoice',
  invoice: 'Tax invoice',
  credit_note: 'Credit note',
  receipt: 'Payment receipt',
};

const SOURCE_DIR = path.join(__dirname, '..', 'print-templates');
const ORIGINAL = {
  html: (docType) => fs.readFileSync(path.join(SOURCE_DIR, docType === 'receipt' ? 'receipt.html' : 'standard.html'), 'utf8'),
  css: () => fs.readFileSync(path.join(SOURCE_DIR, 'standard.css'), 'utf8'),
};

class TemplateError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const hbs = Handlebars.create();

function compile(source) {
  try {
    const fn = hbs.compile(String(source || ''), { knownHelpersOnly: true, strict: false });
    fn({}); // syntax errors only show up on the first run
    return fn;
  } catch (err) {
    const msg = String(err.message || err).split('\n').slice(0, 3).join(' ').replace(/\s+/g, ' ');
    throw new TemplateError(`The template has an error: ${msg}`);
  }
}

// What a template can use. Shown next to the editor.
const VARIABLE_GUIDE = [
  { group: 'Document', vars: [
    ['doc.title', 'QUOTATION, TAX INVOICE ...'], ['doc.typeLabel', 'Quotation, Tax invoice ...'], ['doc.number', 'QT-2026-27-0001'],
    ['doc.date', 'Date made'], ['doc.dueLabel', 'Valid until / Pay by / Due date'], ['doc.dueDate', 'That date'],
    ['doc.sourceLabel', 'Against quotation ...'], ['doc.sourceNumber', 'Number it was made from'], ['doc.enquiryCode', 'Enquiry ID'],
    ['doc.placeOfSupply', 'Customer state'], ['doc.supplyLabel', 'Within state (CGST + SGST) ...'], ['doc.notes', 'Notes'],
    ['doc.terms', 'Terms and conditions'], ['doc.reason', 'Credit note reason'], ['doc.stageLabel', 'Open, Accepted, Cancelled ...'],
  ] },
  { group: 'Yes / no switches (use with {{#if}})', vars: [
    ['doc.isQuotation', ''], ['doc.isProforma', ''], ['doc.isInvoice', ''], ['doc.isCreditNote', ''], ['doc.isCancelled', ''],
    ['doc.isIntra', 'CGST + SGST'], ['doc.isInter', 'IGST'], ['doc.isExport', 'No GST'], ['doc.showBank', 'Proforma and tax invoice'],
    ['totals.hasDiscount', ''], ['totals.hasRoundOff', ''], ['currency.isForeign', 'Not in rupees'], ['payment.hasPayments', ''],
  ] },
  { group: 'Your company', vars: [
    ['company.name', ''], ['company.branch', 'Branch name (not the default branch)'], ['company.address', ''], ['company.state', ''], ['company.stateCode', '24'], ['company.gstin', ''],
    ['company.phone', ''], ['company.email', ''], ['company.website', ''], ['company.logo', 'Image, use in <img src="">'],
    ['company.signature', 'Image'], ['company.bank.accountName', ''], ['company.bank.bankName', ''], ['company.bank.branch', ''],
    ['company.bank.accountNumber', ''], ['company.bank.ifsc', ''], ['company.bank.upi', ''], ['company.hasBank', ''],
  ] },
  { group: 'Customer', vars: [
    ['customer.company', ''], ['customer.name', 'Contact person'], ['customer.address', ''], ['customer.state', ''],
    ['customer.stateCode', ''], ['customer.gstin', ''], ['customer.phone', ''], ['customer.email', ''],
    ['customer.shippingAddress', ''], ['customer.shippingState', ''], ['customer.hasShipping', ''],
  ] },
  { group: 'Items (inside {{#each items}} ... {{/each}})', vars: [
    ['n', 'Line number'], ['name', ''], ['hsn', ''], ['quantity', ''], ['unit', ''], ['rate', 'Unit price'], ['discount', 'Disc %'],
    ['taxable', ''], ['gstRate', ''], ['taxName', 'GST 18%'], ['tax', 'GST amount'], ['amount', 'Line total'],
  ] },
  { group: 'GST by rate (inside {{#each taxSummary}})', vars: [
    ['rate', ''], ['taxable', ''], ['cgst', ''], ['sgst', ''], ['igst', ''], ['tax', ''],
  ] },
  { group: 'Totals', vars: [
    ['totals.subtotal', ''], ['totals.discount', ''], ['totals.taxable', ''], ['totals.cgst', ''], ['totals.sgst', ''],
    ['totals.igst', ''], ['totals.totalTax', ''], ['totals.roundOff', ''], ['totals.grand', 'With currency sign'],
    ['totals.inWords', 'Rupees ... Only'], ['currency.code', 'INR, USD ...'], ['currency.symbol', ''], ['currency.rate', 'Rate to INR'],
    ['currency.grandInr', 'Total in rupees'], ['payment.paid', ''], ['payment.balance', ''], ['payment.statusLabel', 'Paid, Part paid ...'],
  ] },
  { group: 'People and event', vars: [
    ['salesperson.name', ''], ['salesperson.phone', ''], ['exhibition.name', ''],
  ] },
  { group: 'Payment receipt only', vars: [
    ['receipt.number', 'RCPT-2026-27-0001'], ['receipt.date', ''], ['receipt.amount', ''], ['receipt.mode', 'UPI, Cheque ...'],
    ['receipt.reference', 'UTR / cheque no.'], ['receipt.inWords', ''], ['receipt.notes', ''],
  ] },
];

// ---------------------------------------------------------------------------
// Templates in the database
// ---------------------------------------------------------------------------

async function listTemplates({ docType, activeOnly = false } = {}) {
  const where = [];
  const params = [];
  if (docType) { where.push('doc_type = ?'); params.push(docType); }
  if (activeOnly) where.push('is_active = 1');
  return db.query(
    `SELECT id, name, doc_type, is_default, is_active, is_system, updated_at, created_at FROM print_templates
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY doc_type, is_default DESC, name, id`,
    params
  );
}

// The chosen template if it fits the document type, otherwise the default for that type.
async function templateFor(docType, templateId) {
  if (templateId) {
    const row = await db.get('SELECT * FROM print_templates WHERE id = ? AND doc_type = ? AND is_active = 1', [templateId, docType]);
    if (row) return row;
  }
  const def = await db.get('SELECT * FROM print_templates WHERE doc_type = ? AND is_active = 1 ORDER BY is_default DESC, id LIMIT 1', [docType]);
  if (def) return def;
  return { id: null, name: 'Standard', doc_type: docType, html: ORIGINAL.html(docType), css: ORIGINAL.css() };
}

// ---------------------------------------------------------------------------
// Context: everything a template can show, already formatted.
// ---------------------------------------------------------------------------

const BRANDING_DIR = path.join(__dirname, '..', '..', 'data', 'branding');
const IMAGE_MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };

function brandingDataUri(fileName) {
  if (!fileName || !/^[a-z]+\.(png|jpe?g|webp)$/.test(fileName)) return '';
  const file = path.join(BRANDING_DIR, fileName);
  if (!fs.existsSync(file)) return '';
  return `data:${IMAGE_MIME[fileName.split('.').pop()]};base64,${fs.readFileSync(file).toString('base64')}`;
}

function sellerOf(docRow, settings) {
  // A document prints the company details it was made with; the logo and signature are current.
  let seller = {};
  try { seller = JSON.parse(docRow.seller_json || '{}'); } catch { seller = {}; }
  if (!seller.seller_name && settings) seller = { ...settings, ...seller };
  return seller;
}

const SUPPLY_LABELS = { intra: 'Within state (CGST + SGST)', inter: 'Inter-state (IGST)', export: 'Export (no GST charged)' };
const PAYMENT_STATUS_LABELS = { unpaid: 'Unpaid', partial: 'Part paid', paid: 'Paid' };

function buildContext(docRow, items, extra = {}) {
  const settings = extra.settings || {};
  const seller = sellerOf(docRow, settings);
  const currency = extra.currency || { code: docRow.currency_code || 'INR', symbol: (docRow.currency_code || 'INR') === 'INR' ? '\u20b9' : docRow.currency_code };
  const code = currency.code || 'INR';
  const num = (n) => docs.formatNumber(n, code);
  const cash = (n) => docs.formatMoney(n, currency);
  const type = docs.DOC_TYPES[docRow.doc_type] || docs.DOC_TYPES.quotation;
  const supply = docRow.supply_type;

  const lines = items.map((it, i) => {
    const tax = Number(it.tax_amount || 0);
    return {
      n: i + 1,
      name: it.name,
      hsn: it.hsn_code || '',
      quantity: Number(it.quantity).toLocaleString('en-IN'),
      unit: it.unit_label || '',
      rate: num(it.unit_price),
      discount: Number(it.discount_pct) ? String(Number(it.discount_pct)) : '-',
      taxable: num(it.taxable_amount),
      gstRate: supply === 'export' ? '0' : String(Number(it.gst_rate)),
      taxName: it.tax_name || `GST ${Number(it.gst_rate)}%`,
      tax: num(tax),
      amount: num(it.line_total),
    };
  });

  const byRate = new Map();
  for (const it of items) {
    const r = supply === 'export' ? 0 : Number(it.gst_rate);
    const row = byRate.get(r) || { taxable: 0, tax: 0 };
    row.taxable += Number(it.taxable_amount || 0);
    row.tax += Number(it.tax_amount || 0);
    byRate.set(r, row);
  }
  const taxSummary = [...byRate.entries()].sort((a, b) => a[0] - b[0]).map(([r, v]) => {
    const half = docs.round2(v.tax / 2);
    return {
      rate: String(r),
      taxable: num(v.taxable),
      cgst: supply === 'intra' ? num(half) : num(0),
      sgst: supply === 'intra' ? num(docs.round2(v.tax - half)) : num(0),
      igst: supply === 'inter' ? num(v.tax) : num(0),
      tax: num(v.tax),
    };
  });

  const taxable = Number(docRow.taxable_total);
  const totalTax = docs.round2(Number(docRow.cgst_total) + Number(docRow.sgst_total) + Number(docRow.igst_total));
  const roundOff = docs.round2(Number(docRow.grand_total) - docs.round2(taxable + totalTax));
  const paid = Number(extra.paid ?? docRow.amount_paid ?? 0);
  const credited = Number(extra.credited || 0);
  const balance = docs.round2(Number(docRow.grand_total) - credited - paid);
  const isForeign = code !== 'INR';
  const bank = {
    accountName: seller.bank_account_name || '', bankName: seller.bank_name || '', branch: seller.bank_branch || '',
    accountNumber: seller.bank_account_number || '', ifsc: seller.bank_ifsc || '', upi: seller.upi_id || '',
  };

  return {
    doc: {
      type: docRow.doc_type,
      title: type.title,
      typeLabel: type.label,
      number: docRow.doc_number,
      date: docs.formatDate(docRow.created_at),
      dueLabel: docs.dueLabel(docRow.doc_type),
      dueDate: docRow.valid_until ? docs.formatDate(docRow.valid_until) : '',
      sourceLabel: extra.sourceLabel || '',
      sourceNumber: extra.sourceNumber || '',
      enquiryCode: extra.enquiryCode || '',
      placeOfSupply: [docRow.customer_state, docs.stateCode(docRow.customer_state) ? `(${docs.stateCode(docRow.customer_state)})` : ''].filter(Boolean).join(' ') || (supply === 'export' ? 'Outside India' : '-'),
      supplyLabel: SUPPLY_LABELS[supply] || '',
      notes: docRow.notes || '',
      terms: docRow.terms || '',
      reason: docRow.reason || '',
      stage: docRow.stage,
      stageLabel: docs.STAGE_LABELS[docRow.stage] || '',
      isQuotation: docRow.doc_type === 'quotation',
      isProforma: docRow.doc_type === 'proforma',
      isInvoice: docRow.doc_type === 'invoice',
      isCreditNote: docRow.doc_type === 'credit_note',
      isCancelled: docRow.stage === 'cancelled',
      isIntra: supply === 'intra',
      isInter: supply === 'inter',
      isExport: supply === 'export',
      showBank: docRow.doc_type === 'proforma' || docRow.doc_type === 'invoice',
    },
    company: {
      name: seller.seller_name || '',
      branch: seller.seller_branch || '',
      address: seller.seller_address || '',
      state: seller.seller_state || '',
      stateCode: docs.stateCode(seller.seller_state),
      gstin: seller.seller_gstin || '',
      phone: seller.seller_phone || '',
      email: seller.seller_email || '',
      website: seller.seller_website || '',
      logo: brandingDataUri(settings.seller_logo_file),
      signature: brandingDataUri(settings.seller_signature_file),
      bank,
      hasBank: Boolean(bank.accountNumber || bank.upi),
    },
    customer: {
      company: docRow.customer_company || '',
      name: docRow.customer_name || '',
      address: docRow.customer_address || '',
      state: docRow.customer_state || '',
      stateCode: docs.stateCode(docRow.customer_state),
      gstin: docRow.customer_gstin || '',
      phone: docRow.customer_phone || '',
      email: docRow.customer_email || '',
      shippingAddress: docRow.shipping_address || '',
      shippingState: docRow.shipping_state || '',
      hasShipping: Boolean(String(docRow.shipping_address || '').trim()),
    },
    items: lines,
    taxSummary,
    totals: {
      subtotal: num(docRow.subtotal),
      discount: num(docRow.discount_total),
      hasDiscount: Number(docRow.discount_total) > 0,
      taxable: num(taxable),
      cgst: num(docRow.cgst_total),
      sgst: num(docRow.sgst_total),
      igst: num(docRow.igst_total),
      totalTax: num(totalTax),
      roundOff: num(roundOff),
      hasRoundOff: Math.abs(roundOff) >= 0.005,
      grand: cash(docRow.grand_total),
      inWords: docs.amountInWords(docRow.grand_total, currency),
    },
    currency: {
      code,
      symbol: currency.symbol || '',
      isForeign,
      rate: isForeign ? docs.formatNumber(docRow.exchange_rate, 'INR') : '1.00',
      grandInr: docs.formatMoney(docRow.grand_total_inr || docRow.grand_total, { code: 'INR', symbol: '\u20b9' }),
    },
    payment: {
      paid: cash(paid),
      credited: cash(credited),
      balance: cash(Math.max(balance, 0)),
      status: docRow.payment_status || '',
      statusLabel: PAYMENT_STATUS_LABELS[docRow.payment_status] || '',
      hasPayments: paid > 0 || credited > 0,
    },
    salesperson: { name: extra.salespersonName || '', phone: extra.salespersonPhone || '' },
    exhibition: { name: extra.exhibitionName || '' },
    receipt: extra.receipt ? {
      number: extra.receipt.receipt_number,
      date: docs.formatDate(extra.receipt.paid_on),
      amount: cash(extra.receipt.amount),
      mode: docs.PAYMENT_MODES[extra.receipt.mode] || extra.receipt.mode,
      reference: extra.receipt.reference || '',
      inWords: docs.amountInWords(extra.receipt.amount, currency),
      notes: extra.receipt.notes || '',
    } : {},
  };
}

// A made-up document for previewing a template that has no real document yet.
function sampleContext(docType, settings, currency) {
  const type = docType === 'receipt' ? 'proforma' : docType;
  const items = [
    { name: 'Centrifugal pump 5 HP', hsn_code: '8413', quantity: 2, unit_label: 'Nos', unit_price: 42000, discount_pct: 5, gst_rate: 18, taxable_amount: 79800, tax_amount: 14364, line_total: 94164, tax_name: 'GST 18%' },
    { name: 'Installation and commissioning', hsn_code: '9987', quantity: 1, unit_label: 'Job', unit_price: 6500, discount_pct: 0, gst_rate: 18, taxable_amount: 6500, tax_amount: 1170, line_total: 7670, tax_name: 'GST 18%' },
    { name: 'Spare impeller kit', hsn_code: '8413', quantity: 4, unit_label: 'Set', unit_price: 1850, discount_pct: 0, gst_rate: 12, taxable_amount: 7400, tax_amount: 888, line_total: 8288, tax_name: 'GST 12%' },
  ];
  const seller = {};
  for (const k of Object.keys(settings || {})) if (k.startsWith('seller_') || k.startsWith('bank_') || k === 'upi_id') seller[k] = settings[k];
  if (!seller.seller_name) seller.seller_name = 'Your Company Pvt Ltd';
  const doc = {
    doc_type: type,
    doc_number: `${docs.DOC_TYPES[type].prefix}-${docs.financialYear()}-0001`,
    created_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
    valid_until: new Date(Date.now() + 15 * 86400000).toISOString().slice(0, 10),
    stage: docs.FIRST_STAGE[type],
    supply_type: 'intra',
    customer_company: 'Sabarmati Textile Mills',
    customer_name: 'Hardik Shah',
    customer_address: '14 GIDC Estate, Naroda\nAhmedabad 382330',
    customer_state: 'Gujarat',
    customer_gstin: '24AAACS1234K1Z9',
    customer_phone: '+91 98250 11223',
    customer_email: 'purchase@sabarmatitex.example',
    subtotal: 98400, discount_total: 4200, taxable_total: 93700, cgst_total: 8211, sgst_total: 8211, igst_total: 0,
    grand_total: 110122, grand_total_inr: 110122, exchange_rate: 1, currency_code: currency ? currency.code : 'INR',
    notes: 'Delivery within 3 weeks of the confirmed order.',
    terms: settings ? settings[`${type === 'credit_note' ? 'invoice' : type}_terms`] || '' : '',
    reason: type === 'credit_note' ? 'Two units returned, damaged in transit.' : '',
    amount_paid: docType === 'receipt' ? 50000 : 0,
    payment_status: docType === 'receipt' ? 'partial' : 'unpaid',
    seller_json: JSON.stringify(seller),
  };
  return buildContext(doc, items, {
    settings,
    currency,
    enquiryCode: 'ENQ-2026-0012',
    salespersonName: 'Rahul Sharma',
    salespersonPhone: '+91 98765 43210',
    exhibitionName: 'Gujarat Engineering Show 2026',
    sourceLabel: type === 'quotation' ? '' : 'Against',
    sourceNumber: type === 'quotation' ? '' : `QT-${docs.financialYear()}-0001`,
    receipt: docType === 'receipt' ? { receipt_number: `RCPT-${docs.financialYear()}-0001`, paid_on: new Date().toISOString().slice(0, 10), amount: 50000, mode: 'upi', reference: 'UTR 4023 8812 7731' } : null,
  });
}

// ---------------------------------------------------------------------------
// HTML and PDF
// ---------------------------------------------------------------------------

function documentHtml(template, context, { screen = false } = {}) {
  const body = compile(template.html)(context);
  const css = String(template.css || '').replace(/<\/style/gi, '<\\/style');
  // screen: a page on a grey background (opened in a browser tab). 'frame': just the A4 page, for the
  // design editor's preview, which draws the page edge and background itself.
  const screenCss = screen === 'frame'
    ? '@media screen { html, body { margin: 0; padding: 0; background: #fff; } .page { background: #fff; width: 210mm; min-height: 297mm; margin: 0; padding: 14mm 12mm 16mm; box-shadow: none; } }'
    : screen
      ? '@media screen { html { background: #e5e7eb; } body { margin: 0; padding: 18px 0; } .page { background: #fff; width: 210mm; min-height: 297mm; margin: 0 auto; padding: 14mm 12mm 16mm; box-shadow: 0 2px 14px rgba(15,23,42,.15); } }'
      : '';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${Handlebars.escapeExpression(context.doc.number || '')}</title><style>${css}</style><style>${screenCss}</style></head><body>${body}</body></html>`;
}

let browserPromise = null;
let idleTimer = null;

async function getBrowser() {
  if (process.env.PDF_ENGINE === 'builtin') return null;
  const executablePath = findBrowserExecutable();
  if (!executablePath) return null;
  let chromium;
  try {
    ({ chromium } = require('playwright-core'));
  } catch {
    return null;
  }
  if (!browserPromise) {
    browserPromise = chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] })
      .catch((err) => { browserPromise = null; throw err; });
  }
  const browser = await browserPromise;
  clearTimeout(idleTimer);
  // Closed after a minute without prints, so an idle server does not keep Chrome running.
  idleTimer = setTimeout(() => closeBrowser(), 60000);
  if (idleTimer.unref) idleTimer.unref();
  return browser;
}

async function closeBrowser() {
  clearTimeout(idleTimer);
  const p = browserPromise;
  browserPromise = null;
  if (p) {
    try { (await p).close(); } catch { /* already gone */ }
  }
}

function printAvailable() {
  return process.env.PDF_ENGINE !== 'builtin' && Boolean(findBrowserExecutable());
}

// Returns a PDF buffer, or null when this server cannot print HTML (no Chrome).
async function htmlToPdf(html, { footer = '' } = {}) {
  let browser;
  try {
    browser = await getBrowser();
  } catch (err) {
    console.error('[print] Chrome did not start:', err.message);
    return null;
  }
  if (!browser) return null;
  const context = await browser.newContext({ javaScriptEnabled: false });
  try {
    await context.route('**/*', (route) => {
      const url = route.request().url();
      return url.startsWith('data:') || url === 'about:blank' ? route.continue() : route.abort();
    });
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: 'load', timeout: 15000 });
    const foot = Handlebars.escapeExpression(footer);
    return await page.pdf({
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
      displayHeaderFooter: true,
      headerTemplate: '<span></span>',
      footerTemplate: `<div style="width:100%;font-family:Arial,sans-serif;font-size:7px;color:#8a8f98;text-align:center;padding:0 12mm;">${foot}${foot ? ' &middot; ' : ''}Page <span class="pageNumber"></span> of <span class="totalPages"></span></div>`,
      margin: { top: '14mm', bottom: '16mm', left: '12mm', right: '12mm' },
    });
  } finally {
    await context.close().catch(() => {});
  }
}

module.exports = {
  TEMPLATE_TYPES,
  VARIABLE_GUIDE,
  ORIGINAL,
  BRANDING_DIR,
  IMAGE_MIME,
  TemplateError,
  compile,
  listTemplates,
  templateFor,
  buildContext,
  sampleContext,
  documentHtml,
  htmlToPdf,
  printAvailable,
  closeBrowser,
};
