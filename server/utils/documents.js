// Quotations and proforma invoices: GST maths, numbering, settings and the PDF itself.
const crypto = require('crypto');
const PDFDocument = require('pdfkit');
const db = require('../db');
const config = require('../config');

const DOC_TYPES = {
  quotation: { prefix: 'QT', title: 'QUOTATION', label: 'Quotation' },
  proforma: { prefix: 'PI', title: 'PROFORMA INVOICE', label: 'Proforma invoice' },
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
  quotation_terms: '1. Prices are ex-works and exclusive of freight unless stated.\n2. GST as applicable, shown separately.\n3. Delivery: 2-4 weeks from confirmed order and advance.\n4. Payment: 50% advance, balance before dispatch.',
  proforma_terms: '1. Please pay the amount shown to the bank account above.\n2. Goods are dispatched after payment is received.\n3. This is a proforma invoice, not a tax invoice. A tax invoice is issued at dispatch.',
  doc_quotation_template: 'quotation_document',
  doc_proforma_template: 'proforma_invoice_document',
  doc_template_language: 'en',
};

class DocumentError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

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

function calculate(items, supplyType) {
  const lines = items.map((it) => {
    const quantity = Number(it.quantity);
    const unitPrice = Number(it.unit_price);
    const discountPct = Number(it.discount_pct || 0);
    const gstRate = supplyType === 'export' ? 0 : Number(it.gst_rate || 0);
    const gross = round2(quantity * unitPrice);
    const taxable = round2(gross * (1 - discountPct / 100));
    const tax = round2(taxable * gstRate / 100);
    return {
      ...it,
      quantity, unit_price: unitPrice, discount_pct: discountPct, gst_rate: gstRate,
      gross, taxable_amount: taxable, tax_amount: tax, line_total: round2(taxable + tax),
    };
  });
  const subtotal = round2(lines.reduce((s, l) => s + l.gross, 0));
  const taxable = round2(lines.reduce((s, l) => s + l.taxable_amount, 0));
  const tax = round2(lines.reduce((s, l) => s + l.tax_amount, 0));
  let cgst = 0; let sgst = 0; let igst = 0;
  if (supplyType === 'intra') {
    cgst = round2(lines.reduce((s, l) => s + round2(l.tax_amount / 2), 0));
    sgst = round2(tax - cgst);
  } else if (supplyType === 'inter') {
    igst = tax;
  }
  const exact = round2(taxable + cgst + sgst + igst);
  const grand = Math.round(exact);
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

// Indian numbering: crore, lakh, thousand.
function amountInWords(amount) {
  const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve',
    'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
  const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
  const two = (n) => (n < 20 ? ones[n] : `${tens[Math.floor(n / 10)]}${n % 10 ? ` ${ones[n % 10]}` : ''}`);
  const three = (n) => {
    const h = Math.floor(n / 100);
    const r = n % 100;
    return [h ? `${ones[h]} Hundred` : '', r ? two(r) : ''].filter(Boolean).join(' ');
  };
  const words = (n) => {
    if (n === 0) return 'Zero';
    const parts = [];
    const crore = Math.floor(n / 10000000);
    const lakh = Math.floor((n % 10000000) / 100000);
    const thousand = Math.floor((n % 100000) / 1000);
    const rest = n % 1000;
    if (crore) parts.push(`${words(crore)} Crore`);
    if (lakh) parts.push(`${two(lakh)} Lakh`);
    if (thousand) parts.push(`${two(thousand)} Thousand`);
    if (rest) parts.push(three(rest));
    return parts.join(' ');
  };
  const value = round2(Math.abs(Number(amount) || 0));
  const rupees = Math.floor(value);
  const paise = Math.round((value - rupees) * 100);
  return `Rupees ${words(rupees)}${paise ? ` and ${two(paise)} Paise` : ''} Only`;
}

function financialYear(date = new Date()) {
  // Indian financial year runs April to March: 2026-27 starts on 1 April 2026.
  const y = date.getFullYear();
  const start = date.getMonth() >= 3 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

async function nextNumber(docType, date = new Date()) {
  const prefix = `${DOC_TYPES[docType].prefix}-${financialYear(date)}-`;
  const row = await db.get(
    'SELECT doc_number FROM sales_documents WHERE doc_number LIKE ? ORDER BY id DESC LIMIT 1',
    [`${prefix}%`]
  );
  const last = row ? Number(String(row.doc_number).slice(prefix.length)) || 0 : 0;
  return `${prefix}${String(last + 1).padStart(4, '0')}`;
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

const money = (n) => Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// The built-in PDF fonts have no rupee sign, so amounts say "Rs.".
const pdfText = (s) => String(s ?? '').replace(/\u20b9/g, 'Rs.').replace(/[^\x09\x0a\x0d\x20-\x7e\u00a0-\u00ff]/g, '');

function formatDate(value) {
  const d = value ? new Date(String(value).replace(' ', 'T') + (String(value).length <= 10 ? 'T00:00:00' : 'Z')) : new Date();
  if (Number.isNaN(d.getTime())) return String(value || '');
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
}

function renderPdf(doc, items, extra = {}) {
  const seller = (() => { try { return JSON.parse(doc.seller_json || '{}'); } catch { return {}; } })();
  const type = DOC_TYPES[doc.doc_type] || DOC_TYPES.quotation;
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
    doc.valid_until ? [doc.doc_type === 'proforma' ? 'Pay by' : 'Valid until', formatDate(doc.valid_until)] : null,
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
  pdf.font('Helvetica-Bold').fontSize(10.5).fillColor('#ffffff').text('Total (Rs.)', tx + 8, y + 6, { width: 100 });
  pdf.text(money(doc.grand_total), tx + 100, y + 6, { width: R - tx - 108, align: 'right' });
  y += 30;
  pdf.font('Helvetica-Oblique').fontSize(8.5).fillColor('#333333').text(amountInWords(doc.grand_total), L, y, { width: W });
  y = pdf.y + 12;

  const section = (title, body) => {
    if (!body || !String(body).trim()) return;
    const h = pdf.heightOfString(pdfText(body), { width: W }) + 26;
    if (y + h > 790) { pdf.addPage(); y = 40; }
    pdf.font('Helvetica-Bold').fontSize(8.5).fillColor(muted).text(title.toUpperCase(), L, y);
    pdf.font('Helvetica').fontSize(8.5).fillColor('#222222').text(pdfText(body), L, pdf.y + 3, { width: W });
    y = pdf.y + 12;
  };

  if (doc.doc_type === 'proforma') {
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

module.exports = {
  DOC_TYPES,
  SUPPLY_TYPES,
  GST_STATES,
  GSTIN_RE,
  SETTING_DEFAULTS,
  DocumentError,
  getSettings,
  normaliseState,
  stateCode,
  stateFromGstin,
  resolveSupplyType,
  calculate,
  amountInWords,
  financialYear,
  nextNumber,
  publicPdfUrl,
  newToken,
  renderPdf,
  round2,
};
