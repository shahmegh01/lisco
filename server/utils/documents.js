// Sales documents (quotation, proforma invoice, tax invoice, credit note): GST maths, currencies,
// numbering, settings, and the built-in PDF used when no HTML template can be printed.
const crypto = require('crypto');
const PDFDocument = require('pdfkit');
const db = require('../db');
const config = require('../config');

const DOC_TYPES = {
  quotation: { prefix: 'QT', title: 'QUOTATION', label: 'Quotation', plural: 'Quotations' },
  sales_order: { prefix: 'SO', title: 'SALES ORDER', label: 'Sales order', plural: 'Sales orders' },
  proforma: { prefix: 'PI', title: 'PROFORMA INVOICE', label: 'Proforma invoice', plural: 'Proforma invoices' },
  invoice: { prefix: 'INV', title: 'TAX INVOICE', label: 'Tax invoice', plural: 'Tax invoices' },
  credit_note: { prefix: 'CN', title: 'CREDIT NOTE', label: 'Credit note', plural: 'Credit notes' },
};
const RECEIPT_PREFIX = 'RCPT';

// Where a document stands. Delivery (sent, delivered, read) is tracked separately in `status`.
const STAGES = {
  quotation: ['open', 'accepted', 'rejected', 'expired', 'revised'],
  // Invoiced: a tax invoice made from it (or from the proforma made from it) stands.
  sales_order: ['open', 'invoiced', 'revised', 'cancelled'],
  proforma: ['open', 'invoiced', 'revised', 'cancelled'],
  invoice: ['issued', 'cancelled'],
  credit_note: ['issued', 'cancelled'],
};
const STAGE_LABELS = {
  open: 'Open', accepted: 'Accepted', rejected: 'Rejected', expired: 'Expired', revised: 'Revised',
  invoiced: 'Invoiced', cancelled: 'Cancelled', issued: 'Issued',
};
const FIRST_STAGE = { quotation: 'open', sales_order: 'open', proforma: 'open', invoice: 'issued', credit_note: 'issued' };
const PAYMENT_MODES = {
  bank: 'Bank transfer (NEFT/RTGS/IMPS)', upi: 'UPI', cheque: 'Cheque', cash: 'Cash', card: 'Card', other: 'Other',
};

const SUPPLY_TYPES = ['auto', 'intra', 'inter', 'export'];

// GST state codes: the first two digits of every GSTIN.
const GST_STATES = {
  '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh',
  '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh',
  '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur',
  '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal',
  '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat',
  '26': 'Dadra and Nagar Haveli and Daman and Diu', '27': 'Maharashtra', '29': 'Karnataka', '30': 'Goa',
  '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry',
  '35': 'Andaman and Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh',
  '97': 'Other Territory',
};

const STATE_ALIASES = {
  'new delhi': 'Delhi', 'nct of delhi': 'Delhi', 'orissa': 'Odisha', 'pondicherry': 'Puducherry',
  'j&k': 'Jammu and Kashmir', 'jammu & kashmir': 'Jammu and Kashmir', 'uttaranchal': 'Uttarakhand',
  'daman and diu': 'Dadra and Nagar Haveli and Daman and Diu', 'dadra and nagar haveli': 'Dadra and Nagar Haveli and Daman and Diu',
  'andaman & nicobar islands': 'Andaman and Nicobar Islands', 'tn': 'Tamil Nadu', 'up': 'Uttar Pradesh', 'mp': 'Madhya Pradesh',
};

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

// Why a GSTIN (already in capitals) cannot be right, or '' when it can be. The shape and the
// state code (its first two digits) are checked; the check digit is not, because many GSTINs
// already saved (and the demo data) were typed without one.
function gstinProblem(gstin, label = 'GSTIN') {
  const g = String(gstin || '');
  if (!g) return '';
  if (!GSTIN_RE.test(g)) return `${label} is not valid (15 characters, e.g. 27ABCDE1234F1Z0)`;
  if (!GST_STATES[g.slice(0, 2)]) return `${label} starts with ${g.slice(0, 2)}, which is not a GST state code (e.g. 27 for Maharashtra)`;
  return '';
}

