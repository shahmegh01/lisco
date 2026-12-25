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

  // Welcome messages (WhatsApp or email) and the state of conversations.
  const welcomeRow = await db.get(
    `SELECT
       SUM(CASE WHEN en.wa_status IN ('sent', 'delivered', 'read') OR en.email_status IN ('sent', 'delivered', 'read') THEN 1 ELSE 0 END) AS welcomed_cnt,
       SUM(CASE WHEN en.wa_status = 'failed' OR en.email_status = 'failed' THEN 1 ELSE 0 END) AS failed_cnt
     FROM enquiries en
     ${f.whereSql}`,
    f.params
  );
  const convRow = await db.get(
    `SELECT
       SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open_cnt,
       SUM(CASE WHEN status = 'open' AND last_message_direction = 'in' THEN 1 ELSE 0 END) AS waiting_cnt
     FROM conversations`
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
     ORDER BY enquiry_count DESC, u.name ASC, u.id`,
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
     ORDER BY enquiry_count DESC, total_quantity DESC, p.name ASC, p.id`,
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
     ORDER BY enquiry_count DESC, ex.start_date DESC, ex.id DESC`,
    f.params
  );

  // The most recent days and months (oldest first), so a long range still shows its latest activity.
  const dailyStats = (await db.query(
    `SELECT substr(en.created_at, 1, 10) AS day, COUNT(*) AS enquiry_count
     FROM enquiries en
     ${f.whereSql}
     GROUP BY substr(en.created_at, 1, 10)
     ORDER BY day DESC
     LIMIT 120`,
    f.params
  )).reverse();

  const monthlyStats = (await db.query(
    `SELECT substr(en.created_at, 1, 7) AS month, COUNT(*) AS enquiry_count
     FROM enquiries en
     ${f.whereSql}
     GROUP BY substr(en.created_at, 1, 7)
     ORDER BY month DESC
     LIMIT 24`,
    f.params
  )).reverse();

  const statusRows = await db.query(
    `SELECT en.status AS status, COUNT(*) AS cnt FROM enquiries en ${f.whereSql} GROUP BY en.status`,
    f.params
  );
  const statusBreakdown = { new: 0, contacted: 0, qualified: 0, closed: 0 };
  for (const r of statusRows) statusBreakdown[r.status] = (statusBreakdown[r.status] || 0) + Number(r.cnt || 0);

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
      welcomed: Number(welcomeRow?.welcomed_cnt || 0),
      welcomeFailed: Number(welcomeRow?.failed_cnt || 0),
      openConversations: Number(convRow?.open_cnt || 0),
      awaitingReply: Number(convRow?.waiting_cnt || 0),
    },
    scanBreakdown: {
      qr: Number(scanRow?.qr || 0),
      ocr: Number(scanRow?.ocr || 0),
      manual: Number(scanRow?.manual || 0),
    },
    statusBreakdown,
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
              en.wa_status, en.email_status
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

// Sales figures in rupees: what was quoted, won, invoiced, received and is still due. Quotation
// figures use the newest revision only; received counts payments by their date.
router.get('/sales', requireAuth, requireAdmin, async (req, res) => {
  try {
    const sales = require('../utils/sales');
    await sales.expireQuotations();
    const where = [];
    const params = [];
    const from = typeof req.query.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.from) ? req.query.from : '';
    const to = typeof req.query.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.to) ? req.query.to : '';
    if (req.query.exhibitionId) { where.push('en.exhibition_id = ?'); params.push(Number(req.query.exhibitionId)); }
    if (req.query.salespersonId) { where.push('en.salesperson_id = ?'); params.push(Number(req.query.salespersonId)); }
    const base = where.length ? ` AND ${where.join(' AND ')}` : '';
    const docsRows = await db.query(
      `SELECT d.id, d.doc_type, d.stage, d.stage_reason, d.grand_total, d.grand_total_inr, d.amount_paid, d.exchange_rate, d.created_at, d.source_document_id,
              en.exhibition_id, ex.name AS exhibition_name, en.salesperson_id, u.name AS salesperson_name
       FROM sales_documents d JOIN enquiries en ON en.id = d.enquiry_id
       JOIN exhibitions ex ON ex.id = en.exhibition_id JOIN users u ON u.id = en.salesperson_id
       WHERE 1=1${base}`,
      params
    );
    const payRows = await db.query(
      `SELECT p.amount_inr, p.paid_on, en.exhibition_id, en.salesperson_id
       FROM payments p JOIN sales_documents d ON d.id = p.document_id JOIN enquiries en ON en.id = d.enquiry_id
       WHERE 1=1${base}${from ? ' AND p.paid_on >= ?' : ''}${to ? ' AND p.paid_on <= ?' : ''}`,
      [...params, ...(from ? [from] : []), ...(to ? [to] : [])]
    );
    const inRange = (d) => (!from || d.created_at >= `${from} 00:00:00`) && (!to || d.created_at <= `${to} 23:59:59`);
    const blank = () => ({ quotations: 0, quoted: 0, accepted: 0, acceptedValue: 0, rejected: 0, open: 0, expired: 0, proforma: 0, invoiced: 0, received: 0, outstanding: 0 });
    const totals = blank();
    const byEx = new Map();
    const bySp = new Map();
    const reasons = new Map();
    const bucket = (map, id, name) => {
      if (!map.has(id)) map.set(id, { id, name, ...blank() });
      return map.get(id);
    };
    const add = (d, fn) => {
      fn(totals);
      fn(bucket(byEx, d.exhibition_id, d.exhibition_name));
      fn(bucket(bySp, d.salesperson_id, d.salesperson_name));
    };
    const credited = new Map();
    for (const d of docsRows) {
      if (d.doc_type === 'credit_note' && d.stage === 'issued') credited.set(d.source_document_id, (credited.get(d.source_document_id) || 0) + Number(d.grand_total));
    }
    for (const d of docsRows) {
      const inr = Number(d.grand_total_inr || d.grand_total);
      if (inRange(d)) {
        if (d.doc_type === 'quotation' && d.stage !== 'revised') {
          add(d, (o) => {
            o.quotations += 1; o.quoted += inr;
            if (d.stage === 'accepted') { o.accepted += 1; o.acceptedValue += inr; }
            if (d.stage === 'rejected') o.rejected += 1;
            if (d.stage === 'open') o.open += 1;
            if (d.stage === 'expired') o.expired += 1;
          });
          if (d.stage === 'rejected') {
            const r = String(d.stage_reason || 'No reason given').split('\n')[0].slice(0, 60);
            reasons.set(r, (reasons.get(r) || 0) + 1);
          }
        }
        if (d.doc_type === 'proforma' && ['open', 'invoiced'].includes(d.stage)) add(d, (o) => { o.proforma += inr; });
        if (d.doc_type === 'invoice' && d.stage === 'issued') add(d, (o) => { o.invoiced += inr; });
        if (d.doc_type === 'credit_note' && d.stage === 'issued') add(d, (o) => { o.invoiced -= inr; });
      }
      // Still due today, whenever it was made.
      if ((d.doc_type === 'proforma' && d.stage === 'open') || (d.doc_type === 'invoice' && d.stage === 'issued')) {
        const due = Math.max(0, Number(d.grand_total) - Number(d.amount_paid || 0) - (credited.get(d.id) || 0)) * Number(d.exchange_rate || 1);
        if (due > 0) add(d, (o) => { o.outstanding += due; });
      }
    }
    for (const p of payRows) {
      const fake = { exhibition_id: p.exhibition_id, salesperson_id: p.salesperson_id };
      const amount = Number(p.amount_inr);
      totals.received += amount;
      if (byEx.has(fake.exhibition_id)) byEx.get(fake.exhibition_id).received += amount;
      if (bySp.has(fake.salesperson_id)) bySp.get(fake.salesperson_id).received += amount;
    }
    const finish = (o) => {
      for (const k of ['quoted', 'acceptedValue', 'proforma', 'invoiced', 'received', 'outstanding']) o[k] = Math.round(o[k] * 100) / 100;
      const decided = o.accepted + o.rejected + o.expired;
      o.winRate = decided ? Math.round((o.accepted / decided) * 1000) / 10 : null;
      return o;
    };
    res.json({
      totals: finish(totals),
      byExhibition: [...byEx.values()].map(finish).sort((a, b) => b.quoted - a.quoted),
      bySalesperson: [...bySp.values()].map(finish).sort((a, b) => b.quoted - a.quoted),
      rejectionReasons: [...reasons.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
    });
  } catch (err) {
    console.error('[reports] sales', err);
    res.status(500).json({ error: 'Could not load the sales figures' });
  }
});

router.get('/analytics', requireAuth, requireAdmin, async (req, res) => {
  try {
    const agg = await computeAggregates(req.query);
    res.json({
      kpis: agg.kpis,
      scanBreakdown: agg.scanBreakdown,
      statusBreakdown: agg.statusBreakdown,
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
