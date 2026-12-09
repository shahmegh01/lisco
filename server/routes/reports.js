const express = require('express');
const ExcelJS = require('exceljs');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();

router.get('/dashboard', requireAuth, requireAdmin, async (req, res) => {
  try {
    const todayStr = new Date().toISOString().slice(0, 10);

    const totalEnqRow = await db.get('SELECT COUNT(*) AS cnt FROM enquiries');
    const todayEnqRow = await db.get('SELECT COUNT(*) AS cnt FROM enquiries WHERE substr(created_at, 1, 10) = ?', [todayStr]);
    const activeSalesRow = await db.get("SELECT COUNT(*) AS cnt FROM users WHERE role = 'salesperson' AND is_active = 1");
    const activeExRow = await db.get("SELECT COUNT(*) AS cnt FROM exhibitions WHERE status = 'active'");
    const waDeliveredRow = await db.get("SELECT COUNT(*) AS cnt FROM whatsapp_logs WHERE delivery_status IN ('sent', 'delivered', 'read')");

    const productStats = await db.query(
      `SELECT p.id, p.name, p.sku, c.name AS category_name,
              COUNT(DISTINCT ep.enquiry_id) AS enquiry_count,
              COALESCE(SUM(ep.quantity), 0) AS total_quantity
       FROM products p
       LEFT JOIN categories c ON c.id = p.category_id
       LEFT JOIN enquiry_products ep ON ep.product_id = p.id
       GROUP BY p.id, p.name, p.sku, c.name
       ORDER BY enquiry_count DESC, total_quantity DESC
       LIMIT 8`
    );

    const salespersonStats = await db.query(
      `SELECT u.id, u.name, u.username, u.is_active,
              COUNT(en.id) AS total_enquiries,
              SUM(CASE WHEN substr(en.created_at, 1, 10) = ? THEN 1 ELSE 0 END) AS today_enquiries
       FROM users u
       LEFT JOIN enquiries en ON en.salesperson_id = u.id
       WHERE u.role = 'salesperson'
       GROUP BY u.id, u.name, u.username, u.is_active
       ORDER BY total_enquiries DESC, u.name ASC`,
      [todayStr]
    );

    const recentEnquiries = await db.query(
      `SELECT en.id, en.enquiry_code, en.company_name, en.contact_name, en.mobile, en.scan_method, en.created_at,
              u.name AS salesperson_name, ex.name AS exhibition_name,
              (SELECT delivery_status FROM whatsapp_logs wl WHERE wl.enquiry_id = en.id ORDER BY wl.id DESC LIMIT 1) AS whatsapp_status
       FROM enquiries en
       JOIN users u ON u.id = en.salesperson_id
       JOIN exhibitions ex ON ex.id = en.exhibition_id
       ORDER BY en.created_at DESC, en.id DESC
       LIMIT 8`
    );

    res.json({
      kpis: {
        totalEnquiries: Number(totalEnqRow?.cnt || 0),
        todayEnquiries: Number(todayEnqRow?.cnt || 0),
        activeSalespeople: Number(activeSalesRow?.cnt || 0),
        activeExhibitions: Number(activeExRow?.cnt || 0),
        whatsappSent: Number(waDeliveredRow?.cnt || 0),
      },
      productStats,
      salespersonStats,
      recentEnquiries,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/analytics', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { exhibitionId, dateFrom, dateTo } = req.query;
    let enqWhere = ' WHERE 1=1';
    const params = [];

    if (exhibitionId) {
      enqWhere += ' AND en.exhibition_id = ?';
      params.push(Number(exhibitionId));
    }
    if (dateFrom) {
      enqWhere += ' AND substr(en.created_at, 1, 10) >= ?';
      params.push(dateFrom);
    }
    if (dateTo) {
      enqWhere += ' AND substr(en.created_at, 1, 10) <= ?';
      params.push(dateTo);
    }

    const bySalesperson = await db.query(
      `SELECT u.id, u.name, u.email, u.is_active,
              COUNT(en.id) AS enquiry_count,
              SUM(CASE WHEN en.scan_method = 'qr' THEN 1 ELSE 0 END) AS qr_count,
              SUM(CASE WHEN en.scan_method = 'ocr' THEN 1 ELSE 0 END) AS ocr_count,
              SUM(CASE WHEN en.scan_method = 'manual' THEN 1 ELSE 0 END) AS manual_count
       FROM users u
       LEFT JOIN enquiries en ON en.salesperson_id = u.id ${exhibitionId || dateFrom || dateTo ? 'AND ' + enqWhere.replace(' WHERE 1=1 AND ', '') : ''}
       WHERE u.role = 'salesperson'
       GROUP BY u.id, u.name, u.email, u.is_active
       ORDER BY enquiry_count DESC`,
      exhibitionId || dateFrom || dateTo ? params : []
    );

    const byProduct = await db.query(
      `SELECT p.id, p.name, p.sku, COALESCE(c.name, 'Uncategorized') AS category_name,
              COUNT(DISTINCT en.id) AS enquiry_count,
              COALESCE(SUM(ep.quantity), 0) AS total_quantity
       FROM products p
       LEFT JOIN categories c ON c.id = p.category_id
       LEFT JOIN enquiry_products ep ON ep.product_id = p.id
       LEFT JOIN enquiries en ON en.id = ep.enquiry_id
       ${enqWhere}
       GROUP BY p.id, p.name, p.sku, c.name
       HAVING COUNT(DISTINCT en.id) > 0 OR 1=1
       ORDER BY enquiry_count DESC, total_quantity DESC`,
      params
    );

    const byExhibition = await db.query(
      `SELECT ex.id, ex.name, ex.code, ex.city, ex.status, ex.start_date, ex.end_date,
              COUNT(en.id) AS enquiry_count,
              COUNT(DISTINCT en.salesperson_id) AS active_reps
       FROM exhibitions ex
       LEFT JOIN enquiries en ON en.exhibition_id = ex.id
       GROUP BY ex.id, ex.name, ex.code, ex.city, ex.status, ex.start_date, ex.end_date
       ORDER BY enquiry_count DESC, ex.start_date DESC`
    );

    const dailyStats = await db.query(
      `SELECT substr(en.created_at, 1, 10) AS day, COUNT(*) AS enquiry_count
       FROM enquiries en
       ${enqWhere}
       GROUP BY substr(en.created_at, 1, 10)
       ORDER BY day ASC
       LIMIT 30`,
      params
    );

    const monthlyStats = await db.query(
      `SELECT substr(en.created_at, 1, 7) AS month, COUNT(*) AS enquiry_count
       FROM enquiries en
       ${enqWhere}
       GROUP BY substr(en.created_at, 1, 7)
       ORDER BY month ASC
       LIMIT 12`,
      params
    );

    res.json({
      bySalesperson,
      byProduct,
      byExhibition,
      dailyStats,
      monthlyStats,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/export/excel', requireAuth, requireAdmin, async (req, res) => {
  try {
    const workbook = new ExcelJS.Workbook();

    const styleHeader = (sheet) => {
      const row = sheet.getRow(1);
      row.height = 24;
      row.eachCell((cell) => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDC2626' } };
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      });
    };

    const spSheet = workbook.addWorksheet('Salesperson Report');
    spSheet.columns = [
      { header: 'Salesperson', key: 'name', width: 24 },
      { header: 'Email', key: 'email', width: 28 },
      { header: 'Total Enquiries', key: 'enquiry_count', width: 18 },
    ];
    styleHeader(spSheet);
    const spRows = await db.query(
      `SELECT u.name, u.email, COUNT(en.id) AS enquiry_count
       FROM users u LEFT JOIN enquiries en ON en.salesperson_id = u.id
       WHERE u.role = 'salesperson' GROUP BY u.id, u.name, u.email ORDER BY enquiry_count DESC`
    );
    spRows.forEach((r) => spSheet.addRow(r));

    const prodSheet = workbook.addWorksheet('Product Interest Report');
    prodSheet.columns = [
      { header: 'Product Name', key: 'name', width: 32 },
      { header: 'SKU', key: 'sku', width: 18 },
      { header: 'Enquiries', key: 'enquiry_count', width: 14 },
      { header: 'Total Requested Qty', key: 'total_quantity', width: 20 },
    ];
    styleHeader(prodSheet);
    const prodRows = await db.query(
      `SELECT p.name, p.sku, COUNT(DISTINCT ep.enquiry_id) AS enquiry_count, COALESCE(SUM(ep.quantity), 0) AS total_quantity
       FROM products p LEFT JOIN enquiry_products ep ON ep.product_id = p.id
       GROUP BY p.id, p.name, p.sku ORDER BY enquiry_count DESC`
    );
    prodRows.forEach((r) => prodSheet.addRow(r));

    const exSheet = workbook.addWorksheet('Exhibition Report');
    exSheet.columns = [
      { header: 'Exhibition', key: 'name', width: 32 },
      { header: 'Code', key: 'code', width: 16 },
      { header: 'City', key: 'city', width: 16 },
      { header: 'Total Enquiries', key: 'enquiry_count', width: 18 },
    ];
    styleHeader(exSheet);
    const exRows = await db.query(
      `SELECT ex.name, ex.code, ex.city, COUNT(en.id) AS enquiry_count
       FROM exhibitions ex LEFT JOIN enquiries en ON en.exhibition_id = ex.id
       GROUP BY ex.id, ex.name, ex.code, ex.city ORDER BY enquiry_count DESC`
    );
    exRows.forEach((r) => exSheet.addRow(r));

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="exhibition-analytics-${new Date().toISOString().slice(0, 10)}.xlsx"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
