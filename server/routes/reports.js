const express = require('express');
const ExcelJS = require('exceljs');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();

function buildDateExhibitionFilter(query) {
  const { exhibitionId, dateFrom, dateTo } = query || {};
  const conditions = [];
  const params = [];

  if (exhibitionId) {
    conditions.push('en.exhibition_id = ?');
    params.push(Number(exhibitionId));
  }
  if (dateFrom) {
    conditions.push('substr(en.created_at, 1, 10) >= ?');
    params.push(dateFrom);
  }
  if (dateTo) {
    conditions.push('substr(en.created_at, 1, 10) <= ?');
    params.push(dateTo);
  }

  return {
    hasFilters: conditions.length > 0,
    conditionSql: conditions.join(' AND '),
    whereSql: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
    params,
  };
}

async function computeAggregates(query) {
  const todayStr = new Date().toISOString().slice(0, 10);
  const f = buildDateExhibitionFilter(query);

  const totalEnqRow = await db.get(`SELECT COUNT(*) AS cnt FROM enquiries en ${f.whereSql}`, f.params);
  const todayEnqRow = await db.get(
    `SELECT COUNT(*) AS cnt FROM enquiries en ${f.whereSql ? f.whereSql + ' AND' : 'WHERE'} substr(en.created_at, 1, 10) = ?`,
    [...f.params, todayStr]
  );
  const activeSalesRow = await db.get("SELECT COUNT(*) AS cnt FROM users WHERE role = 'salesperson' AND is_active = 1");
  const activeExRow = await db.get("SELECT COUNT(*) AS cnt FROM exhibitions WHERE status = 'active' AND archived_at IS NULL");

  const waStatsRow = await db.get(
    `SELECT
       SUM(CASE WHEN wl.delivery_status IN ('sent', 'delivered', 'read') THEN 1 ELSE 0 END) AS sent_ok,
       SUM(CASE WHEN wl.delivery_status = 'failed' THEN 1 ELSE 0 END) AS failed_cnt,
       SUM(CASE WHEN wl.delivery_status = 'queued' THEN 1 ELSE 0 END) AS queued_cnt,
       SUM(CASE WHEN wl.delivery_status = 'delivered' THEN 1 ELSE 0 END) AS delivered_cnt,
       SUM(CASE WHEN wl.delivery_status = 'read' THEN 1 ELSE 0 END) AS read_cnt
     FROM whatsapp_logs wl
     JOIN enquiries en ON en.id = wl.enquiry_id
     ${f.whereSql}`,
    f.params
  );

  const scanRow = await db.get(
    `SELECT
       SUM(CASE WHEN en.scan_method = 'qr' THEN 1 ELSE 0 END) AS qr,
       SUM(CASE WHEN en.scan_method = 'ocr' THEN 1 ELSE 0 END) AS ocr,
       SUM(CASE WHEN en.scan_method = 'manual' THEN 1 ELSE 0 END) AS manual
     FROM enquiries en ${f.whereSql}`,
    f.params
  );

  const bySalesperson = await db.query(
    `SELECT u.id, u.name, u.email, u.username, u.is_active, u.last_login_at,
            COUNT(en.id) AS enquiry_count,
            COUNT(en.id) AS total_enquiries,
            SUM(CASE WHEN substr(en.created_at, 1, 10) = ? THEN 1 ELSE 0 END) AS today_enquiries,
            SUM(CASE WHEN en.scan_method = 'qr' THEN 1 ELSE 0 END) AS qr_count,
            SUM(CASE WHEN en.scan_method = 'ocr' THEN 1 ELSE 0 END) AS ocr_count,
            SUM(CASE WHEN en.scan_method = 'manual' THEN 1 ELSE 0 END) AS manual_count
     FROM users u
     LEFT JOIN enquiries en ON en.salesperson_id = u.id ${f.hasFilters ? 'AND ' + f.conditionSql : ''}
     WHERE u.role = 'salesperson'
     GROUP BY u.id, u.name, u.email, u.username, u.is_active, u.last_login_at
     ORDER BY enquiry_count DESC, u.name ASC`,
    [todayStr, ...f.params]
  );

  // Filter joined enquiries inside ON clause so 0-enquiry products remain visible accurately
  const byProduct = await db.query(
    `SELECT p.id, p.name, p.sku, COALESCE(c.name, 'Uncategorized') AS category_name,
            COUNT(DISTINCT en.id) AS enquiry_count,
            COALESCE(SUM(CASE WHEN en.id IS NOT NULL THEN ep.quantity ELSE 0 END), 0) AS total_quantity
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     LEFT JOIN enquiry_products ep ON ep.product_id = p.id
     LEFT JOIN enquiries en ON en.id = ep.enquiry_id ${f.hasFilters ? 'AND ' + f.conditionSql : ''}
     GROUP BY p.id, p.name, p.sku, c.name
     ORDER BY enquiry_count DESC, total_quantity DESC, p.name ASC`,
    f.params
  );

  const byExhibition = await db.query(
    `SELECT ex.id, ex.name, ex.code, ex.city, ex.status, ex.start_date, ex.end_date,
            COUNT(en.id) AS enquiry_count,
            COUNT(DISTINCT en.salesperson_id) AS active_reps
     FROM exhibitions ex
     LEFT JOIN enquiries en ON en.exhibition_id = ex.id ${f.hasFilters ? 'AND ' + f.conditionSql : ''}
     WHERE ex.archived_at IS NULL
     GROUP BY ex.id, ex.name, ex.code, ex.city, ex.status, ex.start_date, ex.end_date
     ORDER BY enquiry_count DESC, ex.start_date DESC`,
    f.params
  );

  const dailyStats = await db.query(
    `SELECT substr(en.created_at, 1, 10) AS day, COUNT(*) AS enquiry_count
     FROM enquiries en
     ${f.whereSql}
     GROUP BY substr(en.created_at, 1, 10)
     ORDER BY day ASC
     LIMIT 30`,
    f.params
  );

  const monthlyStats = await db.query(
    `SELECT substr(en.created_at, 1, 7) AS month, COUNT(*) AS enquiry_count
     FROM enquiries en
     ${f.whereSql}
     GROUP BY substr(en.created_at, 1, 7)
     ORDER BY month ASC
     LIMIT 12`,
    f.params
  );

  const followupSummary = await db.get(
    `SELECT
       COUNT(f.id) AS total_followups,
       SUM(CASE WHEN f.status = 'pending' THEN 1 ELSE 0 END) AS pending_followups,
       SUM(CASE WHEN f.status = 'completed' THEN 1 ELSE 0 END) AS completed_followups
     FROM enquiry_followups f
     JOIN enquiries en ON en.id = f.enquiry_id
     ${f.whereSql}`,
    f.params
  );

  return {
    kpis: {
      totalEnquiries: Number(totalEnqRow?.cnt || 0),
      todayEnquiries: Number(todayEnqRow?.cnt || 0),
      activeSalespeople: Number(activeSalesRow?.cnt || 0),
      activeExhibitions: Number(activeExRow?.cnt || 0),
      whatsappSent: Number(waStatsRow?.sent_ok || 0),
      whatsappFailed: Number(waStatsRow?.failed_cnt || 0),
      whatsappQueued: Number(waStatsRow?.queued_cnt || 0),
      whatsappDelivered: Number(waStatsRow?.delivered_cnt || 0),
      whatsappRead: Number(waStatsRow?.read_cnt || 0),
    },
    scanBreakdown: {
      qr: Number(scanRow?.qr || 0),
      ocr: Number(scanRow?.ocr || 0),
      manual: Number(scanRow?.manual || 0),
    },
    bySalesperson,
    byProduct,
    byExhibition,
    dailyStats,
    monthlyStats,
    followupSummary: {
      total: Number(followupSummary?.total_followups || 0),
      pending: Number(followupSummary?.pending_followups || 0),
      completed: Number(followupSummary?.completed_followups || 0),
    },
  };
}

