const crypto = require('node:crypto');
const express = require('express');
const ExcelJS = require('exceljs');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { isSalespersonAssignedToExhibition } = require('./auth');
const welcome = require('../utils/welcome');
const inbox = require('../utils/inbox');
const followups = require('../utils/followups');
const { logActivity, describeHistory, statusLabel, captureLabel } = require('../utils/activity');
const { phoneDigitsSql, phoneSearchDigits } = require('../utils/phoneSearch');
const { EMAIL_FORMAT_RE, InputError, phoneHasLetters, queryString, isRealDate, isUniqueViolation, safeId } = require('../utils/validate');

const router = express.Router();

// The same per-field limits apply when an enquiry is created and when it is edited.
const ENQUIRY_TEXT_LIMITS = { contact_name: 120, company_name: 160, mobile: 32, whatsapp_number: 32, email: 254, designation: 120, website: 300, address: 400, city: 80, state: 80, country: 80, pincode: 20, notes: 2000 };
const NOTE_MAX = 2000;
const REQUIREMENT_NOTES_MAX = 500;
const STATUSES = ['new', 'contacted', 'qualified', 'closed'];

// Each field by the name the forms give it, for the messages people read.
const FIELD_NAMES = {
  contact_name: 'Contact person', company_name: 'Company name', mobile: 'Mobile number', whatsapp_number: 'WhatsApp number',
  email: 'Email', designation: 'Designation', website: 'Website', address: 'Address', city: 'City', state: 'State',
  country: 'Country', pincode: 'PIN code', notes: 'Notes',
};
const notText = (field) => `${FIELD_NAMES[field]} must be text`;
const tooLong = (field, max) => `${FIELD_NAMES[field]} ${field === 'notes' ? 'are' : 'is'} too long (${max} characters at most)`;

// Expected problems (InputError) keep their message; anything else is logged and gets a plain one,
// never a database driver's text.
function fail(res, err, message = 'Something went wrong. Please try again.') {
  if (err instanceof InputError) return res.status(err.status).json({ error: err.message });
  console.error('[enquiries]', err);
  return res.status(500).json({ error: message });
}

// India's calendar days: the business runs on India time (UTC+5:30) and times are stored in UTC.
const IST_OFFSET_MS = 330 * 60000;
const DAY_MS = 86400000;
// The stored (UTC) time at which India day `day` (plus `plusDays`) begins.
function indiaDayStartUtc(day, plusDays = 0) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + plusDays * DAY_MS - IST_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
}
// A stored UTC time as India time, 'YYYY-MM-DD HH:MM'.
function indiaTime(stamp) {
  const ms = Date.parse(`${String(stamp || '').trim().replace(' ', 'T').slice(0, 19)}Z`);
  return Number.isNaN(ms) ? String(stamp || '') : new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' ');
}

function readDay(value, label) {
  const s = queryString(value).trim();
  if (!s) return '';
  if (!isRealDate(s)) throw new InputError(`The ${label} date is not a real date`);
  if (s < '1900-01-01' || s > '2999-12-31') throw new InputError(`Choose a ${label} date between the years 1900 and 2999`);
  return s;
}

function filterId(value, message) {
  if (value === undefined || value === '') return null;
  const id = safeId(value);
  if (!id) throw new InputError(message);
  return id;
}

// Two ways of writing the same phone number ("+91 98250 11111" and "98250-11111").
function samePhone(a, b) {
  const da = String(a || '').replace(/\D/g, '');
  const dbs = String(b || '').replace(/\D/g, '');
  if (!da || !dbs) return false;
  if (da === dbs) return true;
  const na = inbox.normalizePhone(a);
  return Boolean(na) && na === inbox.normalizePhone(b);
}

const SORT_ALLOWLIST = {
  created_at: 'en.created_at',
  enquiry_code: 'en.enquiry_code',
  company_name: 'en.company_name',
  contact_name: 'en.contact_name',
  status: 'en.status',
  salesperson_name: 'u.name',
  exhibition_name: 'ex.name',
  products_count: '(SELECT COUNT(*) FROM enquiry_products ep WHERE ep.enquiry_id = en.id)',
  wa_status: 'en.wa_status',
  email_status: 'en.email_status',
};

function safeExcelCell(val) {
  const s = String(val ?? '');
  // = @ tab CR always start a formula. + and - do too, unless the cell is just a phone number
  // or a signed number such as "+91 98200 12345" or "-5", which must stay readable.
  if (/^[=@\t\r]/.test(s) || (/^[+-]/.test(s) && !/^[+-][\d\s().-]*$/.test(s))) {
    return `'${s}`;
  }
  return s;
}

