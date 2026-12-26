// HTML print templates: admins write HTML + CSS with {{placeholders}} (Handlebars), LISCO fills
// them with a document's details and prints them to PDF with headless Chrome.
//
// Safety: templates may use only Handlebars' built-in helpers (if, unless, each, with), every
// value is HTML-escaped, and Chrome prints with JavaScript switched off and every request
// blocked except inline data: images. If no Chrome is installed the built-in PDF is used.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Handlebars = require('handlebars');
const db = require('../db');
const config = require('../config');
const docs = require('./documents');
const { findBrowserExecutable } = require('./urlCrawler');

const TEMPLATE_TYPES = {
  quotation: 'Quotation',
  sales_order: 'Sales order',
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

// What a template may use inside {{ }} besides fields: Handlebars' own block helpers, plus lookup
// and log. Nothing else runs (knownHelpersOnly).
const BLOCK_HELPERS = ['if', 'unless', 'each', 'with'];
const OTHER_HELPERS = ['lookup', 'log'];
const HELPER_HINT = 'Use a field such as {{doc.number}}, or {{#if}}, {{#unless}}, {{#each}} or {{#with}}.';

// Blocks opened and closed in the template text, in order. Handlebars reports a block left open
// where it noticed it (often the last line); this finds the line where it was opened.
function blockProblem(source) {
  const s = String(source || '');
  const lineAt = (pos) => s.slice(0, pos).split('\n').length;
  const open = [];
  let i = 0;
  while ((i = s.indexOf('{{', i)) !== -1) {
    const start = i;
    const rest = s.slice(i, i + 6).replace(/^\{\{~?/, '');
    if (rest.startsWith('!--')) { const e = s.indexOf('--}}', i); i = e === -1 ? s.length : e + 4; continue; }
    if (rest.startsWith('!')) { const e = s.indexOf('}}', i); i = e === -1 ? s.length : e + 2; continue; }
    const end = s.indexOf('}}', i + 2);
    if (end === -1) return { line: lineAt(start), text: `"${s.slice(start, start + 25).split('\n')[0]}" is not closed with }}.` };
    const tag = s.slice(start, end + 2).replace(/^\{\{\{/, '{{').replace(/\}\}\}$/, '}}');
    const inner = s.slice(i + 2, end).replace(/^[{~]+/, '').replace(/[~}]+$/, '').trim();
    i = end + 2;
    if (/^[#^]/.test(inner) && inner.length > 1) {
      const name = inner.replace(/^[#^][>*]?/, '').trim().split(/\s+/)[0];
      open.push({ name, line: lineAt(start), tag });
    } else if (inner.startsWith('/')) {
      const name = inner.slice(1).trim();
      const top = open.pop();
      if (!top) return { line: lineAt(start), text: `${tag} closes a block that was never opened. Remove it, or open the block with {{#${name} ...}} first.` };
      if (top.name !== name) return { line: lineAt(start), text: `${tag} does not match ${top.tag} on line ${top.line}. Close that one first with {{/${top.name}}}.` };
    }
  }
  const last = open.pop();
  return last ? { line: last.line, text: `${last.tag} is never closed. Add {{/${last.name}}} where it should end.` } : null;
}

// Helpers LISCO does not have, partials, and {{#if}} with no field or two, from the parsed template.
function usageProblem(ast) {
  let found = null;
  const at = (node) => (node.loc && node.loc.start ? node.loc.start.line : 0);
  const visit = (node) => {
    if (!node || found) return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    switch (node.type) {
      case 'Program': visit(node.body); break;
      case 'PartialStatement':
      case 'PartialBlockStatement':
        found = { line: at(node), text: '{{> ...}} includes another template, which LISCO does not do. Copy the part you need into this design instead.' };
        break;
      case 'Decorator':
      case 'DecoratorBlock':
        found = { line: at(node), text: '{{* ...}} is not something a template can use here.' };
        break;
      case 'BlockStatement':
      case 'MustacheStatement':
      case 'SubExpression': {
        const name = node.path && node.path.type === 'PathExpression' ? node.path.original : '';
        const isCall = (node.params && node.params.length) || (node.hash && node.hash.pairs.length) || node.type === 'SubExpression';
        if (node.type === 'BlockStatement' && BLOCK_HELPERS.includes(name)) {
          if (node.params.length !== 1) {
            found = { line: at(node), text: `{{#${name}}} needs exactly one field after it, e.g. {{#${name} ${name === 'each' ? 'items' : 'doc.notes'}}} ... {{/${name}}}.` };
            break;
          }
        } else if (isCall && !OTHER_HELPERS.includes(name)) {
          found = { line: at(node), text: `"${name}" is not something LISCO knows, so {{${name} ...}} cannot be printed. ${HELPER_HINT}` };
          break;
        }
        visit(node.params);
        if (node.hash) visit(node.hash.pairs.map((pr) => pr.value));
        visit(node.program);
        visit(node.inverse);
        break;
      }
      default: break;
    }
  };
  visit(ast);
  return found;
}

// A Handlebars error in plain words, with the line where possible.
function explainError(source, err) {
  const blocks = blockProblem(source);
  if (blocks) return `on line ${blocks.line}: ${blocks.text}`;
  const msg = String((err && err.message) || err || '');
  let m = msg.match(/unknown helper (\S+) - (\d+):/);
  if (m) return `on line ${m[2]}: "${m[1]}" is not something LISCO knows, so {{${m[1]} ...}} cannot be printed. ${HELPER_HINT}`;
  m = msg.match(/^Parse error on line (\d+)/);
  if (m) return `on line ${m[1]}: a {{ }} tag is not written the way templates expect. Check its brackets and spelling, e.g. {{doc.number}} or {{#if doc.notes}} ... {{/if}}.`;
  m = msg.match(/The partial (\S+) could not be found/);
  if (m) return `{{> ${m[1]}}} includes another template, which LISCO does not do. Copy the part you need into this design instead.`;
  m = msg.match(/#(\w+) requires exactly one argument/);
  if (m) return `{{#${m[1]}}} needs exactly one field after it, e.g. {{#${m[1]} doc.notes}} ... {{/${m[1]}}}.`;
  return msg.split('\n').slice(0, 3).join(' ').replace(/\s+/g, ' ');
}

function compile(source) {
  const text = String(source || '');
  try {
    const fn = hbs.compile(text, { knownHelpersOnly: true, strict: false });
    fn({}); // syntax errors only show up on the first run
    return fn;
  } catch (err) {
    let problem = null;
    try { problem = usageProblem(Handlebars.parse(text)); } catch { /* explained below */ }
    throw new TemplateError(`The template has an error ${problem ? `on line ${problem.line}: ${problem.text}` : explainError(text, err)}`);
  }
}

// ---------------------------------------------------------------------------
// Warnings: fields a design uses that LISCO never fills in (they print nothing). Not errors: the
// design can still be saved.
// ---------------------------------------------------------------------------

// How far apart two words are (edits), for "Did you mean ...?".
function editDistance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j += 1) d[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length][b.length];
}

function closest(word, keys) {
  let best = '';
  let bestD = 3;
  for (const k of keys) {
    const dist = k.toLowerCase() === word.toLowerCase() ? 0 : editDistance(word.toLowerCase(), k.toLowerCase());
    if (dist < bestD) { best = k; bestD = dist; }
  }
  return bestD <= Math.max(1, Math.min(2, Math.floor(word.length / 3))) ? best : '';
}

const UNKNOWN = Symbol('unknown'); // a value whose fields this check cannot know

function templateWarnings(source, docType = 'quotation') {
  let ast;
  try { ast = Handlebars.parse(String(source || '')); } catch { return []; }
  const root = sampleContext(TEMPLATE_TYPES[docType] ? docType : 'quotation', docs.SETTING_DEFAULTS, null);
  const warnings = [];
  const seen = new Set();
  const warn = (node, text) => {
    const key = `${node.loc ? node.loc.start.line : 0}|${node.original}`;
    if (seen.has(key) || warnings.length >= 20) return;
    seen.add(key);
    warnings.push(`Line ${node.loc ? node.loc.start.line : '?'}: ${text}`);
  };
  // scopes: what `this` is at each depth (last = innermost); blockParams: names from `as |x|`.
  const resolve = (node, scopes, blockParams) => {
    if (!node || node.type !== 'PathExpression') return UNKNOWN;
    let parts = node.parts.slice();
    let value;
    if (node.data) {
      if (parts[0] !== 'root') return UNKNOWN; // @index, @key, @first, @last
      value = root;
      parts = parts.slice(1);
    } else {
      if (node.depth === 0 && parts.length && blockParams.has(parts[0])) return UNKNOWN;
      value = scopes[Math.max(0, scopes.length - 1 - node.depth)];
    }
    const walked = [];
    for (const part of parts) {
      if (value === UNKNOWN) return UNKNOWN;
      if (Array.isArray(value)) {
        if (part === 'length' || /^\d+$/.test(part)) { value = part === 'length' ? 0 : (value[0] ?? UNKNOWN); walked.push(part); continue; }
        value = undefined;
      } else if (value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, part)) {
        walked.push(part);
        value = value[part];
        continue;
      } else if (value && typeof value === 'object') {
        const hint = closest(part, Object.keys(value));
        const prefix = node.original.slice(0, node.original.length - parts.slice(walked.length).join('.').length);
        warn(node, `{{${node.original}}} is not a field LISCO fills in, so it prints nothing.${hint ? ` Did you mean {{${prefix}${hint}${parts.length > walked.length + 1 ? `.${parts.slice(walked.length + 1).join('.')}` : ''}}}?` : ''}`);
        return UNKNOWN;
      }
      warn(node, `{{${node.original}}} is not a field LISCO fills in, so it prints nothing.`);
      return UNKNOWN;
    }
    return value;
  };
  const visit = (node, scopes, blockParams) => {
    if (!node) return;
    if (Array.isArray(node)) { node.forEach((n) => visit(n, scopes, blockParams)); return; }
    switch (node.type) {
      case 'Program': visit(node.body, scopes, blockParams); break;
      case 'MustacheStatement':
      case 'SubExpression': {
        const isCall = (node.params && node.params.length) || (node.hash && node.hash.pairs.length) || node.type === 'SubExpression';
        if (isCall) {
          node.params.forEach((pr) => (pr.type === 'SubExpression' ? visit(pr, scopes, blockParams) : resolve(pr, scopes, blockParams)));
        } else {
          resolve(node.path, scopes, blockParams);
        }
        break;
      }
      case 'BlockStatement': {
        const name = node.path.original;
        const inner = new Set([...blockParams, ...((node.program && node.program.blockParams) || [])]);
        let value;
        if (BLOCK_HELPERS.includes(name)) value = node.params[0] && node.params[0].type === 'PathExpression' ? resolve(node.params[0], scopes, blockParams) : UNKNOWN;
        else value = resolve(node.path, scopes, blockParams);
        let innerScope = scopes;
        if (name === 'each' || (!BLOCK_HELPERS.includes(name) && Array.isArray(value))) {
          const item = Array.isArray(value) ? (value[0] ?? UNKNOWN) : UNKNOWN;
          innerScope = [...scopes, item];
        } else if (name === 'with' || (!BLOCK_HELPERS.includes(name) && value && typeof value === 'object' && value !== UNKNOWN)) {
          innerScope = [...scopes, value];
        }
        visit(node.program, innerScope, inner);
        visit(node.inverse, scopes, blockParams);
        break;
      }
      default: break;
    }
  };
  visit(ast, [root], new Set());
  return warnings;
}

// Checks a design before it is saved: an error (TemplateError) stops it; warnings do not.
function checkTemplate(source, docType) {
  compile(source);
  // Problems Handlebars would only meet while printing (e.g. {{#if}} without a field inside an
  // {{#each}}), found now instead.
  const problem = usageProblem(Handlebars.parse(String(source || '')));
  if (problem) throw new TemplateError(`The template has an error on line ${problem.line}: ${problem.text}`);
  return { warnings: templateWarnings(source, docType) };
}

// What a template can use. Shown next to the editor.
const VARIABLE_GUIDE = [
  { group: 'Document', vars: [
    ['doc.title', 'QUOTATION, TAX INVOICE ...'], ['doc.typeLabel', 'Quotation, Tax invoice ...'], ['doc.number', 'QT-2026-27-0001'],
    ['doc.date', 'Date made'], ['doc.dueLabel', 'Valid until / Delivery by / Pay by / Due date'], ['doc.dueDate', 'That date'],
    ['doc.sourceLabel', 'Against quotation ...'], ['doc.sourceNumber', 'Number it was made from'], ['doc.enquiryCode', 'Enquiry ID'],
    ['doc.poNumber', "Customer's PO number (sales orders, and the invoices made from one)"], ['doc.poDate', 'PO date'],
    ['doc.placeOfSupply', 'Customer state'], ['doc.supplyLabel', 'Within state (CGST + SGST) ...'], ['doc.notes', 'Notes'],
    ['doc.terms', 'Terms and conditions'], ['doc.reason', 'Credit note reason'], ['doc.stageLabel', 'Open, Accepted, Cancelled ...'],
    ['doc.exportNote', 'Supply meant for export under LUT/bond without payment of IGST (export tax invoices)'],
    ['doc.lutNumber', 'LUT / bond number (Settings > Documents)'],
  ] },
  { group: 'Yes / no switches (use with {{#if}})', vars: [
    ['doc.isQuotation', ''], ['doc.isSalesOrder', ''], ['doc.isProforma', ''], ['doc.isInvoice', ''], ['doc.isCreditNote', ''], ['doc.isCancelled', ''],
    ['doc.isIntra', 'CGST + SGST'], ['doc.isInter', 'IGST'], ['doc.isExport', 'No GST'], ['doc.isExportInvoice', 'Export tax invoice'],
    ['doc.showBank', 'Proforma and tax invoice'],
    ['totals.hasDiscount', ''], ['totals.hasRoundOff', ''], ['currency.isForeign', 'Not in rupees'], ['payment.hasPayments', ''], ['payment.hasCredit', 'Credit notes issued'], ['payment.hasRefund', 'Refund due'],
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
    ['currency.grandInr', 'Total in rupees'], ['payment.paid', ''], ['payment.credited', 'Credit notes'], ['payment.balance', ''],
    ['payment.refundDue', 'Received and credited beyond the total'], ['payment.statusLabel', 'Paid, Part paid, Credited ...'],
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

// Standard designs saved before the current version of standard.html (sha256 of the file then).
// A standard design nobody edited is moved to the current file, so it gets its new parts (such
// as the export LUT line); one an admin changed is left alone.
const OLD_STANDARD_HTML = new Set([
  '6c8021d740e0f56428df5e6301eab16043fd6d5073bfced0fbd44edf71de538b', // before the export LUT line
  'ef0808039ceaa08da3e25ca608f2d7f5a30616ee82f6286847e96fcf5fcc1876', // before the credit note and refund lines
  '07d0c1d78a1a667b9ebca2da2d9ae3f8dc9c8e8610a5a1084cb8eba3b9f61d86', // before the customer PO lines
]);
let upgraded = null;

function upgradeSystemDesigns() {
  if (!upgraded) {
    upgraded = (async () => {
      const current = ORIGINAL.html('quotation');
      const rows = await db.query("SELECT id, html FROM print_templates WHERE is_system = 1 AND doc_type <> 'receipt'");
      for (const r of rows) {
        const hash = crypto.createHash('sha256').update(String(r.html || '')).digest('hex');
        if (OLD_STANDARD_HTML.has(hash) && r.html !== current) await db.run('UPDATE print_templates SET html = ? WHERE id = ?', [current, r.id]);
      }
    })().catch((err) => {
      upgraded = null;
      console.error('[print] could not update the standard designs:', err.message);
    });
  }
  return upgraded;
}

async function listTemplates({ docType, activeOnly = false } = {}) {
  await upgradeSystemDesigns();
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
  await upgradeSystemDesigns();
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

// The logo and signature folder (BRANDING_DIR in .env; tests use their own).
function brandingDir() {
  return config.brandingDir || path.join(__dirname, '..', '..', 'data', 'branding');
}
const IMAGE_MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };

function brandingDataUri(fileName) {
  if (!fileName || !/^[a-z]+\.(png|jpe?g|webp)$/.test(fileName)) return '';
  const file = path.join(brandingDir(), fileName);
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
const PAYMENT_STATUS_LABELS = { unpaid: 'Unpaid', partial: 'Part paid', paid: 'Paid', credited: 'Credited' };

function buildContext(docRow, items, extra = {}) {
  const settings = extra.settings || {};
  const seller = sellerOf(docRow, settings);
  const currency = extra.currency || { code: docRow.currency_code || 'INR', symbol: (docRow.currency_code || 'INR') === 'INR' ? '\u20b9' : docRow.currency_code };
  const code = currency.code || 'INR';
  const num = (n) => docs.formatSigned(n, code); // −0.49 for a negative amount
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
    const row = byRate.get(r) || { taxable: 0, tax: 0, cgst: 0, sgst: 0 };
    const tax = Number(it.tax_amount || 0);
    const half = docs.round2(tax / 2);
    row.taxable = docs.round2(row.taxable + Number(it.taxable_amount || 0));
    row.tax = docs.round2(row.tax + tax);
    row.cgst = docs.round2(row.cgst + half);
    row.sgst = docs.round2(row.sgst + docs.round2(tax - half));
    byRate.set(r, row);
  }
  // GST by rate, line by line as the totals are worked out (documents.calculate): within the state
  // each line's CGST and SGST are half its tax, so the rows add up to the CGST and SGST totals.
  // Documents saved before halves were rounded that way may have split an odd paisa the other way
  // (a line tax of 8.45 saved as CGST 4.22 + SGST 4.23), so the rows are made to add up to the
  // saved totals: with one rate the row shows them; with several, a difference goes on the row with
  // the most tax. New documents already add up and print unchanged.
  const rateRows = [...byRate.entries()].sort((a, b) => a[0] - b[0]);
  if (supply === 'intra' && rateRows.length) {
    const saved = { cgst: docs.round2(Number(docRow.cgst_total) || 0), sgst: docs.round2(Number(docRow.sgst_total) || 0) };
    if (rateRows.length === 1) {
      Object.assign(rateRows[0][1], saved);
    } else {
      const largest = rateRows.reduce((best, row) => (row[1].tax > best[1].tax ? row : best))[1];
      for (const k of ['cgst', 'sgst']) {
        const diff = docs.round2(saved[k] - rateRows.reduce((sum, row) => sum + row[1][k], 0));
        if (diff) largest[k] = docs.round2(largest[k] + diff);
      }
    }
  }
  const taxSummary = rateRows.map(([r, v]) => ({
    rate: String(r),
    taxable: num(v.taxable),
    cgst: supply === 'intra' ? num(v.cgst) : num(0),
    sgst: supply === 'intra' ? num(v.sgst) : num(0),
    igst: supply === 'inter' ? num(v.tax) : num(0),
    tax: num(v.tax),
  }));

  const taxable = Number(docRow.taxable_total);
  const totalTax = docs.round2(Number(docRow.cgst_total) + Number(docRow.sgst_total) + Number(docRow.igst_total));
  const roundOff = docs.round2(Number(docRow.grand_total) - docs.round2(taxable + totalTax));
  const paid = Number(extra.paid ?? docRow.amount_paid ?? 0);
  const credited = Number(extra.credited || 0);
  const balance = docs.round2(Number(docRow.grand_total) - credited - paid);
  const exportInvoice = docs.isExportInvoice(docRow);
  const lutNumber = exportInvoice ? String(extra.lutNumber !== undefined ? extra.lutNumber || '' : docs.lutNumberOf(docRow, settings)) : '';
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
      // The customer's purchase order (sales orders, and the proforma and tax invoice made from one).
      poNumber: docRow.customer_po_number || '',
      poDate: docRow.customer_po_number && docRow.customer_po_date ? docs.formatDate(docRow.customer_po_date) : '',
      enquiryCode: extra.enquiryCode || '',
      placeOfSupply: [docRow.customer_state, docs.stateCode(docRow.customer_state) ? `(${docs.stateCode(docRow.customer_state)})` : ''].filter(Boolean).join(' ') || (supply === 'export' ? 'Outside India' : '-'),
      supplyLabel: SUPPLY_LABELS[supply] || '',
      notes: docRow.notes || '',
      terms: docRow.terms || '',
      // Only a credit note prints a reason; on other documents the field is internal.
      reason: docRow.doc_type === 'credit_note' ? docRow.reason || '' : '',
      exportNote: exportInvoice ? docs.EXPORT_LUT_TEXT : '',
      lutNumber,
      stage: docRow.stage,
      stageLabel: docs.STAGE_LABELS[docRow.stage] || '',
      isQuotation: docRow.doc_type === 'quotation',
      isSalesOrder: docRow.doc_type === 'sales_order',
      isProforma: docRow.doc_type === 'proforma',
      isInvoice: docRow.doc_type === 'invoice',
      isCreditNote: docRow.doc_type === 'credit_note',
      isCancelled: docRow.stage === 'cancelled',
      isIntra: supply === 'intra',
      isInter: supply === 'inter',
      isExport: supply === 'export',
      isExportInvoice: exportInvoice,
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
      refundDue: cash(Math.max(-balance, 0)),
      hasRefund: balance < -0.004,
      hasCredit: credited > 0.004,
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
    customer_gstin: '24AAACS1234K1ZN',
    customer_phone: '+91 98250 11223',
    customer_email: 'purchase@sabarmatitex.example',
    subtotal: 98400, discount_total: 4200, taxable_total: 93700, cgst_total: 8211, sgst_total: 8211, igst_total: 0,
    grand_total: 110122, grand_total_inr: 110122, exchange_rate: 1, currency_code: currency ? currency.code : 'INR',
    notes: 'Delivery within 3 weeks of the confirmed order.',
    customer_po_number: ['sales_order', 'proforma', 'invoice'].includes(type) ? 'PO/2026/0457' : '',
    customer_po_date: ['sales_order', 'proforma', 'invoice'].includes(type) ? new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10) : '',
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
  const fn = compile(template.html);
  let body;
  try {
    body = fn(context);
  } catch (err) {
    throw new TemplateError(`The template has an error ${explainError(template.html, err)}`);
  }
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
  brandingDir,
  IMAGE_MIME,
  TemplateError,
  compile,
  checkTemplate,
  templateWarnings,
  upgradeSystemDesigns,
  listTemplates,
  templateFor,
  buildContext,
  sampleContext,
  documentHtml,
  htmlToPdf,
  printAvailable,
  closeBrowser,
};

// Older code reads the folder as a constant; it follows brandingDir().
Object.defineProperty(module.exports, 'BRANDING_DIR', { get: brandingDir, enumerable: true });