router.get('/dashboard', requireAuth, requireAdmin, async (req, res) => {
  try {
    const agg = await computeAggregates(req.query);
    const f = buildDateExhibitionFilter(req.query);

    const recentEnquiries = await db.query(
      `SELECT en.id, en.enquiry_code, en.company_name, en.contact_name, en.mobile, en.scan_method, en.status, en.created_at,
              u.name AS salesperson_name, ex.name AS exhibition_name,
              (SELECT delivery_status FROM whatsapp_logs wl WHERE wl.enquiry_id = en.id ORDER BY wl.id DESC LIMIT 1) AS whatsapp_status
       FROM enquiries en
       JOIN users u ON u.id = en.salesperson_id
       JOIN exhibitions ex ON ex.id = en.exhibition_id
       ${f.whereSql}
       ORDER BY en.created_at DESC, en.id DESC
       LIMIT 8`,
      f.params
    );

    res.json({
      kpis: agg.kpis,
      scanBreakdown: agg.scanBreakdown,
      productStats: agg.byProduct.slice(0, 8),
      salespersonStats: agg.bySalesperson,
      exhibitionStats: agg.byExhibition,
      dailyStats: agg.dailyStats,
      monthlyStats: agg.monthlyStats,
      recentEnquiries,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/analytics', requireAuth, requireAdmin, async (req, res) => {
  try {
    const agg = await computeAggregates(req.query);
    res.json({
      kpis: agg.kpis,
      scanBreakdown: agg.scanBreakdown,
      bySalesperson: agg.bySalesperson,
      byProduct: agg.byProduct,
      byExhibition: agg.byExhibition,
      dailyStats: agg.dailyStats,
      monthlyStats: agg.monthlyStats,
      followupSummary: agg.followupSummary,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/export/excel', requireAuth, requireAdmin, async (req, res) => {
  try {
    const agg = await computeAggregates(req.query);
    const workbook = new ExcelJS.Workbook();

    const styleHeader = (sheet) => {
      const row = sheet.getRow(1);
      row.height = 24;
      row.eachCell((cell) => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFB91C1C' } };
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      });
    };

    const spSheet = workbook.addWorksheet('Salesperson Report');
    spSheet.columns = [
      { header: 'Salesperson', key: 'name', width: 24 },
      { header: 'Email', key: 'email', width: 28 },
      { header: 'Total Enquiries', key: 'enquiry_count', width: 18 },
      { header: 'QR', key: 'qr_count', width: 10 },
      { header: 'OCR', key: 'ocr_count', width: 10 },
      { header: 'Manual', key: 'manual_count', width: 10 },
    ];
    styleHeader(spSheet);
    agg.bySalesperson.forEach((r) => spSheet.addRow(r));

    const prodSheet = workbook.addWorksheet('Product Interest Report');
    prodSheet.columns = [
      { header: 'Product Name', key: 'name', width: 32 },
      { header: 'SKU', key: 'sku', width: 18 },
      { header: 'Category', key: 'category_name', width: 22 },
      { header: 'Enquiries', key: 'enquiry_count', width: 14 },
      { header: 'Total Requested Qty', key: 'total_quantity', width: 20 },
    ];
    styleHeader(prodSheet);
    agg.byProduct.forEach((r) => prodSheet.addRow(r));

    const exSheet = workbook.addWorksheet('Exhibition Report');
    exSheet.columns = [
      { header: 'Exhibition', key: 'name', width: 32 },
      { header: 'Code', key: 'code', width: 16 },
      { header: 'City', key: 'city', width: 16 },
      { header: 'Active Reps', key: 'active_reps', width: 14 },
      { header: 'Total Enquiries', key: 'enquiry_count', width: 18 },
    ];
    styleHeader(exSheet);
    agg.byExhibition.forEach((r) => exSheet.addRow(r));

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="exhibition-analytics-${new Date().toISOString().slice(0, 10)}.xlsx"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