function csvCell(val) {
  const safe = safeExcelCell(val);
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

const WELCOME_STATUS_LABELS = {
  pending: 'Sending',
  sent: 'Sent',
  delivered: 'Delivered',
  read: 'Read',
  failed: 'Failed',
  skipped: 'Not sent',
  not_sent: 'Not sent',
};
function welcomeLabel(status) {
  return WELCOME_STATUS_LABELS[status] || 'Not sent';
}

function normalizePhoneDigits(phone) {
  return String(phone || '').replace(/\D/g, '').slice(-10);
}

// A visitor's welcome result: the best of their WhatsApp and email welcomes
// (read > delivered > sent > sending > failed > skipped > not sent).
const WELCOME_BEST_SQL = `(CASE
  WHEN en.wa_status = 'read' OR en.email_status = 'read' THEN 'read'
  WHEN en.wa_status = 'delivered' OR en.email_status = 'delivered' THEN 'delivered'
  WHEN en.wa_status = 'sent' OR en.email_status = 'sent' THEN 'sent'
  WHEN en.wa_status = 'pending' OR en.email_status = 'pending' THEN 'pending'
  WHEN en.wa_status = 'failed' OR en.email_status = 'failed' THEN 'failed'
  WHEN en.wa_status = 'skipped' OR en.email_status = 'skipped' THEN 'skipped'
  ELSE 'not_sent' END)`;

async function buildEnquiryFilter(queryParams, user) {
  const { salespersonId, productId, exhibitionId, welcomeStatus, scanMethod } = queryParams;
  const search = queryString(queryParams.search);
  const status = queryString(queryParams.status);
  // India days: a visitor captured at 01:00 India time on the 18th is on the 18th.
  const dateFrom = readDay(queryParams.dateFrom, 'From');
  const dateTo = readDay(queryParams.dateTo, 'To');
  let where = ' WHERE 1=1';
  const params = [];

  if (user.role !== 'admin') {
    where += ' AND en.salesperson_id = ?';
    params.push(user.id);
    where += ` AND (
      en.exhibition_id = ? OR EXISTS (
        SELECT 1 FROM exhibition_salespeople es WHERE es.exhibition_id = en.exhibition_id AND es.user_id = ?
      )
    )`;
    params.push(user.assigned_exhibition_id || 0, user.id);
  } else {
    const spId = filterId(salespersonId, 'Choose a salesperson from the list');
    if (spId) {
      where += ' AND en.salesperson_id = ?';
      params.push(spId);
    }
  }

  const exId = filterId(exhibitionId, 'Choose an exhibition from the list');
  if (exId) {
    where += ' AND en.exhibition_id = ?';
    params.push(exId);
  }

  const prodId = filterId(productId, 'Choose a product from the list');
  if (prodId) {
    where += ' AND EXISTS (SELECT 1 FROM enquiry_products ep WHERE ep.enquiry_id = en.id AND ep.product_id = ?)';
    params.push(prodId);
  }

  if (dateFrom) {
    where += ' AND en.created_at >= ?';
    params.push(indiaDayStartUtc(dateFrom));
  }

  if (dateTo) {
    where += ' AND en.created_at < ?';
    params.push(indiaDayStartUtc(dateTo, 1));
  }

  if (status) {
    where += ' AND en.status = ?';
    params.push(status);
  }

  if (scanMethod && ['qr', 'ocr', 'manual'].includes(scanMethod)) {
    where += ' AND en.scan_method = ?';
    params.push(scanMethod);
  }

  if (welcomeStatus) {
    // "sent,delivered,read", "pending" or "skipped,not_sent" ("Not sent": neither channel got the
    // welcome through) match the visitor's best result across WhatsApp and email. "failed" (Welcome
    // not delivered) matches a failure on either channel, as the dashboard counts it, so it can be
    // sent again.
    const wanted = String(welcomeStatus).split(',').map((v) => v.trim()).filter((v) => /^[a-z_]{1,32}$/.test(v)).slice(0, 8);
    const best = wanted.filter((v) => v !== 'failed');
    const either = [];
    if (best.length) {
      either.push(`${WELCOME_BEST_SQL} IN (${best.map(() => '?').join(', ')})`);
      params.push(...best);
    }
    if (wanted.includes('failed')) either.push("(en.wa_status = 'failed' OR en.email_status = 'failed')");
    if (either.length) where += ` AND (${either.join(' OR ')})`;
  }

  if (search && search.trim()) {
    // A search box is not a pattern box: % and _ typed by a person must match themselves.
    // The escape character is '!', not a backslash: MySQL reads ESCAPE '\\' as an unfinished string.
    const literal = search.trim().toLowerCase().replace(/[!%_]/g, (m) => `!${m}`);
    const q = `%${literal}%`;
    // "98765 43210", "+91 9876543210" and "9876543210" all find a number saved as "+91 98765 43210".
    const phone = phoneSearchDigits(search);
    where += ` AND (
      LOWER(en.enquiry_code) LIKE ? ESCAPE '!' OR
      LOWER(en.company_name) LIKE ? ESCAPE '!' OR
      LOWER(en.contact_name) LIKE ? ESCAPE '!' OR
      LOWER(en.mobile) LIKE ? ESCAPE '!' OR
      LOWER(en.email) LIKE ? ESCAPE '!'${phone ? ` OR
      ${phoneDigitsSql('en.mobile')} LIKE ? OR
      ${phoneDigitsSql('en.whatsapp_number')} LIKE ?` : ''}
    )`;
    params.push(q, q, q, q, q);
    if (phone) params.push(`%${phone}%`, `%${phone}%`);
  }

  return { where, params };
}

async function hydrateEnquiries(rows, req = null) {
  if (!rows || rows.length === 0) return rows;
  const ids = rows.map((r) => r.id);
  const placeholders = ids.map(() => '?').join(',');

  const productRows = await db.query(
    `SELECT ep.enquiry_id, ep.product_id, ep.quantity, ep.requirement_notes,
            COALESCE(NULLIF(ep.product_name, ''), p.name) AS product_name,
            COALESCE(NULLIF(ep.sku, ''), p.sku) AS sku,
            CASE WHEN ep.unit_price > 0 THEN ep.unit_price ELSE COALESCE(p.unit_price, 0) END AS unit_price,
            COALESCE(NULLIF(ep.unit_label, ''), p.unit_label, 'Unit') AS unit_label,
            COALESCE(NULLIF(ep.category_name, ''), c.name, '') AS category_name,
            p.image_url
     FROM enquiry_products ep
     LEFT JOIN products p ON p.id = ep.product_id
     LEFT JOIN categories c ON c.id = p.category_id
     WHERE ep.enquiry_id IN (${placeholders})
     ORDER BY ep.enquiry_id, ep.id`,
    ids
  );

  const convRows = await db.query(
    `SELECT id, enquiry_id, channel, assignee_id, status FROM conversations WHERE enquiry_id IN (${placeholders}) ORDER BY id`,
    ids
  );
  const convByEnq = new Map();
  for (const c of convRows) {
    if (req && req.user && !inbox.canSee(req.user, c)) continue;
    if (!convByEnq.has(c.enquiry_id)) convByEnq.set(c.enquiry_id, []);
    convByEnq.get(c.enquiry_id).push({ id: Number(c.id), channel: c.channel, status: c.status });
  }

  const followupCounts = await db.query(
    `SELECT enquiry_id, COUNT(*) AS cnt FROM enquiry_followups WHERE enquiry_id IN (${placeholders}) GROUP BY enquiry_id`,
    ids
  );
  const noteCounts = await db.query(
    `SELECT enquiry_id, COUNT(*) AS cnt FROM enquiry_notes WHERE enquiry_id IN (${placeholders}) GROUP BY enquiry_id`,
    ids
  );

  const productsByEnq = new Map();
  for (const pr of productRows) {
    if (!productsByEnq.has(pr.enquiry_id)) productsByEnq.set(pr.enquiry_id, []);
    productsByEnq.get(pr.enquiry_id).push(pr);
  }

  const fuMap = new Map(followupCounts.map((f) => [f.enquiry_id, Number(f.cnt)]));
  const noteMap = new Map(noteCounts.map((n) => [n.enquiry_id, Number(n.cnt)]));

  for (const row of rows) {
    row.products = productsByEnq.get(row.id) || [];
    row.products_total_quantity = row.products.reduce((sum, p) => sum + Number(p.quantity || 0), 0);
    row.products_total_value = row.products.reduce((sum, p) => sum + Number(p.unit_price || 0) * Number(p.quantity || 0), 0);
    row.welcome = welcome.welcomeView(row);
    row.conversations = convByEnq.get(row.id) || [];
    row.followup_count = fuMap.get(row.id) || 0;
    row.note_count = noteMap.get(row.id) || 0;
  }
  return rows;
}

async function authorizeEnquiryAccess(enquiryId, user) {
  // "abc", "1.5" or 99999999999999999999 can't be an enquiry: the same 404 on SQLite and PostgreSQL.
  const id = safeId(enquiryId);
  if (!id) return { error: 'Enquiry not found', status: 404 };
  const row = await db.get(
    `SELECT en.*, u.name AS salesperson_name, u.email AS salesperson_email, u.phone AS salesperson_phone,
            ex.name AS exhibition_name, ex.code AS exhibition_code, ex.venue AS exhibition_venue
     FROM enquiries en
     JOIN users u ON u.id = en.salesperson_id
     JOIN exhibitions ex ON ex.id = en.exhibition_id
     WHERE en.id = ?`,
    [id]
  );
  if (!row) return { error: 'Enquiry not found', status: 404 };

  if (user.role !== 'admin') {
    const assigned = await isSalespersonAssignedToExhibition(user.id, user.assigned_exhibition_id, row.exhibition_id);
    if (row.salesperson_id !== user.id || !assigned) {
      return { error: 'Access denied', status: 403 };
    }
  }
  return { row };
}

// The list's order (sortBy, sortDir), also used by the exports so a file is in the order on screen.
function orderBy(query) {
  const key = queryString(query.sortBy);
  const col = Object.prototype.hasOwnProperty.call(SORT_ALLOWLIST, key) ? SORT_ALLOWLIST[key] : 'en.created_at';
  const dir = queryString(query.sortDir).toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
  return `ORDER BY ${col} ${dir}, en.id ${dir}`;
}

router.get('/', requireAuth, async (req, res) => {
  try {
    const { where, params } = await buildEnquiryFilter(req.query, req.user);

    const page = Math.max(1, Number.parseInt(req.query.page || '1', 10) || 1);
    const requestedLimit = Number.parseInt(req.query.limit || '100', 10) || 100;
    const limit = Math.min(100, Math.max(1, requestedLimit));
    const offset = (page - 1) * limit;

    const totalRow = await db.get(
      `SELECT COUNT(*) AS cnt FROM enquiries en ${where}`,
      params
    );
    const total = Number(totalRow?.cnt || 0);

    const rows = await db.query(
      `SELECT en.*, u.name AS salesperson_name, u.username AS salesperson_username,
              ex.name AS exhibition_name, ex.code AS exhibition_code, ex.venue AS exhibition_venue
       FROM enquiries en
       JOIN users u ON u.id = en.salesperson_id
       JOIN exhibitions ex ON ex.id = en.exhibition_id
       ${where}
       ${orderBy(req.query)}
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    await hydrateEnquiries(rows, req);

    res.json({
      enquiries: rows,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (err) {
    fail(res, err, 'The enquiries could not be loaded. Please try again.');
  }
});

// ---------------------------------------------------------------------------
// Exports: the Excel sheet and the CSV file have the same columns, rows and order as the list
// (same filters and the same sortBy / sortDir), in the words the screens use.
// ---------------------------------------------------------------------------

const EXPORT_COLUMNS = [
  ['Enquiry ID', 18], ['Date & Time', 18], ['Exhibition', 28], ['Salesperson', 20], ['Company Name', 28],
  ['Contact Person', 22], ['Designation', 20], ['Mobile / WhatsApp', 24], ['Email', 26], ['Website', 24],
  ['Address / Location', 36], ['Selected Products', 40], ['Scan Method', 16], ['WhatsApp welcome', 16],
  ['Email welcome', 16], ['Lead Status', 14], ['Notes', 32],
];

// The mobile, and the WhatsApp number too when it is a different number.
function phonesCell(r) {
  const mobile = String(r.mobile || '').trim();
  const wa = String(r.whatsapp_number || '').trim();
  if (!wa || samePhone(wa, mobile)) return mobile;
  return mobile ? `Mobile: ${mobile} / WhatsApp: ${wa}` : `WhatsApp: ${wa}`;
}

// The address with the city, state, PIN code and country it doesn't already mention.
function locationCell(r) {
  const address = String(r.address || '').trim();
  const lower = address.toLowerCase();
  const more = [r.city, r.state, r.pincode, r.country]
    .map((v) => String(v || '').trim())
    .filter((v) => v && !lower.includes(v.toLowerCase()));
  return [address, ...more].filter(Boolean).join(', ');
}

function exportValues(r) {
  const products = (r.products || [])
    .map((p) => `${p.product_name} (Qty: ${p.quantity}${p.requirement_notes ? `, ${p.requirement_notes}` : ''})`)
    .join('; ');
  return [
    r.enquiry_code, indiaTime(r.created_at), r.exhibition_name, r.salesperson_name, r.company_name,
    r.contact_name, r.designation || '', phonesCell(r), r.email || '', r.website || '',
    locationCell(r), products, captureLabel(r.scan_method), welcomeLabel(r.wa_status), welcomeLabel(r.email_status),
    statusLabel(r.status), r.notes || '',
  ];
}

async function exportRows(req) {
  const { where, params } = await buildEnquiryFilter(req.query, req.user);
  const rows = await db.query(
    `SELECT en.*, u.name AS salesperson_name, ex.name AS exhibition_name, ex.venue AS exhibition_venue
     FROM enquiries en
     JOIN users u ON u.id = en.salesperson_id
     JOIN exhibitions ex ON ex.id = en.exhibition_id
     ${where}
     ${orderBy(req.query)}`,
    params
  );
  await hydrateEnquiries(rows, req);
  return rows;
}

// Named after today's date in India.
const exportName = (ext) => `exhibition-enquiries-${new Date(Date.now() + IST_OFFSET_MS).toISOString().slice(0, 10)}.${ext}`;

router.get('/export/excel', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await exportRows(req);

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Digital Exhibition Lead Management System';
    workbook.created = new Date();

    const sheet = workbook.addWorksheet('Visitor Enquiries');
    sheet.columns = EXPORT_COLUMNS.map(([header, width], i) => ({ header, key: `c${i}`, width }));

    const headerRow = sheet.getRow(1);
    headerRow.height = 26;
    headerRow.eachCell((cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFB91C1C' } };
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
      cell.alignment = { vertical: 'middle', horizontal: 'left' };
    });

    for (const r of rows) sheet.addRow(exportValues(r).map(safeExcelCell));

    // Filter arrows on every column.
    sheet.autoFilter = `A1:${String.fromCharCode(64 + EXPORT_COLUMNS.length)}1`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${exportName('xlsx')}"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    fail(res, err, 'The Excel file could not be made. Please try again.');
  }
});

router.get('/export/csv', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await exportRows(req);
    const lines = [EXPORT_COLUMNS.map(([header]) => csvCell(header)).join(',')];
    for (const r of rows) lines.push(exportValues(r).map(csvCell).join(','));

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${exportName('csv')}"`);
    // The byte order mark tells Excel the file is UTF-8, so names like "Müller" open correctly.
    res.send(`\uFEFF${lines.join('\r\n')}`);
  } catch (err) {
    fail(res, err, 'The CSV file could not be made. Please try again.');
  }
});

// The visitor's history, newest first: what was logged against the enquiry and against its
// quotations and invoices, each with a plain sentence (`text`) saying what happened.
async function historyOf(enquiryId) {
  const own = await db.query(
    `SELECT a.id, a.action, a.details_json, a.created_at, u.name AS actor_name
     FROM activity_logs a
     LEFT JOIN users u ON u.id = a.actor_user_id
     WHERE a.entity_type = 'enquiry' AND a.entity_id = ?`,
    [enquiryId]
  );
  const docs = await db.query(
    `SELECT a.id, a.action, a.details_json, a.created_at, u.name AS actor_name,
            d.id AS document_id, d.doc_type, d.doc_number, d.currency_code
     FROM activity_logs a
     JOIN sales_documents d ON d.id = a.entity_id
     LEFT JOIN users u ON u.id = a.actor_user_id
     WHERE a.entity_type = 'document' AND d.enquiry_id = ?`,
    [enquiryId]
  );
  const all = [...own, ...docs].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || Number(b.id) - Number(a.id));
  await describeHistory(all);
  return all.map((h) => ({
    id: Number(h.id),
    action: h.action,
    details_json: h.details_json,
    created_at: h.created_at,
    actor_name: h.actor_name,
    text: h.text,
    document_id: h.document_id ? Number(h.document_id) : null,
    document_number: h.doc_number || null,
  }));
}