const SETTING_DEFAULTS = {
  seller_name: '',
  seller_gstin: '',
  seller_address: '',
  seller_state: '',
  seller_phone: '',
  seller_email: '',
  seller_website: '',
  bank_name: '',
  bank_account_name: '',
  bank_account_number: '',
  bank_ifsc: '',
  bank_branch: '',
  upi_id: '',
  quotation_validity_days: '15',
  proforma_validity_days: '7',
  invoice_due_days: '15',
  quotation_terms: '1. Prices are ex-works and exclusive of freight unless stated.\n2. GST as applicable, shown separately.\n3. Delivery: 2-4 weeks from confirmed order and advance.\n4. Payment: 50% advance, balance before dispatch.',
  proforma_terms: '1. Please pay the amount shown to the bank account above.\n2. Goods are dispatched after payment is received.\n3. This is a proforma invoice, not a tax invoice. A tax invoice is issued at dispatch.',
  sales_order_terms: '1. Please check the items, quantities and prices, and tell us within 2 days if anything is different from your order.\n2. Delivery as per the date above, after the agreed advance is received.\n3. GST as applicable is charged on the tax invoice.',
  invoice_terms: '1. Interest at 18% a year is charged on payments received after the due date.\n2. Goods once sold are taken back only as agreed in writing.\n3. Subject to local jurisdiction.',
  seller_logo_file: '',
  seller_signature_file: '',
  doc_quotation_template: 'quotation_document',
  doc_sales_order_template: '',
  doc_proforma_template: 'proforma_invoice_document',
  doc_invoice_template: '',
  doc_credit_note_template: '',
  doc_template_language: 'en',
  // Per document type; empty means doc_template_language.
  doc_quotation_template_language: '',
  doc_sales_order_template_language: '',
  doc_proforma_template_language: '',
  doc_invoice_template_language: '',
  doc_credit_note_template_language: '',
  // Letter of undertaking (or bond) for exports without IGST, printed on export tax invoices.
  doc_lut_number: '',
};

class DocumentError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

// Rounds to paise, half away from zero (4.225 -> 4.23, -0.005 -> -0.01). toPrecision(12) first
// removes the binary noise that makes 4.225 * 100 come out as 422.49999999999994. The screens
// (public/js/documents.js) round the same way, so they show the numbers the server saves.
const round2 = (n) => {
  const r = Math.sign(Number(n)) * Math.round(Number((Math.abs(Number(n)) * 100).toPrecision(12))) / 100;
  return r === 0 ? 0 : r; // no -0
};

async function getSettings() {
  const rows = await db.query(
    `SELECT setting_key, setting_value FROM app_settings WHERE setting_key IN (${Object.keys(SETTING_DEFAULTS).map(() => '?').join(',')}, 'company_name')`,
    [...Object.keys(SETTING_DEFAULTS)]
  );
  const map = { ...SETTING_DEFAULTS };
  let companyName = config.companyName || '';
  for (const r of rows) {
    if (r.setting_key === 'company_name') companyName = r.setting_value;
    else map[r.setting_key] = r.setting_value;
  }
  if (!map.seller_name) map.seller_name = companyName;
  return map;
}

function normaliseState(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^\d{2}$/.test(raw) && GST_STATES[raw]) return GST_STATES[raw];
  const lower = raw.toLowerCase();
  if (STATE_ALIASES[lower]) return STATE_ALIASES[lower];
  const hit = Object.values(GST_STATES).find((s) => s.toLowerCase() === lower);
  return hit || raw;
}

function stateCode(stateName) {
  const name = normaliseState(stateName);
  const entry = Object.entries(GST_STATES).find(([, s]) => s === name);
  return entry ? entry[0] : '';
}

function stateFromGstin(gstin) {
  const g = String(gstin || '').trim().toUpperCase();
  return GSTIN_RE.test(g) ? (GST_STATES[g.slice(0, 2)] || '') : '';
}

// Within the seller's state: CGST + SGST. Another state: IGST. Outside India: no GST.
function resolveSupplyType(requested, sellerState, customer) {
  if (requested && requested !== 'auto') return requested;
  const country = String(customer.country || '').trim().toLowerCase();
  if (country && !['india', 'in', 'bharat'].includes(country)) return 'export';
  const customerState = stateFromGstin(customer.gstin) || normaliseState(customer.state);
  const seller = normaliseState(sellerState);
  if (!seller || !customerState) return 'intra';
  return seller === customerState ? 'intra' : 'inter';
}

