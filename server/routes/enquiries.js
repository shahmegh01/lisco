const crypto = require('node:crypto');
const express = require('express');
const ExcelJS = require('exceljs');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { isSalespersonAssignedToExhibition } = require('./auth');
const welcome = require('../utils/welcome');
const inbox = require('../utils/inbox');
const { logActivity } = require('../utils/activity');
const { EMAIL_FORMAT_RE, phoneHasLetters, queryString } = require('../utils/validate');

const router = express.Router();

// The same per-field limits apply when an enquiry is created and when it is edited.
const ENQUIRY_TEXT_LIMITS = { contact_name: 120, company_name: 160, mobile: 32, whatsapp_number: 32, email: 254, designation: 120, website: 300, address: 400, city: 80, state: 80, country: 80, pincode: 20, notes: 2000 };
const NOTE_MAX = 2000;
const REQUIREMENT_NOTES_MAX = 500;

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

async function buildEnquiryFilter(queryParams, user) {
  const { salespersonId, productId, exhibitionId, dateFrom, dateTo, status, welcomeStatus, scanMethod } = queryParams;
  const search = queryString(queryParams.search);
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
  } else if (salespersonId) {
    where += ' AND en.salesperson_id = ?';
    params.push(Number(salespersonId));
  }

  if (exhibitionId) {
    where += ' AND en.exhibition_id = ?';
    params.push(Number(exhibitionId));
  }

  if (productId) {
    where += ' AND EXISTS (SELECT 1 FROM enquiry_products ep WHERE ep.enquiry_id = en.id AND ep.product_id = ?)';
    params.push(Number(productId));
  }

  if (dateFrom) {
    where += ' AND substr(en.created_at, 1, 10) >= ?';
    params.push(dateFrom);
  }

  if (dateTo) {
    where += ' AND substr(en.created_at, 1, 10) <= ?';
    params.push(dateTo);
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
    // WhatsApp or email welcome in one of these states ("failed", or "sent,delivered,read").
    const wanted = String(welcomeStatus).split(',').map((v) => v.trim()).filter((v) => /^[a-z_]{1,32}$/.test(v)).slice(0, 8);
    if (wanted.length) {
      const marks = wanted.map(() => '?').join(', ');
      where += ` AND (en.wa_status IN (${marks}) OR en.email_status IN (${marks}))`;
      params.push(...wanted, ...wanted);
    }
  }

  if (search && search.trim()) {
    // A search box is not a pattern box: % and _ typed by a person must match themselves.
    // The escape character is '!', not a backslash: MySQL reads ESCAPE '\\' as an unfinished string.
    const literal = search.trim().toLowerCase().replace(/[!%_]/g, (m) => `!${m}`);
    const q = `%${literal}%`;
    where += ` AND (
      LOWER(en.enquiry_code) LIKE ? ESCAPE '!' OR
      LOWER(en.company_name) LIKE ? ESCAPE '!' OR
      LOWER(en.contact_name) LIKE ? ESCAPE '!' OR
      LOWER(en.mobile) LIKE ? ESCAPE '!' OR
      LOWER(en.email) LIKE ? ESCAPE '!'
    )`;
    params.push(q, q, q, q, q);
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
  const row = await db.get(
    `SELECT en.*, u.name AS salesperson_name, u.email AS salesperson_email, u.phone AS salesperson_phone,
            ex.name AS exhibition_name, ex.code AS exhibition_code, ex.venue AS exhibition_venue
     FROM enquiries en
     JOIN users u ON u.id = en.salesperson_id
     JOIN exhibitions ex ON ex.id = en.exhibition_id
     WHERE en.id = ?`,
    [enquiryId]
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

router.get('/', requireAuth, async (req, res) => {
  try {
    const { where, params } = await buildEnquiryFilter(req.query, req.user);
    const sortCol = SORT_ALLOWLIST[req.query.sortBy] || 'en.created_at';
    const sortDir = String(req.query.sortDir || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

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
       ORDER BY ${sortCol} ${sortDir}, en.id ${sortDir}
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
    res.status(500).json({ error: err.message });
  }
});

router.get('/export/excel', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { where, params } = await buildEnquiryFilter(req.query, req.user);
    const rows = await db.query(
      `SELECT en.*, u.name AS salesperson_name, ex.name AS exhibition_name, ex.venue AS exhibition_venue
       FROM enquiries en
       JOIN users u ON u.id = en.salesperson_id
       JOIN exhibitions ex ON ex.id = en.exhibition_id
       ${where}
       ORDER BY en.created_at DESC, en.id DESC`,
      params
    );
    await hydrateEnquiries(rows, req);

    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'Digital Exhibition Lead Management System';
    workbook.created = new Date();

    const sheet = workbook.addWorksheet('Visitor Enquiries');
    sheet.columns = [
      { header: 'Enquiry ID', key: 'enquiry_code', width: 18 },
      { header: 'Date & Time', key: 'created_at', width: 20 },
      { header: 'Exhibition', key: 'exhibition_name', width: 28 },
      { header: 'Salesperson', key: 'salesperson_name', width: 20 },
      { header: 'Company Name', key: 'company_name', width: 28 },
      { header: 'Contact Person', key: 'contact_name', width: 22 },
      { header: 'Designation', key: 'designation', width: 20 },
      { header: 'Mobile / WhatsApp', key: 'mobile', width: 18 },
      { header: 'Email', key: 'email', width: 26 },
      { header: 'Website', key: 'website', width: 24 },
      { header: 'Address / Location', key: 'address', width: 32 },
      { header: 'Selected Products', key: 'products', width: 40 },
      { header: 'Scan Method', key: 'scan_method', width: 14 },
      { header: 'WhatsApp welcome', key: 'wa_status', width: 16 },
      { header: 'Email welcome', key: 'email_status', width: 16 },
      { header: 'Lead Status', key: 'status', width: 14 },
      { header: 'Notes', key: 'notes', width: 32 },
    ];

    const headerRow = sheet.getRow(1);
    headerRow.height = 26;
    headerRow.eachCell((cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFB91C1C' } };
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
      cell.alignment = { vertical: 'middle', horizontal: 'left' };
    });

    for (const r of rows) {
      const prodList = (r.products || [])
        .map((p) => `${p.product_name} (Qty: ${p.quantity}${p.requirement_notes ? `, ${p.requirement_notes}` : ''})`)
        .join('; ');

      sheet.addRow({
        enquiry_code: safeExcelCell(r.enquiry_code),
        created_at: safeExcelCell(r.created_at),
        exhibition_name: safeExcelCell(r.exhibition_name),
        salesperson_name: safeExcelCell(r.salesperson_name),
        company_name: safeExcelCell(r.company_name),
        contact_name: safeExcelCell(r.contact_name),
        designation: safeExcelCell(r.designation || ''),
        mobile: safeExcelCell(r.mobile),
        email: safeExcelCell(r.email || ''),
        website: safeExcelCell(r.website || ''),
        address: safeExcelCell(r.address || ''),
        products: safeExcelCell(prodList),
        scan_method: safeExcelCell((r.scan_method || 'manual').toUpperCase()),
        wa_status: safeExcelCell(welcomeLabel(r.wa_status)),
        email_status: safeExcelCell(welcomeLabel(r.email_status)),
        status: safeExcelCell((r.status || 'new').toUpperCase()),
        notes: safeExcelCell(r.notes || ''),
      });
    }

    sheet.autoFilter = 'A1:P1';

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="exhibition-enquiries-${new Date().toISOString().slice(0, 10)}.xlsx"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/export/csv', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { where, params } = await buildEnquiryFilter(req.query, req.user);
    const rows = await db.query(
      `SELECT en.*, u.name AS salesperson_name, ex.name AS exhibition_name
       FROM enquiries en
       JOIN users u ON u.id = en.salesperson_id
       JOIN exhibitions ex ON ex.id = en.exhibition_id
       ${where}
       ORDER BY en.created_at DESC, en.id DESC`,
      params
    );
    await hydrateEnquiries(rows, req);

    const headers = [
      'Enquiry ID', 'Date & Time', 'Exhibition', 'Salesperson', 'Company Name',
      'Contact Person', 'Designation', 'Mobile', 'WhatsApp Number', 'Email',
      'Website', 'Address', 'City', 'State', 'Country', 'Pincode',
      'Selected Products', 'Scan Method', 'WhatsApp Welcome', 'Email Welcome', 'Lead Status', 'Notes',
    ];
    const lines = [headers.map(csvCell).join(',')];

    for (const r of rows) {
      const prodList = (r.products || [])
        .map((p) => `${p.product_name} (Qty: ${p.quantity})`)
        .join('; ');
      lines.push([
        r.enquiry_code, r.created_at, r.exhibition_name, r.salesperson_name, r.company_name,
        r.contact_name, r.designation || '', r.mobile, r.whatsapp_number || r.mobile, r.email || '',
        r.website || '', r.address || '', r.city || '', r.state || '', r.country || '', r.pincode || '',
        prodList, (r.scan_method || 'manual').toUpperCase(),
        welcomeLabel(r.wa_status), welcomeLabel(r.email_status),
        (r.status || 'new').toUpperCase(), r.notes || '',
      ].map(csvCell).join(','));
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="exhibition-enquiries-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(lines.join('\r\n'));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/:id', requireAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid enquiry ID' });
    }
    const access = await authorizeEnquiryAccess(id, req.user);
    if (access.error) return res.status(access.status).json({ error: access.error });

    const row = access.row;
    await hydrateEnquiries([row], req);

    row.followups = await db.query(
      `SELECT f.*, u.name AS user_name
       FROM enquiry_followups f
       LEFT JOIN users u ON u.id = f.user_id
       WHERE f.enquiry_id = ?
       ORDER BY f.created_at DESC, f.id DESC`,
      [id]
    );
    row.notes_list = await db.query(
      `SELECT n.*, u.name AS user_name
       FROM enquiry_notes n
       LEFT JOIN users u ON u.id = n.user_id
       WHERE n.enquiry_id = ?
       ORDER BY n.created_at DESC, n.id DESC`,
      [id]
    );
    row.edit_history = await db.query(
      `SELECT a.id, a.action, a.details_json, a.created_at, u.name AS actor_name
       FROM activity_logs a
       LEFT JOIN users u ON u.id = a.actor_user_id
       WHERE a.entity_type = 'enquiry' AND a.entity_id = ?
       ORDER BY a.created_at DESC, a.id DESC`,
      [id]
    );

    const phoneTail = normalizePhoneDigits(row.mobile);
    const sameExh = await db.query(
      'SELECT id, enquiry_code, contact_name, company_name, mobile, email FROM enquiries WHERE exhibition_id = ? AND id != ? ORDER BY id',
      [row.exhibition_id, id]
    );
    row.duplicates = sameExh.filter((c) => {
      const sameP = phoneTail && phoneTail.length >= 7 && normalizePhoneDigits(c.mobile) === phoneTail;
      const sameE = row.email && c.email && c.email.toLowerCase() === row.email.toLowerCase();
      return sameP || sameE;
    });

    res.json({ enquiry: row });
  } catch (err) {
    res.status(500).json({ error: err.message });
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
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid enquiry ID' });
    }
    const access = await authorizeEnquiryAccess(id, req.user);
    if (access.error) return res.status(access.status).json({ error: access.error });
    const existing = access.row;

    const editable = [
      'company_name', 'contact_name', 'mobile', 'whatsapp_number', 'email',
      'designation', 'website', 'address', 'city', 'state', 'country', 'pincode', 'notes',
    ];
    const updates = {};
    const changedFields = {};

    for (const field of editable) {
      if (req.body[field] !== undefined) {
        const raw = req.body[field];
        if (raw !== null && typeof raw !== 'string') {
          return res.status(400).json({ error: `${field} must be text` });
        }
        const val = String(raw ?? '').trim();
        if (val.length > ENQUIRY_TEXT_LIMITS[field]) {
          return res.status(400).json({ error: `${field} is too long (max ${ENQUIRY_TEXT_LIMITS[field]} characters)` });
        }
        if (['company_name', 'contact_name', 'mobile'].includes(field) && !val) {
          return res.status(400).json({ error: `${field} cannot be empty` });
        }
        if (field === 'email' && val && !EMAIL_FORMAT_RE.test(val)) {
          return res.status(400).json({ error: 'Invalid email format' });
        }
        if ((field === 'mobile' || field === 'whatsapp_number') && val) {
          if (phoneHasLetters(val)) {
            return res.status(400).json({ error: `Invalid ${field} (letters are not allowed in a phone number)` });
          }
          const d = val.replace(/\D/g, '');
          if (d.length < 7 || d.length > 15) {
            return res.status(400).json({ error: `Invalid ${field} (7-15 digits required)` });
          }
        }
        updates[field] = val;
        if (val !== String(existing[field] || '')) {
          changedFields[field] = { from: existing[field] || '', to: val };
        }
      }
    }

    if (req.user.role === 'admin' && req.body.status !== undefined) {
      if (!['new', 'contacted', 'qualified', 'closed'].includes(req.body.status)) {
        return res.status(400).json({ error: 'Invalid status' });
      }
      updates.status = req.body.status;
      if (req.body.status !== existing.status) {
        changedFields.status = { from: existing.status, to: req.body.status };
      }
    }

    if (Object.keys(updates).length === 0) {
      return res.json({ enquiry: existing });
    }

    const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const setClauses = Object.keys(updates).map((k) => `${k} = ?`).concat('updated_at = ?');
    const values = [...Object.values(updates), nowStr, id];

    await db.run(`UPDATE enquiries SET ${setClauses.join(', ')} WHERE id = ?`, values);
    await logActivity({
      actorUserId: req.user.id,
      entityType: 'enquiry',
      entityId: id,
      action: 'enquiry.update',
      details: changedFields,
      ipAddress: req.ip || '',
    });

    if (Object.keys(changedFields).length) {
      await refreshConversations(id);
    }

    const refreshed = await authorizeEnquiryAccess(id, req.user);
    await hydrateEnquiries([refreshed.row], req);
    res.json({ enquiry: refreshed.row });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Replace the product lines on an enquiry: add, remove, change quantity or requirement notes.
router.put('/:id/products', requireAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid enquiry ID' });
    }
    const access = await authorizeEnquiryAccess(id, req.user);
    if (access.error) return res.status(access.status).json({ error: access.error });

    const items = Array.isArray(req.body?.products) ? req.body.products : null;
    if (!items) return res.status(400).json({ error: 'products must be a list' });
    if (items.length === 0) return res.status(400).json({ error: 'An enquiry needs at least one product' });
    if (items.length > 50) return res.status(400).json({ error: 'Too many products on one enquiry (max 50)' });

    const seen = new Set();
    const lines = [];
    for (const item of items) {
      const prodId = Number(item?.product_id ?? item?.id);
      const qty = Number(item?.quantity ?? 1);
      const notes = String(item?.requirement_notes ?? '').trim();
      if (!Number.isInteger(prodId) || prodId <= 0) {
        return res.status(400).json({ error: 'Invalid product ID' });
      }
      if (!Number.isInteger(qty) || qty < 1 || qty > 100000) {
        return res.status(400).json({ error: 'Quantity must be a whole number between 1 and 100000' });
      }
      if (notes.length > REQUIREMENT_NOTES_MAX) {
        return res.status(400).json({ error: `Requirement notes are too long (max ${REQUIREMENT_NOTES_MAX} characters)` });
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
      if (!prod) return res.status(400).json({ error: `Product ${prodId} does not exist` });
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
    res.status(400).json({ error: err.message });
  }
});

// Follow-ups
router.get('/:id/followups', requireAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const access = await authorizeEnquiryAccess(id, req.user);
    if (access.error) return res.status(access.status).json({ error: access.error });

    const followups = await db.query(
      `SELECT f.*, u.name AS user_name
       FROM enquiry_followups f
       LEFT JOIN users u ON u.id = f.user_id
       WHERE f.enquiry_id = ?
       ORDER BY f.created_at DESC, f.id DESC`,
      [id]
    );
    res.json({ followups });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/followups', requireAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const access = await authorizeEnquiryAccess(id, req.user);
    if (access.error) return res.status(access.status).json({ error: access.error });

    const { followup_type, scheduled_at, outcome, notes, status } = req.body || {};
    for (const [label, v] of [['outcome', outcome], ['notes', notes], ['scheduled_at', scheduled_at]]) {
      if (v !== undefined && v !== null && typeof v !== 'string') {
        return res.status(400).json({ error: `${label} must be text` });
      }
    }
    if (String(outcome || '').length > NOTE_MAX || String(notes || '').length > NOTE_MAX) {
      return res.status(400).json({ error: `Follow-up text is too long (max ${NOTE_MAX} characters)` });
    }
    if (scheduled_at && Number.isNaN(new Date(scheduled_at).getTime())) {
      return res.status(400).json({ error: 'scheduled_at must be a valid date and time' });
    }
    const validTypes = ['call', 'email', 'whatsapp', 'meeting', 'demo'];
    const validStatuses = ['pending', 'completed', 'cancelled'];
    const fType = validTypes.includes(followup_type) ? followup_type : 'call';
    const fStatus = validStatuses.includes(status) ? status : 'pending';
    const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');

    const ins = await db.run(
      `INSERT INTO enquiry_followups (enquiry_id, user_id, followup_type, scheduled_at, outcome, notes, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, req.user.id, fType, scheduled_at || null, (outcome || '').trim(), (notes || '').trim(), fStatus, nowStr]
    );

    await logActivity({
      actorUserId: req.user.id,
      entityType: 'enquiry',
      entityId: id,
      action: 'enquiry.followup_added',
      details: { followup_type: fType, status: fStatus },
      ipAddress: req.ip || '',
    });

    const created = await db.get(
      'SELECT f.*, u.name AS user_name FROM enquiry_followups f LEFT JOIN users u ON u.id = f.user_id WHERE f.id = ?',
      [ins.lastInsertRowid]
    );
    res.status(201).json({ followup: created });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.patch('/:id/followups/:fid', requireAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const fid = Number(req.params.fid);
    const access = await authorizeEnquiryAccess(id, req.user);
    if (access.error) return res.status(access.status).json({ error: access.error });

    const existing = await db.get('SELECT * FROM enquiry_followups WHERE id = ? AND enquiry_id = ?', [fid, id]);
    if (!existing) return res.status(404).json({ error: 'Follow-up not found' });

    const { status, outcome, notes } = req.body || {};
    for (const [label, v] of [['outcome', outcome], ['notes', notes]]) {
      if (v !== undefined && v !== null && typeof v !== 'string') {
        return res.status(400).json({ error: `${label} must be text` });
      }
      if (String(v || '').length > NOTE_MAX) {
        return res.status(400).json({ error: `${label} is too long (max ${NOTE_MAX} characters)` });
      }
    }
    const nextStatus = status && ['pending', 'completed', 'cancelled'].includes(status) ? status : existing.status;
    await db.run(
      'UPDATE enquiry_followups SET status = ?, outcome = ?, notes = ? WHERE id = ?',
      [nextStatus, String(outcome ?? existing.outcome ?? '').trim(), String(notes ?? existing.notes ?? '').trim(), fid]
    );
    const updated = await db.get(
      'SELECT f.*, u.name AS user_name FROM enquiry_followups f LEFT JOIN users u ON u.id = f.user_id WHERE f.id = ?',
      [fid]
    );
    res.json({ followup: updated });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Internal Notes
router.get('/:id/notes', requireAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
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
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/notes', requireAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const access = await authorizeEnquiryAccess(id, req.user);
    if (access.error) return res.status(access.status).json({ error: access.error });

    const { note } = req.body || {};
    if (typeof note !== 'string' || !note.trim()) {
      return res.status(400).json({ error: 'Note text is required' });
    }
    if (note.trim().length > NOTE_MAX) {
      return res.status(400).json({ error: `Note is too long (max ${NOTE_MAX} characters)` });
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
      ipAddress: req.ip || '',
    });

    const created = await db.get(
      'SELECT n.*, u.name AS user_name FROM enquiry_notes n LEFT JOIN users u ON u.id = n.user_id WHERE n.id = ?',
      [ins.lastInsertRowid]
    );
    res.status(201).json({ note: created });
  } catch (err) {
    res.status(400).json({ error: err.message });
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

    for (const [field, max] of Object.entries(ENQUIRY_TEXT_LIMITS)) {
      const v = req.body[field];
      if (v === undefined || v === null) continue;
      if (typeof v !== 'string') return res.status(400).json({ error: `${field} must be text` });
      if (v.length > max) return res.status(400).json({ error: `${field} is too long (max ${max} characters)` });
    }
    if (!contact_name || !contact_name.trim() || !company_name || !company_name.trim() || !mobile || !mobile.trim()) {
      return res.status(400).json({ error: 'Contact name, company name, and mobile number are required' });
    }
    if (phoneHasLetters(mobile) || phoneHasLetters(whatsapp_number)) {
      return res.status(400).json({ error: 'Phone numbers can only contain digits, spaces, +, -, ( and )' });
    }
    const mobileDigits = mobile.replace(/\D/g, '');
    if (mobileDigits.length < 7 || mobileDigits.length > 15) {
      return res.status(400).json({ error: 'Please provide a valid mobile number (7-15 digits)' });
    }
    const waPhone = (whatsapp_number && String(whatsapp_number).trim()) ? String(whatsapp_number).trim() : mobile.trim();
    const waDigits = waPhone.replace(/\D/g, '');
    if (waDigits.length < 7 || waDigits.length > 15) {
      return res.status(400).json({ error: 'Please provide a valid WhatsApp number (7-15 digits)' });
    }
    const cleanEmail = (email || '').trim();
    if (cleanEmail && !EMAIL_FORMAT_RE.test(cleanEmail)) {
      return res.status(400).json({ error: 'Please provide a valid email address' });
    }
    if (!Array.isArray(products) || products.length === 0) {
      return res.status(400).json({ error: 'Please select at least one product of interest' });
    }

    if (products.length > 50) {
      return res.status(400).json({ error: 'Too many products on one enquiry (max 50)' });
    }
    const validatedItems = [];
    const seenProducts = new Set();
    for (const item of products) {
      const prodId = Number(item?.product_id ?? item?.id);
      const qty = Number(item?.quantity ?? 1);
      if (!Number.isInteger(prodId) || prodId <= 0 || !Number.isInteger(qty) || qty < 1 || qty > 100000) {
        return res.status(400).json({ error: 'Invalid product ID or quantity (a whole number from 1 to 100000)' });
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
        return res.status(400).json({ error: `Product ID ${prodId} is not available in active catalog` });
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

    const targetExhibitionId = exhibition_id ? Number(exhibition_id) : req.user.assigned_exhibition_id;
    if (!targetExhibitionId || !Number.isInteger(targetExhibitionId)) {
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
      return res.status(400).json({ error: `Cannot register enquiry: exhibition status is '${exRow.status}'` });
    }

    if (!confirm_duplicate) {
      const phoneTail = normalizePhoneDigits(mobile);
      const existingCandidates = await db.query(
        'SELECT id, enquiry_code, company_name, contact_name, mobile, email, created_at FROM enquiries WHERE exhibition_id = ? ORDER BY id',
        [targetExhibitionId]
      );
      const duplicate = existingCandidates.find((c) => {
        const samePhone = phoneTail && phoneTail.length >= 7 && normalizePhoneDigits(c.mobile) === phoneTail;
        const sameEmail = cleanEmail && c.email && c.email.toLowerCase() === cleanEmail.toLowerCase();
        return samePhone || sameEmail;
      });
      if (duplicate) {
        return res.status(409).json({
          error: `A visitor with matching phone/email is already registered at this exhibition (${duplicate.enquiry_code})`,
          requiresConfirmation: true,
          duplicate,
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
          (raw_scan_text || '').trim(),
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
    res.status(400).json({ error: err.message });
  }
});

router.patch('/:id/status', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid enquiry ID' });
    }
    const { status } = req.body || {};
    if (!['new', 'contacted', 'qualified', 'closed'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const upd = await db.run('UPDATE enquiries SET status = ?, updated_at = ? WHERE id = ?', [status, nowStr, id]);
    if (!upd || !upd.changes) {
      return res.status(404).json({ error: 'Enquiry not found' });
    }
    await logActivity({
      actorUserId: req.user.id,
      entityType: 'enquiry',
      entityId: id,
      action: 'enquiry.status_change',
      details: { status },
      ipAddress: req.ip || '',
    });
    res.json({ id, status });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.authorizeEnquiryAccess = authorizeEnquiryAccess;
module.exports = router;