router.get('/:id', requireAuth, async (req, res) => {
  try {
    const id = safeId(req.params.id);
    if (!id) return res.status(404).json({ error: 'Enquiry not found' });
    const access = await authorizeEnquiryAccess(id, req.user);
    if (access.error) return res.status(access.status).json({ error: access.error });

    const row = access.row;
    await hydrateEnquiries([row], req);

    row.followups = await followups.list(req.user, { enquiryId: id, undated: true });
    row.notes_list = await db.query(
      `SELECT n.*, u.name AS user_name
       FROM enquiry_notes n
       LEFT JOIN users u ON u.id = n.user_id
       WHERE n.enquiry_id = ?
       ORDER BY n.created_at DESC, n.id DESC`,
      [id]
    );
    row.edit_history = await historyOf(id);

    // Possible duplicates at the same exhibition. A salesperson sees the details of their own
    // visitors only; another salesperson's visitor shows as its code.
    const phoneTail = normalizePhoneDigits(row.mobile);
    const sameExh = await db.query(
      'SELECT id, enquiry_code, contact_name, company_name, mobile, email, salesperson_id FROM enquiries WHERE exhibition_id = ? AND id != ? ORDER BY id',
      [row.exhibition_id, id]
    );
    row.duplicates = sameExh.filter((c) => {
      const sameP = phoneTail && phoneTail.length >= 7 && normalizePhoneDigits(c.mobile) === phoneTail;
      const sameE = row.email && c.email && c.email.toLowerCase() === row.email.toLowerCase();
      return sameP || sameE;
    }).map((c) => (req.user.role === 'admin' || Number(c.salesperson_id) === Number(req.user.id)
      ? { id: c.id, enquiry_code: c.enquiry_code, contact_name: c.contact_name, company_name: c.company_name, mobile: c.mobile, email: c.email }
      : { enquiry_code: c.enquiry_code, registered_by_other: true }));

    res.json({ enquiry: row });
  } catch (err) {
    fail(res, err, 'This enquiry could not be opened. Please try again.');
  }
});