// GST on one line. Within the state the CGST and SGST halves are each worked out at half the rate
// and rounded, so they are always equal and the line's tax is twice one half. Another state: IGST
// at the full rate. The totals, the PDF's GST-by-rate table and the composer all use this.
function lineTax(taxable, gstRate, supplyType) {
  if (supplyType === 'export' || !gstRate) return { half: 0, tax: 0 };
  if (supplyType === 'intra') {
    const half = round2(taxable * gstRate / 200);
    return { half, tax: round2(half * 2) };
  }
  return { half: 0, tax: round2(taxable * gstRate / 100) };
}

// INR totals are rounded to the rupee (with a round-off line); other currencies keep their cents.
function calculate(items, supplyType, { roundToUnit = true } = {}) {
  const lines = items.map((it) => {
    const quantity = Number(it.quantity);
    const unitPrice = Number(it.unit_price);
    const discountPct = Number(it.discount_pct || 0);
    const gstRate = supplyType === 'export' ? 0 : Number(it.gst_rate || 0);
    const gross = round2(quantity * unitPrice);
    const taxable = round2(gross * (1 - discountPct / 100));
    const { half, tax } = lineTax(taxable, gstRate, supplyType);
    return {
      ...it,
      quantity, unit_price: unitPrice, discount_pct: discountPct, gst_rate: gstRate,
      gross, taxable_amount: taxable, tax_amount: tax, line_total: round2(taxable + tax), half_tax: half,
    };
  });
  const subtotal = round2(lines.reduce((s, l) => s + l.gross, 0));
  const taxable = round2(lines.reduce((s, l) => s + l.taxable_amount, 0));
  let cgst = 0; let sgst = 0; let igst = 0;
  if (supplyType === 'intra') {
    cgst = round2(lines.reduce((s, l) => s + l.half_tax, 0));
    sgst = cgst;
  } else if (supplyType === 'inter') {
    igst = round2(lines.reduce((s, l) => s + l.tax_amount, 0));
  }
  const exact = round2(taxable + cgst + sgst + igst);
  const grand = roundToUnit ? Math.round(exact) : exact;
  return {
    lines,
    totals: {
      subtotal,
      discount_total: round2(subtotal - taxable),
      taxable_total: taxable,
      cgst_total: cgst,
      sgst_total: sgst,
      igst_total: igst,
      round_off: round2(grand - exact),
      grand_total: grand,
    },
  };
}

const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve',
  'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
