const express = require('express');
const ExcelJS = require('exceljs');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { dispatchEnquiryWhatsApp } = require('../utils/whatsapp');

const router = express.Router();

async function buildEnquiryFilter(queryParams, user) {
  const { salespersonId, productId, exhibitionId, dateFrom, dateTo, search, status } = queryParams;
  let where = ' WHERE 1=1';
  const params = [];

  if (user.role !== 'admin') {
    where += ' AND en.salesperson_id = ?';
    params.push(user.id);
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

  if (search && search.trim()) {
    const q = `%${search.trim().toLowerCase()}%`;
    where += ` AND (
      LOWER(en.enquiry_code) LIKE ? OR
      LOWER(en.company_name) LIKE ? OR
      LOWER(en.contact_name) LIKE ? OR
      LOWER(en.mobile) LIKE ? OR
      LOWER(en.email) LIKE ?
    )`;
    params.push(q, q, q, q, q);
  }

  return { where, params };
}

async function hydrateEnquiries(rows) {
  for (const row of rows) {
    row.products = await db.query(
      `SELECT ep.product_id, ep.quantity, ep.requirement_notes, p.name AS product_name, p.sku, p.image_url, c.name AS category_name
       FROM enquiry_products ep
       JOIN products p ON p.id = ep.product_id
       LEFT JOIN categories c ON c.id = p.category_id
       WHERE ep.enquiry_id = ?`,
      [row.id]
    );
    row.whatsapp = await db.get(
      `SELECT id, delivery_status, mode, sent_at, delivered_at, message_body, provider_message_id
       FROM whatsapp_logs WHERE enquiry_id = ? ORDER BY id DESC LIMIT 1`,
      [row.id]
    );
  }
  return rows;
}

router.get('/', requireAuth, async (req, res) => {
  try {
    const { where, params } = await buildEnquiryFilter(req.query, req.user);
    const rows = await db.query(
      `SELECT en.*, u.name AS salesperson_name, u.username AS salesperson_username,
              ex.name AS exhibition_name, ex.code AS exhibition_code, ex.venue AS exhibition_venue
       FROM enquiries en
       JOIN users u ON u.id = en.salesperson_id
       JOIN exhibitions ex ON ex.id = en.exhibition_id
       ${where}
       ORDER BY en.created_at DESC, en.id DESC`,
      params
    );
    await hydrateEnquiries(rows);
    res.json({ enquiries: rows });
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
    await hydrateEnquiries(rows);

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
      { header: 'WhatsApp Status', key: 'wa_status', width: 16 },
      { header: 'Lead Status', key: 'status', width: 14 },
      { header: 'Notes', key: 'notes', width: 32 },
    ];

    // Style header row in Brand Red & White
    const headerRow = sheet.getRow(1);
    headerRow.height = 26;
    headerRow.eachCell((cell) => {
      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFDC2626' },
      };
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };
      cell.alignment = { vertical: 'middle', horizontal: 'left' };
    });

function safeExcelCell(val) {
  const s = String(val ?? '');
  // Guard against spreadsheet formula injection (=, @, or leading tab/CR)
  if (/^[=@\t\r]/.test(s)) {
    return `'${s}`;
  }
  return s;
}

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
        wa_status: safeExcelCell(r.whatsapp ? r.whatsapp.delivery_status.toUpperCase() : 'NOT SENT'),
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

router.get('/:id', requireAuth, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid enquiry ID' });
    }
    const row = await db.get(
      `SELECT en.*, u.name AS salesperson_name, u.email AS salesperson_email, u.phone AS salesperson_phone,
              ex.name AS exhibition_name, ex.code AS exhibition_code, ex.venue AS exhibition_venue
       FROM enquiries en
       JOIN users u ON u.id = en.salesperson_id
       JOIN exhibitions ex ON ex.id = en.exhibition_id
       WHERE en.id = ?`,
      [id]
    );
    if (!row) return res.status(404).json({ error: 'Enquiry not found' });
    if (req.user.role !== 'admin' && row.salesperson_id !== req.user.id) {
      return res.status(403).json({ error: 'Access denied' });
    }

    await hydrateEnquiries([row]);
    res.json({ enquiry: row });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/', requireAuth, async (req, res) => {
  try {
    const {
      exhibition_id,
      company_name,
      contact_name,
      mobile,
      email,
      designation,
      website,
      address,
      notes,
      scan_method,
      raw_scan_text,
      whatsapp_consent,
      products,
    } = req.body || {};

    if (!contact_name || !contact_name.trim() || !company_name || !company_name.trim() || !mobile || !mobile.trim()) {
      return res.status(400).json({ error: 'Contact name, company name, and mobile number are required' });
    }
    const mobileDigits = mobile.replace(/\D/g, '');
    if (mobileDigits.length < 7 || mobileDigits.length > 15) {
      return res.status(400).json({ error: 'Please provide a valid mobile number (7-15 digits)' });
    }
    if (!Array.isArray(products) || products.length === 0) {
      return res.status(400).json({ error: 'Please select at least one product of interest' });
    }

    const validatedItems = [];
    for (const item of products) {
      const prodId = Number(item?.product_id ?? item?.id);
      const qty = Number(item?.quantity ?? 1);
      if (!Number.isInteger(prodId) || prodId <= 0 || !Number.isFinite(qty) || qty < 1 || qty > 100000) {
        return res.status(400).json({ error: 'Invalid product ID or quantity (must be >= 1)' });
      }
      const prodRow = await db.get('SELECT id, name, is_active FROM products WHERE id = ?', [prodId]);
      if (!prodRow || !prodRow.is_active) {
        return res.status(400).json({ error: `Product ID ${prodId} is not available in active catalog` });
      }
      validatedItems.push({
        productId: prodId,
        name: prodRow.name,
        quantity: Math.floor(qty),
        requirementNotes: String(item?.requirement_notes || item?.notes || '').trim(),
      });
    }

    let targetExhibitionId = exhibition_id ? Number(exhibition_id) : req.user.assigned_exhibition_id;
    if (!targetExhibitionId) {
      const activeEx = await db.get("SELECT id FROM exhibitions WHERE status = 'active' ORDER BY id ASC LIMIT 1");
      targetExhibitionId = activeEx ? activeEx.id : null;
    }
    if (!targetExhibitionId) {
      return res.status(400).json({ error: 'No active exhibition found for this enquiry' });
    }

    const exRow = await db.get('SELECT * FROM exhibitions WHERE id = ?', [targetExhibitionId]);
    if (!exRow) return res.status(400).json({ error: 'Selected exhibition not found' });

    const year = new Date().getFullYear();
    const countRow = await db.get('SELECT MAX(id) AS maxId FROM enquiries');
    const nextSeq = (countRow && countRow.maxId ? Number(countRow.maxId) : 0) + 1001;
    const enquiryCode = `ENQ-${year}-${nextSeq}`;
    const consent = whatsapp_consent === false || whatsapp_consent === 0 ? 0 : 1;
    const createdAt = new Date().toISOString().slice(0, 19).replace('T', ' ');

    const insertRes = await db.run(
      `INSERT INTO enquiries (
        enquiry_code, exhibition_id, salesperson_id, company_name, contact_name,
        mobile, email, designation, website, address, notes, scan_method,
        raw_scan_text, whatsapp_consent, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?)`,
      [
        enquiryCode,
        targetExhibitionId,
        req.user.id,
        company_name.trim(),
        contact_name.trim(),
        mobile.trim(),
        (email || '').trim(),
        (designation || '').trim(),
        (website || '').trim(),
        (address || '').trim(),
        (notes || '').trim(),
        ['qr', 'ocr', 'manual'].includes(scan_method) ? scan_method : 'manual',
        (raw_scan_text || '').trim(),
        consent,
        createdAt,
      ]
    );

    const enquiryId = insertRes.lastInsertRowid;
    const productNames = [];

    for (const item of validatedItems) {
      await db.run(
        'INSERT INTO enquiry_products (enquiry_id, product_id, quantity, requirement_notes) VALUES (?, ?, ?, ?)',
        [enquiryId, item.productId, item.quantity, item.requirementNotes]
      );
      productNames.push(item.name);
    }

    const waResult = await dispatchEnquiryWhatsApp({
      enquiryId,
      enquiryCode,
      customerName: contact_name.trim(),
      recipientPhone: mobile.trim(),
      exhibitionName: exRow.name,
      salespersonName: req.user.name,
      productsText: productNames.join(', ') || 'our products',
      consent: consent === 1,
    });

    const created = await db.get(
      `SELECT en.*, u.name AS salesperson_name, ex.name AS exhibition_name
       FROM enquiries en
       JOIN users u ON u.id = en.salesperson_id
       JOIN exhibitions ex ON ex.id = en.exhibition_id
       WHERE en.id = ?`,
      [enquiryId]
    );
    await hydrateEnquiries([created]);

    res.status(201).json({
      enquiry: created,
      whatsapp: waResult,
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.patch('/:id/status', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { status } = req.body || {};
    if (!['new', 'contacted', 'qualified', 'closed'].includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }
    await db.run('UPDATE enquiries SET status = ? WHERE id = ?', [status, id]);
    res.json({ id, status });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