// The visitor's conversations follow edits to the enquiry: name, number, email and salesperson.
async function refreshConversations(enquiryId) {
  const en = await db.get('SELECT contact_name, company_name, mobile, whatsapp_number, email, salesperson_id FROM enquiries WHERE id = ?', [enquiryId]);
  if (!en) return;
  const convs = await db.query('SELECT * FROM conversations WHERE enquiry_id = ? ORDER BY id', [enquiryId]);
  for (const c of convs) {
    const phone = inbox.normalizePhone(en.whatsapp_number || en.mobile) || c.contact_phone;
    const email = inbox.normalizeEmail(en.email) || c.contact_email;
    await db.run('UPDATE conversations SET contact_name = ?, contact_phone = ?, contact_email = ? WHERE id = ?',
      [en.contact_name || en.company_name || c.contact_name, phone, email, c.id]);
    if (Number(c.assignee_id) !== Number(en.salesperson_id)) {
      await inbox.assign(c, en.salesperson_id, null).catch(() => {});
    }
  }
}

router.put('/:id', requireAuth, async (req, res) => {
  try {
    const id = safeId(req.params.id);
    if (!id) return res.status(404).json({ error: 'Enquiry not found' });
    const access = await authorizeEnquiryAccess(id, req.user);
    if (access.error) return res.status(access.status).json({ error: access.error });
    const existing = access.row;
    const body = req.body && typeof req.body === 'object' ? req.body : {};

    const editable = [
      'company_name', 'contact_name', 'mobile', 'whatsapp_number', 'email',
      'designation', 'website', 'address', 'city', 'state', 'country', 'pincode', 'notes',
    ];
    const updates = {};
    const changedFields = {};

    for (const field of editable) {
      if (body[field] !== undefined) {
        const raw = body[field];
        if (raw !== null && typeof raw !== 'string') {
          return res.status(400).json({ error: notText(field) });
        }
        const val = String(raw ?? '').trim();
        if (val.length > ENQUIRY_TEXT_LIMITS[field]) {
          return res.status(400).json({ error: tooLong(field, ENQUIRY_TEXT_LIMITS[field]) });
        }
        if (['company_name', 'contact_name', 'mobile'].includes(field) && !val) {
          return res.status(400).json({ error: `${FIELD_NAMES[field]} can't be empty` });
        }
        if (field === 'email' && val && !EMAIL_FORMAT_RE.test(val)) {
          return res.status(400).json({ error: 'Enter a valid email address' });
        }
        if ((field === 'mobile' || field === 'whatsapp_number') && val) {
          if (phoneHasLetters(val)) {
            return res.status(400).json({ error: `${FIELD_NAMES[field]} can't contain letters` });
          }
          const d = val.replace(/\D/g, '');
          if (d.length < 7 || d.length > 15) {
            return res.status(400).json({ error: `${FIELD_NAMES[field]} needs 7 to 15 digits` });
          }
        }
        updates[field] = val;
        if (val !== String(existing[field] || '')) {
          changedFields[field] = { from: existing[field] || '', to: val };
        }
      }
    }

    // A WhatsApp number that was only a copy of the mobile follows a corrected mobile, so the
    // welcome and new chats go to the right phone. A separate WhatsApp number stays as it is.
    if (changedFields.mobile && body.whatsapp_number === undefined) {
      const oldWa = String(existing.whatsapp_number || '').trim();
      if (oldWa && samePhone(oldWa, existing.mobile) && !samePhone(oldWa, updates.mobile)) {
        updates.whatsapp_number = updates.mobile;
        changedFields.whatsapp_number = { from: oldWa, to: updates.mobile, followsMobile: true };
      }
    }

    if (req.user.role === 'admin' && body.status !== undefined) {
      if (!STATUSES.includes(body.status)) {
        return res.status(400).json({ error: 'Choose a status from the list: New, Contacted, Qualified or Closed' });
      }
      updates.status = body.status;
      if (body.status !== existing.status) {
        changedFields.status = { from: existing.status, to: body.status };
      }
    }

    if (Object.keys(updates).length === 0) {
      return res.json({ enquiry: existing });
    }

    const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const setClauses = Object.keys(updates).map((k) => `${k} = ?`).concat('updated_at = ?');
    const values = [...Object.values(updates), nowStr, id];

    await db.run(`UPDATE enquiries SET ${setClauses.join(', ')} WHERE id = ?`, values);
    // Only real changes go into the history.
    if (Object.keys(changedFields).length) {
      await logActivity({
        actorUserId: req.user.id,
        entityType: 'enquiry',
        entityId: id,
        action: 'enquiry.update',
        details: changedFields,
        ipAddress: req.ip || '',
      });
      await refreshConversations(id);
    }

    const refreshed = await authorizeEnquiryAccess(id, req.user);
    await hydrateEnquiries([refreshed.row], req);
    res.json({ enquiry: refreshed.row });
  } catch (err) {
    fail(res, err, 'The changes could not be saved. Please try again.');
  }
});