const twoDigits = (n) => (n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ''}`);
const threeDigits = (n) => {
  const h = Math.floor(n / 100);
  const r = n % 100;
  return [h ? `${ONES[h]} Hundred` : '', r ? twoDigits(r) : ''].filter(Boolean).join(' ');
};

// Indian numbering: crore, lakh, thousand.
function indianWords(n) {
  if (n === 0) return 'Zero';
  const parts = [];
  const crore = Math.floor(n / 10000000);
  const lakh = Math.floor((n % 10000000) / 100000);
  const thousand = Math.floor((n % 100000) / 1000);
  const rest = n % 1000;
  if (crore) parts.push(`${indianWords(crore)} Crore`);
  if (lakh) parts.push(`${twoDigits(lakh)} Lakh`);
  if (thousand) parts.push(`${twoDigits(thousand)} Thousand`);
  if (rest) parts.push(threeDigits(rest));
  return parts.join(' ');
}

// International numbering: billion, million, thousand.
function internationalWords(n) {
  if (n === 0) return 'Zero';
  const scales = [[1e9, 'Billion'], [1e6, 'Million'], [1e3, 'Thousand']];
  const parts = [];
  let rest = n;
  for (const [size, name] of scales) {
    const chunk = Math.floor(rest / size);
    if (chunk) parts.push(`${internationalWords(chunk)} ${name}`);
    rest %= size;
  }
  if (rest) parts.push(threeDigits(rest));
  return parts.join(' ');
}

// currency: { code, unit_name, fraction_name } from the currencies table; INR when left out.
function amountInWords(amount, currency) {
  const code = (currency && currency.code) || 'INR';
  const unit = (currency && currency.unit_name) || (code === 'INR' ? 'Rupees' : code);
  const fraction = (currency && currency.fraction_name) || (code === 'INR' ? 'Paise' : 'Cents');
  const value = round2(Math.abs(Number(amount) || 0));
  const whole = Math.floor(value);
  const cents = Math.round((value - whole) * 100);
  const words = code === 'INR' ? indianWords : internationalWords;
  return `${unit} ${words(whole)}${cents ? ` and ${twoDigits(cents)} ${fraction}` : ''} Only`;
}

function financialYear(date = new Date()) {
  // Indian financial year runs April to March: 2026-27 starts on 1 April 2026. It follows the date
  // in India, whatever the server's clock is set to (a UTC server is still on 31 March until 05:30).
  const india = new Date(date.getTime() + 5.5 * 3600000);
  const y = india.getUTCFullYear();
  const start = india.getUTCMonth() >= 3 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

// The next number in the series for this financial year: QT-2026-27-0001, INV-2026-27-0001 ...
// Revisions (QT-2026-27-0004-R1) do not count, so the series has no gaps.
//
// A number is never handed out twice, even after the receipt (or document) that had it is
// deleted: the last number given in each series is kept in app_settings. Call this inside the
// db.transaction() that saves the row, so the number and the mark are saved together (the
// transaction also holds the write lock, so two saves never get the same number).
async function nextNumber(docType, date = new Date()) {
  const series = `${docType === 'receipt' ? RECEIPT_PREFIX : DOC_TYPES[docType].prefix}-${financialYear(date)}`;
  const prefix = `${series}-`;
  const table = docType === 'receipt' ? 'payments' : 'sales_documents';
  const col = docType === 'receipt' ? 'receipt_number' : 'doc_number';
  const rows = await db.query(`SELECT ${col} AS n FROM ${table} WHERE ${col} LIKE ?`, [`${prefix}%`]);
  let last = 0;
  for (const r of rows) {
    const tail = String(r.n).slice(prefix.length);
    if (/^\d+$/.test(tail)) last = Math.max(last, Number(tail));
  }
  const key = `number_series:${series}`;
  const mark = await db.get('SELECT setting_value FROM app_settings WHERE setting_key = ?', [key]);
  if (mark && /^\d+$/.test(String(mark.setting_value))) last = Math.max(last, Number(mark.setting_value));
  const next = last + 1;
  const ts = new Date().toISOString().slice(0, 19).replace('T', ' ');
  if (mark) await db.run('UPDATE app_settings SET setting_value = ?, updated_at = ? WHERE setting_key = ?', [String(next), ts, key]);
  else await db.run('INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)', [key, String(next), ts]);
  return `${prefix}${String(next).padStart(4, '0')}`;
}

// QT-2026-27-0004 -> QT-2026-27-0004-R1, then -R2 ...
function revisionNumber(rootNumber, revisionNo) {
  return `${String(rootNumber).replace(/-R\d+$/, '')}-R${revisionNo}`;
}

async function getCurrencies({ activeOnly = false } = {}) {
  const rows = await db.query(`SELECT * FROM currencies ${activeOnly ? 'WHERE is_active = 1' : ''} ORDER BY CASE WHEN code = 'INR' THEN 0 ELSE 1 END, code`);
  return rows.map((r) => ({ ...r, rate_to_inr: Number(r.rate_to_inr), is_active: Number(r.is_active) }));
}

async function getCurrency(code) {
  const row = await db.get('SELECT * FROM currencies WHERE code = ?', [String(code || 'INR').toUpperCase()]);
  if (row) return { ...row, rate_to_inr: Number(row.rate_to_inr) };
  return { code: 'INR', name: 'Indian Rupee', symbol: '\u20b9', rate_to_inr: 1, unit_name: 'Rupees', fraction_name: 'Paise' };
}

// 1,23,456.00 for rupees, 123,456.00 for every other currency.
function formatNumber(n, code = 'INR') {
  return Number(n || 0).toLocaleString(code === 'INR' ? 'en-IN' : 'en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// A negative amount starts with a minus sign (U+2212) before the currency: −₹0.49.
const MINUS = '\u2212';

function formatMoney(n, currency) {
  const code = (currency && currency.code) || 'INR';
  const symbol = (currency && currency.symbol) || (code === 'INR' ? '\u20b9' : code);
  const value = round2(Number(n || 0));
  const sign = value < 0 ? MINUS : '';
  return `${sign}${symbol}${/^[A-Z]{2,}$/.test(symbol) ? ' ' : ''}${formatNumber(Math.abs(value), code)}`;
}

// The same without the currency: −0.49, 1,23,456.00.
function formatSigned(n, code = 'INR') {
  const value = round2(Number(n || 0));
  return `${value < 0 ? MINUS : ''}${formatNumber(Math.abs(value), code)}`;
}

function publicPdfUrl(docRow) {
  if (!config.publicBaseUrl) return '';
  return `${config.publicBaseUrl}/d/${docRow.public_token}/${encodeURIComponent(docRow.doc_number)}.pdf`;
}

function newToken() {
  return crypto.randomBytes(24).toString('hex');
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

let money = (n) => formatNumber(n, 'INR');
// The built-in PDF fonts have no rupee sign, so amounts say "Rs.".
const pdfText = (s) => String(s ?? '').replace(/\u20b9/g, 'Rs.').replace(/\u2212/g, '-').replace(/[^\x09\x0a\x0d\x20-\x7e\u00a0-\u00ff]/g, '');

// The line every export tax invoice carries (GST rule 46), with the LUT or bond number when set.
const EXPORT_LUT_TEXT = 'Supply meant for export under LUT/bond without payment of IGST';
function isExportInvoice(doc) {
  return doc.doc_type === 'invoice' && doc.supply_type === 'export';
}
// The LUT number an export invoice was made with; older invoices use the one in Settings now.
function lutNumberOf(doc, settings = {}) {
  let seller = {};
  try { seller = JSON.parse(doc.seller_json || '{}') || {}; } catch { seller = {}; }
  return String(seller.lut_number !== undefined ? seller.lut_number : (settings.doc_lut_number || '')).trim();
}

function formatDate(value) {
  const d = value ? new Date(String(value).replace(' ', 'T') + (String(value).length <= 10 ? 'T00:00:00' : 'Z')) : new Date();
  if (Number.isNaN(d.getTime())) return String(value || '');
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
}

// The built-in design. Used when the server has no Chrome to print HTML templates with.
function renderPdf(doc, items, extra = {}) {
  const seller = (() => { try { return JSON.parse(doc.seller_json || '{}'); } catch { return {}; } })();
  const type = DOC_TYPES[doc.doc_type] || DOC_TYPES.quotation;
  const currencyCode = doc.currency_code || 'INR';
  money = (n) => formatNumber(n, currencyCode);
  const pdf = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true, info: { Title: `${type.label} ${doc.doc_number}`, Author: pdfText(seller.seller_name) } });
  const chunks = [];
  pdf.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve) => pdf.on('end', () => resolve(Buffer.concat(chunks))));

  const L = 40; const R = 555; const W = R - L;
  const accent = '#1d4ed8'; const muted = '#555555'; const line = '#d0d5dd';

  // Seller block and title.
  pdf.fillColor('#111111').font('Helvetica-Bold').fontSize(15).text(pdfText(seller.seller_name || 'Your company'), L, 40, { width: 300 });
  pdf.font('Helvetica').fontSize(8.5).fillColor(muted);
  const sellerLines = [
    seller.seller_address,
    [seller.seller_state, stateCode(seller.seller_state) ? `(State code ${stateCode(seller.seller_state)})` : ''].filter(Boolean).join(' '),
    seller.seller_gstin ? `GSTIN: ${seller.seller_gstin}` : '',
    [seller.seller_phone, seller.seller_email].filter(Boolean).join('  |  '),
    seller.seller_website,
  ].filter(Boolean);
  pdf.text(pdfText(sellerLines.join('\n')), L, pdf.y + 2, { width: 300 });
  const sellerBottom = pdf.y;

  pdf.font('Helvetica-Bold').fontSize(16).fillColor(accent).text(type.title, 330, 40, { width: R - 330, align: 'right' });
  pdf.font('Helvetica').fontSize(9).fillColor('#111111');
  const meta = [
    ['Number', doc.doc_number],
    ['Date', formatDate(doc.created_at)],
    doc.valid_until ? [dueLabel(doc.doc_type), formatDate(doc.valid_until)] : null,
    extra.sourceNumber ? [extra.sourceLabel || 'Against', extra.sourceNumber] : null,
    doc.customer_po_number ? ['Customer PO', doc.customer_po_number] : null,
    doc.customer_po_number && doc.customer_po_date ? ['PO date', formatDate(doc.customer_po_date)] : null,
    extra.enquiryCode ? ['Enquiry', extra.enquiryCode] : null,
  ].filter(Boolean);
  let my = 64;
  for (const [k, v] of meta) {
    pdf.fillColor(muted).text(k, 380, my, { width: 70 });
    pdf.fillColor('#111111').font('Helvetica-Bold').text(pdfText(v), 450, my, { width: R - 450, align: 'right' });
    pdf.font('Helvetica');
    my += 13;
  }

  let y = Math.max(sellerBottom, my) + 12;
  pdf.moveTo(L, y).lineTo(R, y).strokeColor(line).lineWidth(0.8).stroke();
  y += 10;

  // Bill to / supply details.
  pdf.font('Helvetica-Bold').fontSize(8).fillColor(muted).text('BILL TO', L, y);
  pdf.text('SUPPLY DETAILS', 330, y);
  y += 12;
  pdf.font('Helvetica-Bold').fontSize(10).fillColor('#111111').text(pdfText(doc.customer_company || doc.customer_name || ''), L, y, { width: 270 });
  pdf.font('Helvetica').fontSize(8.5).fillColor('#333333');
  const custState = doc.customer_state;
  const billLines = [
    doc.customer_company && doc.customer_name ? `Attn: ${doc.customer_name}` : '',
    doc.customer_address,
    custState ? `${custState}${stateCode(custState) ? ` (State code ${stateCode(custState)})` : ''}` : '',
    doc.customer_gstin ? `GSTIN: ${doc.customer_gstin}` : '',
    [doc.customer_phone, doc.customer_email].filter(Boolean).join('  |  '),
  ].filter(Boolean);
  pdf.text(pdfText(billLines.join('\n')), L, pdf.y + 2, { width: 270 });
  const billBottom = pdf.y;

  const supplyLabel = { intra: 'Within state (CGST + SGST)', inter: 'Inter-state (IGST)', export: 'Export (no GST charged)' }[doc.supply_type] || '';
  const supplyLines = [
    ['Place of supply', custState || '-'],
    ['Tax', supplyLabel],
    extra.salespersonName ? ['Contact person', extra.salespersonName] : null,
    extra.exhibitionName ? ['Exhibition', extra.exhibitionName] : null,
  ].filter(Boolean);
  let sy = y;
  for (const [k, v] of supplyLines) {
    pdf.fillColor(muted).fontSize(8.5).text(k, 330, sy, { width: 80 });
    pdf.fillColor('#111111').text(pdfText(v), 410, sy, { width: R - 410 });
    sy = pdf.y + 2;
  }
  y = Math.max(billBottom, sy) + 14;

  // Items table.
  const cols = [
    { key: 'n', label: '#', w: 18, align: 'left' },
    { key: 'name', label: 'Item', w: 150, align: 'left' },
    { key: 'hsn', label: 'HSN', w: 44, align: 'left' },
    { key: 'qty', label: 'Qty', w: 44, align: 'right' },
    { key: 'rate', label: 'Rate', w: 58, align: 'right' },
    { key: 'disc', label: 'Disc %', w: 36, align: 'right' },
    { key: 'taxable', label: 'Taxable', w: 62, align: 'right' },
    { key: 'gst', label: 'GST %', w: 34, align: 'right' },
    { key: 'amount', label: 'Amount', w: W - 446, align: 'right' },
  ];
  const drawHeader = () => {
    pdf.rect(L, y, W, 18).fill('#eef2ff');
    let x = L;
    pdf.font('Helvetica-Bold').fontSize(8).fillColor('#1e293b');
    for (const c of cols) {
      pdf.text(c.label, x + 3, y + 5, { width: c.w - 6, align: c.align });
      x += c.w;
    }
    y += 20;
  };
  drawHeader();
  pdf.font('Helvetica').fontSize(8.5).fillColor('#111111');
  items.forEach((it, idx) => {
    const cells = {
      n: String(idx + 1),
      name: pdfText(it.name),
      hsn: pdfText(it.hsn_code || ''),
      qty: `${Number(it.quantity).toLocaleString('en-IN')} ${pdfText(it.unit_label || '')}`.trim(),
      rate: money(it.unit_price),
      disc: Number(it.discount_pct) ? String(Number(it.discount_pct)) : '-',
      taxable: money(it.taxable_amount),
      gst: doc.supply_type === 'export' ? '-' : String(Number(it.gst_rate)),
      amount: money(it.line_total),
    };
    const h = Math.max(14, pdf.heightOfString(cells.name, { width: cols[1].w - 6 }) + 6, pdf.heightOfString(cells.qty, { width: cols[3].w - 6 }) + 6);
    if (y + h > 760) {
      pdf.addPage();
      y = 40;
      drawHeader();
      pdf.font('Helvetica').fontSize(8.5).fillColor('#111111');
    }
    let x = L;
    for (const c of cols) {
      pdf.text(cells[c.key], x + 3, y + 3, { width: c.w - 6, align: c.align });
      x += c.w;
    }
    y += h;
    pdf.moveTo(L, y).lineTo(R, y).strokeColor(line).lineWidth(0.5).stroke();
  });
  y += 8;

  // Totals.
  const totals = [
    ['Subtotal', money(doc.subtotal)],
    Number(doc.discount_total) ? ['Discount', `- ${money(doc.discount_total)}`] : null,
    ['Taxable value', money(doc.taxable_total)],
    doc.supply_type === 'intra' ? ['CGST', money(doc.cgst_total)] : null,
    doc.supply_type === 'intra' ? ['SGST', money(doc.sgst_total)] : null,
    doc.supply_type === 'inter' ? ['IGST', money(doc.igst_total)] : null,
  ].filter(Boolean);
  const exact = round2(Number(doc.taxable_total) + Number(doc.cgst_total) + Number(doc.sgst_total) + Number(doc.igst_total));
  const roundOff = round2(Number(doc.grand_total) - exact);
  if (roundOff) totals.push(['Round off', money(roundOff)]);
  if (y + totals.length * 14 + 60 > 780) { pdf.addPage(); y = 40; }
  const tx = 360;
  pdf.fontSize(9);
  for (const [k, v] of totals) {
    pdf.font('Helvetica').fillColor(muted).text(k, tx, y, { width: 100 });
    pdf.fillColor('#111111').text(v, tx + 100, y, { width: R - tx - 100, align: 'right' });
    y += 14;
  }
  pdf.rect(tx, y, R - tx, 22).fill('#1d4ed8');
  pdf.font('Helvetica-Bold').fontSize(10.5).fillColor('#ffffff').text(`Total (${currencyCode === 'INR' ? 'Rs.' : currencyCode})`, tx + 8, y + 6, { width: 100 });
  pdf.text(money(doc.grand_total), tx + 100, y + 6, { width: R - tx - 108, align: 'right' });
  y += 30;
  pdf.font('Helvetica-Oblique').fontSize(8.5).fillColor('#333333').text(amountInWords(doc.grand_total, extra.currency || { code: currencyCode }), L, y, { width: W });
  y = pdf.y + 12;

  const section = (title, body) => {
    if (!body || !String(body).trim()) return;
    const h = pdf.heightOfString(pdfText(body), { width: W }) + 26;
    if (y + h > 790) { pdf.addPage(); y = 40; }
    pdf.font('Helvetica-Bold').fontSize(8.5).fillColor(muted).text(title.toUpperCase(), L, y);
    pdf.font('Helvetica').fontSize(8.5).fillColor('#222222').text(pdfText(body), L, pdf.y + 3, { width: W });
    y = pdf.y + 12;
  };

  if (doc.stage === 'cancelled') {
    section('Cancelled', doc.stage_reason || 'This document has been cancelled.');
  }
  // Only a credit note prints its reason; on other documents the field is internal.
  if (doc.reason && doc.doc_type === 'credit_note') section('Reason', doc.reason);
  if (isExportInvoice(doc)) {
    const lut = extra.lutNumber !== undefined ? String(extra.lutNumber || '') : lutNumberOf(doc);
    section('Export', `${EXPORT_LUT_TEXT}${lut ? `\nLUT No. ${lut}` : ''}`);
  }
  if (doc.doc_type === 'proforma' || doc.doc_type === 'invoice') {
    const bank = [
      seller.bank_account_name ? `Account name: ${seller.bank_account_name}` : '',
      seller.bank_name ? `Bank: ${seller.bank_name}${seller.bank_branch ? `, ${seller.bank_branch}` : ''}` : '',
      seller.bank_account_number ? `Account number: ${seller.bank_account_number}` : '',
      seller.bank_ifsc ? `IFSC: ${seller.bank_ifsc}` : '',
      seller.upi_id ? `UPI: ${seller.upi_id}` : '',
    ].filter(Boolean).join('\n');
    section('Payment details', bank || 'Bank details have not been added yet.');
  }
  section('Notes', doc.notes);
  section('Terms and conditions', doc.terms);

  if (y + 60 > 800) { pdf.addPage(); y = 40; }
  pdf.font('Helvetica-Bold').fontSize(9).fillColor('#111111').text(pdfText(`For ${seller.seller_name || ''}`), 330, y + 6, { width: R - 330, align: 'right' });
  pdf.font('Helvetica').fontSize(8).fillColor(muted).text('Authorised signatory', 330, y + 40, { width: R - 330, align: 'right' });

  const range = pdf.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i += 1) {
    pdf.switchToPage(i);
    // The footer sits inside the bottom margin; without this PDFKit starts a blank page for it.
    pdf.page.margins.bottom = 0;
    pdf.font('Helvetica').fontSize(7.5).fillColor('#888888').text(
      `${doc.doc_number}  |  Computer-generated ${type.label.toLowerCase()}, no signature needed  |  Page ${i + 1} of ${range.count}`,
      L, 812, { width: W, align: 'center', lineBreak: false }
    );
  }
  pdf.end();
  return done;
}

// Built-in payment receipt, for servers without Chrome.
function renderReceiptPdf(doc, payment, { currency, paid = 0, balance = 0 } = {}) {
  const seller = (() => { try { return JSON.parse(doc.seller_json || '{}'); } catch { return {}; } })();
  const code = (currency && currency.code) || doc.currency_code || 'INR';
  const m = (n) => `${code === 'INR' ? 'Rs.' : code} ${formatNumber(n, code)}`;
  const pdf = new PDFDocument({ size: 'A4', margin: 50, info: { Title: `Receipt ${payment.receipt_number}` } });
  const chunks = [];
  pdf.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve) => pdf.on('end', () => resolve(Buffer.concat(chunks))));
  pdf.font('Helvetica-Bold').fontSize(15).text(pdfText(seller.seller_name || ''), 50, 50);
  pdf.font('Helvetica').fontSize(9).fillColor('#555555').text(pdfText([seller.seller_address, seller.seller_gstin ? `GSTIN: ${seller.seller_gstin}` : ''].filter(Boolean).join('\n')));
  pdf.font('Helvetica-Bold').fontSize(16).fillColor('#1d4ed8').text('PAYMENT RECEIPT', 300, 50, { width: 245, align: 'right' });
  pdf.font('Helvetica').fontSize(9).fillColor('#111111').text(`Receipt no. ${payment.receipt_number}\nDate ${formatDate(payment.paid_on)}`, 300, 74, { width: 245, align: 'right' });
  let y = 140;
  const row = (k, v) => {
    pdf.font('Helvetica').fontSize(10).fillColor('#555555').text(k, 50, y, { width: 160 });
    pdf.fillColor('#111111').text(pdfText(v), 210, y, { width: 335 });
    y = pdf.y + 6;
  };
  row('Received from', doc.customer_company || doc.customer_name || '');
  row('Against', `${(DOC_TYPES[doc.doc_type] || {}).label || ''} ${doc.doc_number}`);
  row('Mode', PAYMENT_MODES[payment.mode] || payment.mode);
  if (payment.reference) row('Reference', payment.reference);
  row('Amount received', m(payment.amount));
  row('In words', amountInWords(payment.amount, currency || { code }));
  row('Document total', m(doc.grand_total));
  row('Received so far', m(paid));
  row('Balance due', m(balance));
  pdf.font('Helvetica-Bold').fontSize(9).text(pdfText(`For ${seller.seller_name || ''}`), 300, y + 40, { width: 245, align: 'right' });
  pdf.font('Helvetica').fontSize(8).fillColor('#555555').text('Authorised signatory', 300, y + 80, { width: 245, align: 'right' });
  pdf.end();
  return done;
}

function dueLabel(docType) {
  if (docType === 'sales_order') return 'Delivery by';
  if (docType === 'proforma') return 'Pay by';
  if (docType === 'invoice') return 'Due date';
  return 'Valid until';
}

module.exports = {
  DOC_TYPES,
  STAGES,
  STAGE_LABELS,
  FIRST_STAGE,
  PAYMENT_MODES,
  RECEIPT_PREFIX,
  SUPPLY_TYPES,
  GST_STATES,
  GSTIN_RE,
  SETTING_DEFAULTS,
  EXPORT_LUT_TEXT,
  DocumentError,
  getSettings,
  normaliseState,
  stateCode,
  stateFromGstin,
  gstinProblem,
  resolveSupplyType,
  lineTax,
  calculate,
  amountInWords,
  financialYear,
  nextNumber,
  revisionNumber,
  getCurrencies,
  getCurrency,
  formatNumber,
  formatMoney,
  formatSigned,
  formatDate,
  isExportInvoice,
  lutNumberOf,
  dueLabel,
  publicPdfUrl,
  newToken,
  renderPdf,
  renderReceiptPdf,
  round2,
};