// Replace the product lines on an enquiry: add, remove, change quantity or requirement notes.
router.put('/:id/products', requireAuth, async (req, res) => {
  try {
    const id = safeId(req.params.id);
    if (!id) return res.status(404).json({ error: 'Enquiry not found' });
    const access = await authorizeEnquiryAccess(id, req.user);
    if (access.error) return res.status(access.status).json({ error: access.error });

    const items = Array.isArray(req.body?.products) ? req.body.products : null;
    if (!items) return res.status(400).json({ error: 'Products must be a list' });
    if (items.length === 0) return res.status(400).json({ error: 'An enquiry needs at least one product' });
    if (items.length > 50) return res.status(400).json({ error: 'Too many products on one enquiry (50 at most)' });

    const seen = new Set();
    const lines = [];
    for (const item of items) {
      const rawId = item?.product_id ?? item?.id;
      const prodId = typeof rawId === 'number' || typeof rawId === 'string' ? Number(rawId) : NaN;
      const qty = Number(item?.quantity ?? 1);
      const rawNotes = item?.requirement_notes ?? '';
      if (typeof rawNotes !== 'string') {
        return res.status(400).json({ error: 'Requirement notes must be text' });
      }
      const notes = rawNotes.trim();
      if (!Number.isSafeInteger(prodId) || prodId <= 0) {
        return res.status(400).json({ error: 'One of the chosen products does not exist in the catalogue. Choose the products again.' });
      }
      if (!Number.isInteger(qty) || qty < 1 || qty > 100000) {
        return res.status(400).json({ error: 'Quantity must be a whole number from 1 to 100000' });
      }
      if (notes.length > REQUIREMENT_NOTES_MAX) {
        return res.status(400).json({ error: `Requirement notes are too long (${REQUIREMENT_NOTES_MAX} characters at most)` });
      }
      if (seen.has(prodId)) {
        return res.status(400).json({ error: 'The same product appears twice; change its quantity instead' });
      }
      seen.add(prodId);
      const prod = await db.get(
        `SELECT p.id, p.name, p.sku, p.unit_price, p.unit_label, p.is_active, COALESCE(c.name, '') AS category_name
         FROM products p LEFT JOIN categories c ON c.id = p.category_id
         WHERE p.id = ?`,
        [prodId]
      );
      if (!prod) return res.status(400).json({ error: 'One of the chosen products does not exist in the catalogue. Choose the products again.' });
      if (!prod.is_active) return res.status(400).json({ error: `${prod.name} is archived and cannot be added` });
      lines.push({ prodId, qty, notes, prod });
    }

    const before = await db.query(
      'SELECT product_id, quantity, requirement_notes FROM enquiry_products WHERE enquiry_id = ? ORDER BY id',
      [id]
    );
    const beforeLines = before.map((b) => ({ product_id: Number(b.product_id), quantity: Number(b.quantity), requirement_notes: b.requirement_notes || '' }));
    const afterLines = lines.map((l) => ({ product_id: l.prodId, quantity: l.qty, requirement_notes: l.notes }));

    const changed = JSON.stringify(beforeLines) !== JSON.stringify(afterLines);
    if (changed) {
      await db.transaction(async () => {
        await db.run('DELETE FROM enquiry_products WHERE enquiry_id = ?', [id]);
        for (const l of lines) {
          await db.run(
            `INSERT INTO enquiry_products (
              enquiry_id, product_id, product_name, sku, unit_price, unit_label, category_name, quantity, requirement_notes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              id, l.prodId, l.prod.name || '', l.prod.sku || '', Number(l.prod.unit_price || 0),
              l.prod.unit_label || 'Unit', l.prod.category_name || '', l.qty, l.notes,
            ]
          );
        }
        const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
        await db.run('UPDATE enquiries SET updated_at = ? WHERE id = ?', [nowStr, id]);
      });
      await logActivity({
        actorUserId: req.user.id,
        entityType: 'enquiry',
        entityId: id,
        action: 'enquiry.products.update',
        details: { products: { from: beforeLines, to: afterLines } },
        ipAddress: req.ip || '',
      });
    }

    if (changed) {
      await refreshConversations(id);
    }

    const refreshed = await authorizeEnquiryAccess(id, req.user);
    await hydrateEnquiries([refreshed.row], req);
    res.json({ enquiry: refreshed.row });
  } catch (err) {
    fail(res, err, 'The products could not be saved. Please try again.');
  }
});

// Follow-ups of one enquiry. The calendar uses /api/followups; these stay for the enquiry screens
// and older callers (a follow-up added here without a title takes its note as the title).
// Ids in the address are checked before any lookup: "abc" or "1.5" get the same 404 as an id that
// doesn't exist, on SQLite and PostgreSQL alike.
function followupFail(res, err) {
  if (err instanceof followups.FollowupError) return res.status(err.status).json({ error: err.message });
  console.error('[followups]', err);
  return res.status(500).json({ error: 'Something went wrong with the follow-up' });
}

router.get('/:id/followups', requireAuth, async (req, res) => {
  try {
    const id = followups.wholeNumber(req.params.id);
    if (!id) return res.status(404).json({ error: 'Enquiry not found' });
    const access = await authorizeEnquiryAccess(id, req.user);
    if (access.error) return res.status(access.status).json({ error: access.error });
    res.json({ followups: await followups.list(req.user, { enquiryId: id, undated: true }) });
  } catch (err) {
    followupFail(res, err);
  }
});

router.post('/:id/followups', requireAuth, async (req, res) => {
  try {
    const id = followups.wholeNumber(req.params.id);
    if (!id) return res.status(404).json({ error: 'Enquiry not found' });
    const access = await authorizeEnquiryAccess(id, req.user);
    if (access.error) return res.status(access.status).json({ error: access.error });

    const created = await followups.create(req.user, { ...(req.body || {}), enquiry_id: id }, {
      authorizeEnquiry: authorizeEnquiryAccess,
      legacy: true,
    });
    await logActivity({
      actorUserId: req.user.id,
      entityType: 'enquiry',
      entityId: id,
      action: 'enquiry.followup_added',
      details: {
        followup_id: created.id, followup_type: created.followup_type, status: created.status,
        date: created.date || undefined, time: created.time || undefined,
      },
      ipAddress: req.ip || '',
    });
    res.status(201).json({ followup: created });
  } catch (err) {
    followupFail(res, err);
  }
});

router.patch('/:id/followups/:fid', requireAuth, async (req, res) => {
  try {
    const id = followups.wholeNumber(req.params.id);
    if (!id) return res.status(404).json({ error: 'Enquiry not found' });
    const access = await authorizeEnquiryAccess(id, req.user);
    if (access.error) return res.status(access.status).json({ error: access.error });
    const fid = followups.wholeNumber(req.params.fid);
    const existing = fid ? await db.get('SELECT id FROM enquiry_followups WHERE id = ? AND enquiry_id = ?', [fid, id]) : null;
    if (!existing) return res.status(404).json({ error: 'Follow-up not found' });
    const updated = await followups.update(req.user, fid, req.body, { authorizeEnquiry: authorizeEnquiryAccess });
    res.json({ followup: updated });
  } catch (err) {
    followupFail(res, err);
  }
});

// Internal Notes
router.get('/:id/notes', requireAuth, async (req, res) => {
  try {
    const id = safeId(req.params.id);
    if (!id) return res.status(404).json({ error: 'Enquiry not found' });
    const access = await authorizeEnquiryAccess(id, req.user);
    if (access.error) return res.status(access.status).json({ error: access.error });

    const notes = await db.query(
      `SELECT n.*, u.name AS user_name
       FROM enquiry_notes n
       LEFT JOIN users u ON u.id = n.user_id
       WHERE n.enquiry_id = ?
       ORDER BY n.created_at DESC, n.id DESC`,
      [id]
    );
    res.json({ notes });
  } catch (err) {
    fail(res, err, 'The notes could not be loaded. Please try again.');
  }
});

router.post('/:id/notes', requireAuth, async (req, res) => {
  try {
    const id = safeId(req.params.id);
    if (!id) return res.status(404).json({ error: 'Enquiry not found' });
    const access = await authorizeEnquiryAccess(id, req.user);
    if (access.error) return res.status(access.status).json({ error: access.error });

    const { note } = req.body || {};
    if (typeof note !== 'string' || !note.trim()) {
      return res.status(400).json({ error: 'Note text is required' });
    }
    if (note.trim().length > NOTE_MAX) {
      return res.status(400).json({ error: `Note is too long (${NOTE_MAX} characters at most)` });
    }
    const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const ins = await db.run(
      'INSERT INTO enquiry_notes (enquiry_id, user_id, note, created_at) VALUES (?, ?, ?, ?)',
      [id, req.user.id, String(note).trim(), nowStr]
    );

    await logActivity({
      actorUserId: req.user.id,
      entityType: 'enquiry',
      entityId: id,
      action: 'enquiry.note_added',
      details: { note_id: Number(ins.lastInsertRowid), note: note.trim().slice(0, 200) },
      ipAddress: req.ip || '',
    });

    const created = await db.get(
      'SELECT n.*, u.name AS user_name FROM enquiry_notes n LEFT JOIN users u ON u.id = n.user_id WHERE n.id = ?',
      [ins.lastInsertRowid]
    );
    res.status(201).json({ note: created });
  } catch (err) {
    fail(res, err, 'The note could not be saved. Please try again.');
  }
});

router.post('/', requireAuth, async (req, res) => {
  try {
    const {
      exhibition_id,
      company_name,
      contact_name,
      mobile,
      whatsapp_number,
      email,
      designation,
      website,
      address,
      city,
      state: addrState,
      country,
      pincode,
      notes,
      scan_method,
      raw_scan_text,
      field_sources,
      whatsapp_consent,
      idempotency_key,
      confirm_duplicate,
      products,
    } = req.body || {};

    const cleanIdemKey = idempotency_key && String(idempotency_key).trim()
      ? String(idempotency_key).trim().slice(0, 120)
      : null;

    if (cleanIdemKey) {
      // A replay returns the enquiry only to the person who created it. The key is unique across
      // the table, so anyone else reusing it gets a conflict, never someone else's visitor record.
      const keyOwner = await db.get('SELECT salesperson_id FROM enquiries WHERE idempotency_key = ? LIMIT 1', [cleanIdemKey]);
      if (keyOwner && Number(keyOwner.salesperson_id) !== Number(req.user.id)) {
        return res.status(409).json({ error: 'This submission key has already been used. Start a new enquiry and submit again.' });
      }
      const existingIdem = await db.get(
        `SELECT en.*, u.name AS salesperson_name, ex.name AS exhibition_name
         FROM enquiries en
         JOIN users u ON u.id = en.salesperson_id
         JOIN exhibitions ex ON ex.id = en.exhibition_id
         WHERE en.idempotency_key = ? LIMIT 1`,
        [cleanIdemKey]
      );
      if (existingIdem) {
        await hydrateEnquiries([existingIdem], req);
        return res.status(200).json({
          enquiry: existingIdem,
          welcome: existingIdem.welcome,
          idempotentReplay: true,
        });
      }
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    for (const [field, max] of Object.entries(ENQUIRY_TEXT_LIMITS)) {
      const v = body[field];
      if (v === undefined || v === null) continue;
      if (typeof v !== 'string') return res.status(400).json({ error: notText(field) });
      if (v.length > max) return res.status(400).json({ error: tooLong(field, max) });
    }
    if (!contact_name || !contact_name.trim()) return res.status(400).json({ error: 'Enter the contact person\'s name' });
    if (!company_name || !company_name.trim()) return res.status(400).json({ error: 'Enter the company name' });
    if (!mobile || !mobile.trim()) return res.status(400).json({ error: 'Enter the mobile number' });
    if (phoneHasLetters(mobile) || phoneHasLetters(whatsapp_number)) {
      return res.status(400).json({ error: 'Phone numbers can only contain digits, spaces, +, -, ( and )' });
    }
    const mobileDigits = mobile.replace(/\D/g, '');
    if (mobileDigits.length < 7 || mobileDigits.length > 15) {
      return res.status(400).json({ error: 'Mobile number needs 7 to 15 digits' });
    }
    const waPhone = (whatsapp_number && String(whatsapp_number).trim()) ? String(whatsapp_number).trim() : mobile.trim();
    const waDigits = waPhone.replace(/\D/g, '');
    if (waDigits.length < 7 || waDigits.length > 15) {
      return res.status(400).json({ error: 'WhatsApp number needs 7 to 15 digits' });
    }
    const cleanEmail = (email || '').trim();
    if (cleanEmail && !EMAIL_FORMAT_RE.test(cleanEmail)) {
      return res.status(400).json({ error: 'Enter a valid email address' });
    }
    if (!Array.isArray(products) || products.length === 0) {
      return res.status(400).json({ error: 'Choose at least one product the visitor is interested in' });
    }

    if (products.length > 50) {
      return res.status(400).json({ error: 'Too many products on one enquiry (50 at most)' });
    }
    const validatedItems = [];
    const seenProducts = new Set();
    for (const item of products) {
      const rawId = item?.product_id ?? item?.id;
      const prodId = typeof rawId === 'number' || typeof rawId === 'string' ? Number(rawId) : NaN;
      const qty = Number(item?.quantity ?? 1);
      if (!Number.isSafeInteger(prodId) || prodId <= 0) {
        return res.status(400).json({ error: 'One of the chosen products is no longer in the catalogue. Choose it again.' });
      }
      if (!Number.isInteger(qty) || qty < 1 || qty > 100000) {
        return res.status(400).json({ error: 'Quantity must be a whole number from 1 to 100000' });
      }
      if (seenProducts.has(prodId)) {
        return res.status(400).json({ error: 'The same product appears twice; change its quantity instead' });
      }
      seenProducts.add(prodId);
      const reqNotes = item?.requirement_notes ?? item?.notes ?? '';
      if (typeof reqNotes !== 'string' || reqNotes.length > REQUIREMENT_NOTES_MAX) {
        return res.status(400).json({ error: `Requirement notes must be text of at most ${REQUIREMENT_NOTES_MAX} characters` });
      }
      const prodRow = await db.get(
        `SELECT p.id, p.name, p.sku, p.unit_price, p.unit_label, p.is_active, COALESCE(c.name, '') AS category_name
         FROM products p LEFT JOIN categories c ON c.id = p.category_id
         WHERE p.id = ?`,
        [prodId]
      );
      if (!prodRow || !prodRow.is_active) {
        return res.status(400).json({
          error: prodRow && prodRow.name
            ? `${prodRow.name} is no longer in the catalogue. Remove it and choose the products again.`
            : 'One of the chosen products is no longer in the catalogue. Choose it again.',
        });
      }
      validatedItems.push({
        productId: prodId,
        name: prodRow.name,
        sku: prodRow.sku,
        unitPrice: Number(prodRow.unit_price || 0),
        unitLabel: prodRow.unit_label || 'Unit',
        categoryName: prodRow.category_name || '',
        quantity: Math.floor(qty),
        requirementNotes: String(item?.requirement_notes || item?.notes || '').trim(),
      });
    }

    const givenExhibition = exhibition_id !== undefined && exhibition_id !== null && exhibition_id !== '' && exhibition_id !== 0;
    const targetExhibitionId = givenExhibition ? safeId(exhibition_id) : safeId(req.user.assigned_exhibition_id);
    if (givenExhibition && !targetExhibitionId) {
      return res.status(404).json({ error: 'Selected exhibition not found' });
    }
    if (!targetExhibitionId) {
      return res.status(400).json({ error: 'An assigned exhibition is required to submit an enquiry' });
    }
    const exRow = await db.get('SELECT * FROM exhibitions WHERE id = ?', [targetExhibitionId]);
    if (!exRow || exRow.archived_at) {
      return res.status(404).json({ error: 'Selected exhibition not found' });
    }
    if (req.user.role !== 'admin') {
      const assigned = await isSalespersonAssignedToExhibition(req.user.id, req.user.assigned_exhibition_id, targetExhibitionId);
      if (!assigned) {
        return res.status(403).json({ error: 'You are not assigned to this exhibition' });
      }
    }
    if (exRow.status !== 'active') {
      const why = { upcoming: 'has not started yet', completed: 'is over', cancelled: 'was cancelled' }[exRow.status] || 'is not active';
      return res.status(400).json({ error: `This exhibition ${why}, so enquiries can't be saved for it. Ask an admin to make it active.` });
    }

    if (!confirm_duplicate) {
      const phoneTail = normalizePhoneDigits(mobile);
      const existingCandidates = await db.query(
        'SELECT id, enquiry_code, company_name, contact_name, mobile, email, created_at, salesperson_id FROM enquiries WHERE exhibition_id = ? ORDER BY id',
        [targetExhibitionId]
      );
      const matchOf = (c) => {
        if (phoneTail && phoneTail.length >= 7 && normalizePhoneDigits(c.mobile) === phoneTail) return 'mobile number';
        if (cleanEmail && c.email && c.email.toLowerCase() === cleanEmail.toLowerCase()) return 'email';
        return '';
      };
      const matches = existingCandidates.filter((c) => matchOf(c));
      const isAdmin = req.user.role === 'admin';
      // A salesperson is shown their own visitor first; another salesperson's visitor is never shown
      // to them beyond its code (the number or email alone must not look anyone up).
      const duplicate = matches.find((c) => Number(c.salesperson_id) === Number(req.user.id)) || matches[0];
      if (duplicate) {
        const visible = isAdmin || Number(duplicate.salesperson_id) === Number(req.user.id);
        const what = matchOf(duplicate);
        return res.status(409).json({
          error: visible
            ? `A visitor with the same ${what} is already registered at this exhibition (${duplicate.enquiry_code})`
            : `A visitor with the same ${what} is already registered at this exhibition by another salesperson (${duplicate.enquiry_code})`,
          requiresConfirmation: true,
          duplicate: visible
            ? {
              id: duplicate.id, enquiry_code: duplicate.enquiry_code, company_name: duplicate.company_name,
              contact_name: duplicate.contact_name, mobile: duplicate.mobile, email: duplicate.email, created_at: duplicate.created_at,
            }
            : { enquiry_code: duplicate.enquiry_code, registered_by_other: true },
        });
      }
    }

    const consent = whatsapp_consent === false || whatsapp_consent === 0 ? 0 : 1;
    const createdAt = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const year = new Date().getFullYear();

    const { enquiryId, enquiryCode } = await db.transaction(async () => {
      const tempCode = `TMP-${crypto.randomUUID()}`;
      const insertRes = await db.run(
        `INSERT INTO enquiries (
          enquiry_code, exhibition_id, salesperson_id, company_name, contact_name,
          mobile, whatsapp_number, email, designation, website, address, city, state, country, pincode,
          notes, scan_method, raw_scan_text, field_sources, whatsapp_consent, idempotency_key, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?)`,
        [
          tempCode,
          targetExhibitionId,
          req.user.id,
          company_name.trim(),
          contact_name.trim(),
          mobile.trim(),
          waPhone,
          cleanEmail,
          (designation || '').trim(),
          (website || '').trim(),
          (address || '').trim(),
          (city || '').trim(),
          (addrState || '').trim(),
          (country || '').trim(),
          (pincode || '').trim(),
          (notes || '').trim(),
          ['qr', 'ocr', 'manual'].includes(scan_method) ? scan_method : 'manual',
          typeof raw_scan_text === 'string' ? raw_scan_text.trim() : '',
          field_sources ? (typeof field_sources === 'string' ? field_sources : JSON.stringify(field_sources)) : '',
          consent,
          cleanIdemKey,
          createdAt,
        ]
      );

      const newId = insertRes.lastInsertRowid;
      const finalCode = `ENQ-${year}-${1000 + newId}`;
      await db.run('UPDATE enquiries SET enquiry_code = ? WHERE id = ?', [finalCode, newId]);

      const names = [];
      for (const item of validatedItems) {
        await db.run(
          `INSERT INTO enquiry_products (
            enquiry_id, product_id, product_name, sku, unit_price, unit_label, category_name, quantity, requirement_notes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            newId,
            item.productId,
            item.name,
            item.sku,
            item.unitPrice,
            item.unitLabel,
            item.categoryName,
            item.quantity,
            item.requirementNotes,
          ]
        );
        names.push(item.name);
      }

      // The consent record: who captured it, when, for which number.
      await db.run(
        `INSERT INTO activity_logs (actor_user_id, entity_type, entity_id, action, details_json, ip_address, created_at)
         VALUES (?, 'enquiry', ?, 'consent.recorded', ?, ?, ?)`,
        [req.user.id, newId, JSON.stringify({ phone: waPhone, granted: Number(consent) === 1, source: 'stall_form' }), req.ip || '', createdAt]
      );

      return { enquiryId: newId, enquiryCode: finalCode, productNames: names };
    });

    await logActivity({
      actorUserId: req.user.id,
      entityType: 'enquiry',
      entityId: enquiryId,
      action: 'enquiry.create',
      details: { enquiry_code: enquiryCode, exhibition_id: targetExhibitionId },
      ipAddress: req.ip || '',
    });

    // The welcome WhatsApp and email go out after this answer is sent, so a slow WhatsApp or
    // mail server never holds up the stall.
    await db.run("UPDATE enquiries SET wa_status = 'pending', email_status = 'pending' WHERE id = ?", [enquiryId]);
    welcome.queueWelcome(enquiryId);

    // Tell the admins (not the one who saved it) that a new visitor came in.
    setImmediate(async () => {
      try {
        const row = await db.get(
          `SELECT en.contact_name, en.company_name, en.mobile, u.name AS salesperson_name, ex.name AS exhibition_name
           FROM enquiries en JOIN users u ON u.id = en.salesperson_id JOIN exhibitions ex ON ex.id = en.exhibition_id WHERE en.id = ?`,
          [enquiryId]
        );
        if (!row) return;
        const who = row.contact_name && row.company_name ? `${row.contact_name} (${row.company_name})` : (row.contact_name || row.company_name || row.mobile || 'a visitor');
        await inbox.notifyAdmins('enquiry', `${row.salesperson_name} added ${who} at ${row.exhibition_name}`, `/admin/enquiries?enquiry=${enquiryId}`, { exceptUserId: req.user.id });
      } catch (err) {
        console.error('[enquiries] notify', err);
      }
    });

    const created = await db.get(
      `SELECT en.*, u.name AS salesperson_name, ex.name AS exhibition_name
       FROM enquiries en
       JOIN users u ON u.id = en.salesperson_id
       JOIN exhibitions ex ON ex.id = en.exhibition_id
       WHERE en.id = ?`,
      [enquiryId]
    );
    await hydrateEnquiries([created], req);

    res.status(201).json({
      enquiry: created,
      welcome: created.welcome,
    });
  } catch (err) {
    // Two saves with the same submission key at the same moment: the first one won.
    if (isUniqueViolation(err)) return res.status(409).json({ error: 'This enquiry was just saved. Check the enquiries list before saving it again.' });
    fail(res, err, 'The enquiry could not be saved. Please try again.');
  }
});

router.patch('/:id/status', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = safeId(req.params.id);
    if (!id) return res.status(404).json({ error: 'Enquiry not found' });
    const { status } = req.body || {};
    if (!STATUSES.includes(status)) {
      return res.status(400).json({ error: 'Choose a status from the list: New, Contacted, Qualified or Closed' });
    }
    const before = await db.get('SELECT status FROM enquiries WHERE id = ?', [id]);
    if (!before) return res.status(404).json({ error: 'Enquiry not found' });
    const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const upd = await db.run('UPDATE enquiries SET status = ?, updated_at = ? WHERE id = ?', [status, nowStr, id]);
    if (!upd || !upd.changes) {
      return res.status(404).json({ error: 'Enquiry not found' });
    }
    if (before.status !== status) {
      await logActivity({
        actorUserId: req.user.id,
        entityType: 'enquiry',
        entityId: id,
        action: 'enquiry.status_change',
        details: { status, from: before.status },
        ipAddress: req.ip || '',
      });
    }
    res.json({ id, status });
  } catch (err) {
    fail(res, err, 'The status could not be saved. Please try again.');
  }
});

router.authorizeEnquiryAccess = authorizeEnquiryAccess;
module.exports = router;
