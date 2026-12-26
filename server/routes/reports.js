const express = require('express');
const ExcelJS = require('exceljs');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { InputError, isRealDate } = require('../utils/validate');

const router = express.Router();

// ---------------------------------------------------------------------------
// India days
//
// The business runs on India time (IST, UTC+5:30 all year, no daylight saving), while every time
// is stored in UTC as 'YYYY-MM-DD HH:MM:SS'. So a day in these reports is an India calendar day:
// 18 March runs from 17 March 18:30:00 to 18 March 18:29:59 UTC, and a visitor captured at 01:00
// India time on the 18th (19:30 UTC on the 17th) counts on the 18th. Day bounds are turned into
// UTC before they are compared with stored times; nothing depends on the server's own time zone.
// ---------------------------------------------------------------------------
const IST_OFFSET_MS = 330 * 60000;
const DAY_MS = 86400000;

// Today's date in India, 'YYYY-MM-DD'.
function indiaToday(ms = Date.now()) {
  return new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
}
function addDays(day, n) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}
// The stored (UTC) time at which India day `day` begins.
function dayStartUtc(day) {
  return new Date(Date.parse(`${day}T00:00:00Z`) - IST_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ');
}
// 1 when a stored UTC time is already the next day in India (from 18:30 UTC), else 0. Plain text
// functions, so the same SQL runs on SQLite and PostgreSQL.
const nextIndiaDaySql = (col) => `CASE WHEN substr(${col}, 12, 5) >= '18:30' THEN 1 ELSE 0 END`;

// The period choices of the Reports page as India dates [from, to] ('' = no limit).
function periodRange(period, today) {
  const [y, m] = today.split('-').map(Number); // m: 1-12
  const ymd = (yy, month0, dd) => new Date(Date.UTC(yy, month0, dd)).toISOString().slice(0, 10);
  switch (period) {
    case 'all': return ['', ''];
    case 'today': return [today, today];
    case '7d': return [addDays(today, -6), today];
    case '30d': return [addDays(today, -29), today];
    case 'month': return [ymd(y, m - 1, 1), today];
    case 'lastmonth': return [ymd(y, m - 2, 1), ymd(y, m - 1, 0)];
    case 'fy': return [ymd(m >= 4 ? y : y - 1, 3, 1), today]; // Indian financial year: 1 April to 31 March
    default: return null;
  }
}

// The filters every report takes: exhibitionId, and the India days dateFrom / dateTo (both
// included; the Sales report's from / to mean the same), or a period instead of the dates. A value
// that cannot be right is refused with a plain message instead of quietly giving wrong figures.
function readFilters(query) {
  const q = query || {};
  const given = (...keys) => keys.map((k) => q[k]).find((v) => v !== undefined && v !== '');
  const today = indiaToday();
  let from = '';
  let to = '';
  const period = given('period');
  if (period !== undefined) {
    const range = typeof period === 'string' ? periodRange(period, today) : null;
    if (!range) throw new InputError('Choose a period from the list');
    [from, to] = range;
  }
  const day = (v, label) => {
    const s = typeof v === 'string' ? v.trim() : '';
    if (!isRealDate(s)) throw new InputError(`The ${label} date is not a real date`);
    if (s < '1900-01-01' || s > '2999-12-31') throw new InputError(`Choose a ${label} date between the years 1900 and 2999`);
    return s;
  };
  const rawFrom = given('dateFrom', 'from');
  const rawTo = given('dateTo', 'to');
  if (rawFrom !== undefined) from = day(rawFrom, 'From');
  if (rawTo !== undefined) to = day(rawTo, 'To');
  const id = (v, message) => {
    if (v === undefined) return null;
    const n = typeof v === 'string' || typeof v === 'number' ? Number(v) : NaN;
    if (!Number.isInteger(n) || n <= 0) throw new InputError(message);
    return n;
  };
  return {
    today,
    from,
    to,
    exhibitionId: id(given('exhibitionId'), 'Choose an exhibition from the list'),
    salespersonId: id(given('salespersonId'), 'Choose a salesperson from the list'),
  };
}

// SQL conditions on enquiries (alias en) for the exhibition and the India days.
function enquiryFilter(f) {
  const conditions = [];
  const params = [];
  if (f.exhibitionId) {
    conditions.push('en.exhibition_id = ?');
    params.push(f.exhibitionId);
  }
  if (f.from) {
    conditions.push('en.created_at >= ?');
    params.push(dayStartUtc(f.from));
  }
  if (f.to) {
    conditions.push('en.created_at < ?');
    params.push(dayStartUtc(addDays(f.to, 1)));
  }
  return {
    hasFilters: conditions.length > 0,
    conditionSql: conditions.join(' AND '),
    whereSql: conditions.length ? `WHERE ${conditions.join(' AND ')}` : '',
    params,
  };
}

function fail(res, err, message) {
  if (err instanceof InputError) return res.status(err.status).json({ error: err.message });
  console.error('[reports]', message, err);
  return res.status(500).json({ error: message });
}

async function computeAggregates(f) {
  const w = enquiryFilter(f);
  const todayBounds = [dayStartUtc(f.today), dayStartUtc(addDays(f.today, 1))];

  const totalEnqRow = await db.get(`SELECT COUNT(*) AS cnt FROM enquiries en ${w.whereSql}`, w.params);
  // "Today" is always today in India, for the chosen exhibition, whatever From and To say.
  const wDay = enquiryFilter({ ...f, from: '', to: '' });
  const todayEnqRow = await db.get(
    `SELECT COUNT(*) AS cnt FROM enquiries en ${wDay.whereSql ? `${wDay.whereSql} AND` : 'WHERE'} en.created_at >= ? AND en.created_at < ?`,
    [...wDay.params, ...todayBounds]
  );
  const activeSalesRow = await db.get("SELECT COUNT(*) AS cnt FROM users WHERE role = 'salesperson' AND is_active = 1");
  const activeExRow = await db.get("SELECT COUNT(*) AS cnt FROM exhibitions WHERE status = 'active' AND archived_at IS NULL");

  // Welcome messages (WhatsApp or email) and the state of conversations.
  const welcomeRow = await db.get(
    `SELECT
       SUM(CASE WHEN en.wa_status IN ('sent', 'delivered', 'read') OR en.email_status IN ('sent', 'delivered', 'read') THEN 1 ELSE 0 END) AS welcomed_cnt,
       SUM(CASE WHEN en.wa_status = 'failed' OR en.email_status = 'failed' THEN 1 ELSE 0 END) AS failed_cnt
     FROM enquiries en
     ${w.whereSql}`,
    w.params
  );
  // Open conversations per channel. With a filter, those of the visitors it picks (their
  // exhibition, and the India day they were captured); a chat with no visitor matches no filter.
  const convRows = await db.query(
    `SELECT c.channel AS channel,
            COUNT(*) AS open_cnt,
            SUM(CASE WHEN c.last_message_direction = 'in' THEN 1 ELSE 0 END) AS waiting_cnt
     FROM conversations c
     ${w.hasFilters ? `JOIN enquiries en ON en.id = c.enquiry_id AND ${w.conditionSql}` : ''}
     WHERE c.status = 'open'
     GROUP BY c.channel`,
    w.params
  );
  const perChannel = (key) => {
    const out = { whatsapp: 0, email: 0, total: 0 };
    for (const r of convRows) {
      const n = Number(r[key] || 0);
      if (r.channel === 'whatsapp' || r.channel === 'email') out[r.channel] += n;
      out.total += n;
    }
    return out;
  };
  const openByChannel = perChannel('open_cnt');
  const waitingByChannel = perChannel('waiting_cnt');

  const scanRow = await db.get(
    `SELECT
       SUM(CASE WHEN en.scan_method = 'qr' THEN 1 ELSE 0 END) AS qr,
       SUM(CASE WHEN en.scan_method = 'ocr' THEN 1 ELSE 0 END) AS ocr,
       SUM(CASE WHEN en.scan_method = 'manual' THEN 1 ELSE 0 END) AS manual
     FROM enquiries en ${w.whereSql}`,
    w.params
  );

  // Every salesperson, and anyone else (an admin) who captured enquiries in the selection, so the
  // rows add up to the total.
  const bySalesperson = await db.query(
    `SELECT u.id, u.name, u.email, u.username, u.role, u.is_active, u.last_login_at,
            COUNT(en.id) AS enquiry_count,
            COUNT(en.id) AS total_enquiries,
            SUM(CASE WHEN en.created_at >= ? AND en.created_at < ? THEN 1 ELSE 0 END) AS today_enquiries,
            SUM(CASE WHEN en.scan_method = 'qr' THEN 1 ELSE 0 END) AS qr_count,
            SUM(CASE WHEN en.scan_method = 'ocr' THEN 1 ELSE 0 END) AS ocr_count,
            SUM(CASE WHEN en.scan_method = 'manual' THEN 1 ELSE 0 END) AS manual_count
     FROM users u
     LEFT JOIN enquiries en ON en.salesperson_id = u.id ${w.hasFilters ? `AND ${w.conditionSql}` : ''}
     WHERE u.role = 'salesperson' OR en.id IS NOT NULL
     GROUP BY u.id, u.name, u.email, u.username, u.role, u.is_active, u.last_login_at
     ORDER BY enquiry_count DESC, u.name ASC, u.id`,
    [...todayBounds, ...w.params]
  );

  // Filter joined enquiries inside ON clause so 0-enquiry products remain visible accurately
  const byProduct = await db.query(
    `SELECT p.id, p.name, p.sku, COALESCE(c.name, 'Uncategorized') AS category_name,
            COUNT(DISTINCT en.id) AS enquiry_count,
            COALESCE(SUM(CASE WHEN en.id IS NOT NULL THEN ep.quantity ELSE 0 END), 0) AS total_quantity
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     LEFT JOIN enquiry_products ep ON ep.product_id = p.id
     LEFT JOIN enquiries en ON en.id = ep.enquiry_id ${w.hasFilters ? `AND ${w.conditionSql}` : ''}
     GROUP BY p.id, p.name, p.sku, c.name
     ORDER BY enquiry_count DESC, total_quantity DESC, p.name ASC, p.id`,
    w.params
  );

  // Every exhibition in use, and the archived ones that have enquiries: archiving hides an
  // exhibition from the lists and the stall app, not its enquiries from the reports.
  const byExhibition = (await db.query(
    `SELECT ex.id, ex.name, ex.code, ex.city, ex.status, ex.start_date, ex.end_date, ex.archived_at,
            COUNT(en.id) AS enquiry_count,
            COUNT(DISTINCT en.salesperson_id) AS active_reps
     FROM exhibitions ex
     LEFT JOIN enquiries en ON en.exhibition_id = ex.id ${w.hasFilters ? `AND ${w.conditionSql}` : ''}
     WHERE ex.archived_at IS NULL OR EXISTS (SELECT 1 FROM enquiries ea WHERE ea.exhibition_id = ex.id)
     GROUP BY ex.id, ex.name, ex.code, ex.city, ex.status, ex.start_date, ex.end_date, ex.archived_at
     ORDER BY enquiry_count DESC, ex.start_date DESC, ex.id DESC`,
    w.params
  )).map((x) => ({ ...x, archived: Boolean(x.archived_at) }));

  // Enquiries per India day: counted per UTC day and whether it was already the next day in India.
  const dayRows = await db.query(
    `SELECT substr(en.created_at, 1, 10) AS utc_day, ${nextIndiaDaySql('en.created_at')} AS next_day, COUNT(*) AS cnt
     FROM enquiries en
     ${w.whereSql}
     GROUP BY substr(en.created_at, 1, 10), ${nextIndiaDaySql('en.created_at')}`,
    w.params
  );
  const perDay = new Map();
  for (const r of dayRows) {
    if (!isRealDate(r.utc_day)) continue;
    const day = Number(r.next_day) ? addDays(r.utc_day, 1) : r.utc_day;
    perDay.set(day, (perDay.get(day) || 0) + Number(r.cnt || 0));
  }
  const days = [...perDay.keys()].sort();
  // The most recent days and months (oldest first), so a long range still shows its latest activity.
  const dailyStats = days.slice(-120).map((day) => ({ day, enquiry_count: perDay.get(day) }));
  const perMonth = new Map();
  for (const day of days) perMonth.set(day.slice(0, 7), (perMonth.get(day.slice(0, 7)) || 0) + perDay.get(day));
  const monthlyStats = [...perMonth.keys()].sort().slice(-24).map((month) => ({ month, enquiry_count: perMonth.get(month) }));
  // The dashboard's chart: the 14 India days ending on the To date (or today), empty days included.
  const chartEnd = f.to || f.today;
  const last14Days = [];
  for (let i = 13; i >= 0; i -= 1) {
    const day = addDays(chartEnd, -i);
    last14Days.push({ day, enquiry_count: perDay.get(day) || 0 });
  }

  const statusRows = await db.query(
    `SELECT en.status AS status, COUNT(*) AS cnt FROM enquiries en ${w.whereSql} GROUP BY en.status`,
    w.params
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
     ${w.whereSql}`,
    w.params
  );

  return {
    kpis: {
      totalEnquiries: Number(totalEnqRow?.cnt || 0),
      todayEnquiries: Number(todayEnqRow?.cnt || 0),
      activeSalespeople: Number(activeSalesRow?.cnt || 0),
      activeExhibitions: Number(activeExRow?.cnt || 0),
      welcomed: Number(welcomeRow?.welcomed_cnt || 0),
      welcomeFailed: Number(welcomeRow?.failed_cnt || 0),
      openConversations: openByChannel.total,
      awaitingReply: waitingByChannel.total,
      openConversationsByChannel: openByChannel,
      awaitingReplyByChannel: waitingByChannel,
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
    last14Days,
    followupSummary: {
      total: Number(followupSummary?.total_followups || 0),
      pending: Number(followupSummary?.pending_followups || 0),
      completed: Number(followupSummary?.completed_followups || 0),
    },
  };
}

// What the filters came to, so a page can show the India dates a period stood for.
const filterInfo = (f) => ({ today: f.today, dateRange: { from: f.from, to: f.to } });

router.get('/dashboard', requireAuth, requireAdmin, async (req, res) => {
  try {
    const f = readFilters(req.query);
    const agg = await computeAggregates(f);
    const w = enquiryFilter(f);

    const recentEnquiries = await db.query(
      `SELECT en.id, en.enquiry_code, en.company_name, en.contact_name, en.mobile, en.scan_method, en.status, en.created_at,
              u.name AS salesperson_name, ex.name AS exhibition_name,
              en.wa_status, en.email_status
       FROM enquiries en
       JOIN users u ON u.id = en.salesperson_id
       JOIN exhibitions ex ON ex.id = en.exhibition_id
       ${w.whereSql}
       ORDER BY en.created_at DESC, en.id DESC
       LIMIT 8`,
      w.params
    );

    res.json({
      kpis: agg.kpis,
      scanBreakdown: agg.scanBreakdown,
      productStats: agg.byProduct.slice(0, 8),
      salespersonStats: agg.bySalesperson,
      exhibitionStats: agg.byExhibition,
      dailyStats: agg.dailyStats,
      monthlyStats: agg.monthlyStats,
      last14Days: agg.last14Days,
      recentEnquiries,
      ...filterInfo(f),
    });
  } catch (err) {
    fail(res, err, 'Could not load the dashboard figures. Please try again.');
  }
});

// Sales figures in rupees: what was quoted, won, invoiced, received and is still due. Quotation
// figures use the newest revision only; documents count on the India day they were made and
// payments on their own (India) date.
async function computeSales(f) {
  const sales = require('../utils/sales');
  await sales.expireQuotations();
  const where = [];
  const params = [];
  if (f.exhibitionId) { where.push('en.exhibition_id = ?'); params.push(f.exhibitionId); }
  if (f.salespersonId) { where.push('en.salesperson_id = ?'); params.push(f.salespersonId); }
  const base = where.length ? ` AND ${where.join(' AND ')}` : '';
  const who = `en.exhibition_id, ex.name AS exhibition_name, ex.archived_at AS exhibition_archived_at,
              en.salesperson_id, u.name AS salesperson_name, u.role AS salesperson_role`;
  const docsRows = await db.query(
    `SELECT d.id, d.doc_type, d.stage, d.stage_reason, d.grand_total, d.grand_total_inr, d.amount_paid, d.exchange_rate, d.created_at, d.source_document_id,
            ${who}
     FROM sales_documents d JOIN enquiries en ON en.id = d.enquiry_id
     JOIN exhibitions ex ON ex.id = en.exhibition_id JOIN users u ON u.id = en.salesperson_id
     WHERE 1=1${base}`,
    params
  );
  const payRows = await db.query(
    `SELECT p.amount_inr, p.paid_on, ${who}
     FROM payments p JOIN sales_documents d ON d.id = p.document_id JOIN enquiries en ON en.id = d.enquiry_id
     JOIN exhibitions ex ON ex.id = en.exhibition_id JOIN users u ON u.id = en.salesperson_id
     WHERE 1=1${base}${f.from ? ' AND p.paid_on >= ?' : ''}${f.to ? ' AND p.paid_on <= ?' : ''}`,
    [...params, ...(f.from ? [f.from] : []), ...(f.to ? [f.to] : [])]
  );
  const fromAt = f.from ? dayStartUtc(f.from) : '';
  const toAt = f.to ? dayStartUtc(addDays(f.to, 1)) : '';
  const inRange = (d) => (!fromAt || String(d.created_at) >= fromAt) && (!toAt || String(d.created_at) < toAt);
  const blank = () => ({ quotations: 0, quoted: 0, accepted: 0, acceptedValue: 0, rejected: 0, open: 0, expired: 0, orders: 0, ordered: 0, proforma: 0, invoiced: 0, received: 0, outstanding: 0 });
  const totals = blank();
  const byEx = new Map();
  const bySp = new Map();
  const reasons = new Map();
  const bucket = (map, id, about) => {
    if (!map.has(id)) map.set(id, { id, ...about, ...blank() });
    return map.get(id);
  };
  // A row of the Exhibitions and Salespeople tables is made by the first figure it gets, a payment too.
  const add = (d, fn) => {
    fn(totals);
    fn(bucket(byEx, d.exhibition_id, { name: d.exhibition_name, archived: Boolean(d.exhibition_archived_at) }));
    fn(bucket(bySp, d.salesperson_id, { name: d.salesperson_name, role: d.salesperson_role }));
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
      // Sales orders that stand (open or invoiced; the newest revision of each).
      if (d.doc_type === 'sales_order' && ['open', 'invoiced'].includes(d.stage)) add(d, (o) => { o.orders += 1; o.ordered += inr; });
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
    const amount = Number(p.amount_inr);
    add(p, (o) => { o.received += amount; });
  }
  const finish = (o) => {
    for (const k of ['quoted', 'acceptedValue', 'ordered', 'proforma', 'invoiced', 'received', 'outstanding']) o[k] = Math.round(o[k] * 100) / 100;
    const decided = o.accepted + o.rejected + o.expired;
    o.winRate = decided ? Math.round((o.accepted / decided) * 1000) / 10 : null;
    return o;
  };
  return {
    totals: finish(totals),
    byExhibition: [...byEx.values()].map(finish).sort((a, b) => b.quoted - a.quoted),
    bySalesperson: [...bySp.values()].map(finish).sort((a, b) => b.quoted - a.quoted),
    rejectionReasons: [...reasons.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
  };
}

router.get('/sales', requireAuth, requireAdmin, async (req, res) => {
  try {
    const f = readFilters(req.query);
    res.json({ ...(await computeSales(f)), ...filterInfo(f) });
  } catch (err) {
    fail(res, err, 'Could not load the sales figures. Please try again.');
  }
});

router.get('/analytics', requireAuth, requireAdmin, async (req, res) => {
  try {
    const f = readFilters(req.query);
    const agg = await computeAggregates(f);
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
      ...filterInfo(f),
    });
  } catch (err) {
    fail(res, err, 'Could not load the report figures. Please try again.');
  }
});

// Everyone who can have a row in the Salespeople report: every salesperson, and anyone else (an
// admin) who captured enquiries. For the Salesperson filter lists.
router.get('/people', requireAuth, requireAdmin, async (req, res) => {
  try {
    const people = await db.query(
      `SELECT u.id, u.name, u.username, u.role, u.is_active, COUNT(en.id) AS enquiry_count
       FROM users u LEFT JOIN enquiries en ON en.salesperson_id = u.id
       WHERE u.role = 'salesperson' OR en.id IS NOT NULL
       GROUP BY u.id, u.name, u.username, u.role, u.is_active
       ORDER BY u.name, u.id`
    );
    res.json({ people });
  } catch (err) {
    fail(res, err, 'Could not load the list of salespeople. Please try again.');
  }
});

const STATUS_LABELS = { active: 'Active', upcoming: 'Upcoming', completed: 'Completed', cancelled: 'Cancelled' };
const ROLE_LABELS = { salesperson: 'Salesperson', admin: 'Admin' };
const MONEY_FORMAT = '#,##0.00';

router.get('/export/excel', requireAuth, requireAdmin, async (req, res) => {
  try {
    const f = readFilters(req.query);
    const agg = await computeAggregates(f);
    // The enquiry sheets are still worth having if the sales figures cannot be worked out.
    let sales = null;
    try {
      sales = await computeSales(f);
    } catch (err) {
      console.error('[reports] export: sales figures', err);
    }
    const workbook = new ExcelJS.Workbook();

    const styleHeader = (sheet) => {
      const row = sheet.getRow(1);
      row.height = 24;
      row.eachCell((cell) => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFB91C1C' } };
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      });
    };
    // The money columns of the Exhibitions and Salespeople tabs, added after the enquiry columns.
    const moneyColumns = () => [
      { header: 'Quotations', key: 'quotations', width: 12 },
      { header: 'Quoted (\u20b9)', key: 'quoted', width: 16, style: { numFmt: MONEY_FORMAT } },
      { header: 'Won (\u20b9)', key: 'acceptedValue', width: 16, style: { numFmt: MONEY_FORMAT } },
      { header: 'Win rate', key: 'winRateText', width: 10 },
      { header: 'Received (\u20b9)', key: 'received', width: 16, style: { numFmt: MONEY_FORMAT } },
      { header: 'Due (\u20b9)', key: 'outstanding', width: 16, style: { numFmt: MONEY_FORMAT } },
    ];
    // A row's money, as on the Exhibitions and Salespeople tabs (blank when the figures failed).
    const moneyOf = (map, id) => {
      if (!sales) return {};
      const m = map.get(Number(id)) || { quotations: 0, quoted: 0, acceptedValue: 0, winRate: null, received: 0, outstanding: 0 };
      return {
        quotations: m.quotations, quoted: m.quoted, acceptedValue: m.acceptedValue,
        winRateText: m.winRate === null ? '' : `${m.winRate}%`, received: m.received, outstanding: m.outstanding,
      };
    };
    const spMoney = new Map((sales ? sales.bySalesperson : []).map((x) => [Number(x.id), x]));
    const exMoney = new Map((sales ? sales.byExhibition : []).map((x) => [Number(x.id), x]));

    // Everyone with enquiries or sales in the selection; the rows add up to the total.
    const spSheet = workbook.addWorksheet('Salesperson Report');
    spSheet.columns = [
      { header: 'Salesperson', key: 'name', width: 24 },
      { header: 'Email', key: 'email', width: 28 },
      { header: 'Total Enquiries', key: 'enquiry_count', width: 18 },
      { header: 'QR', key: 'qr_count', width: 10 },
      { header: 'OCR', key: 'ocr_count', width: 10 },
      { header: 'Manual', key: 'manual_count', width: 10 },
      { header: 'Role', key: 'roleLabel', width: 14 },
      ...moneyColumns(),
    ];
    styleHeader(spSheet);
    const spRows = agg.bySalesperson.map((r) => ({ ...r }));
    for (const m of spMoney.values()) {
      if (!spRows.some((r) => Number(r.id) === Number(m.id))) {
        spRows.push({ id: m.id, name: m.name, email: '', role: m.role, enquiry_count: 0, qr_count: 0, ocr_count: 0, manual_count: 0 });
      }
    }
    spRows.forEach((r) => spSheet.addRow({
      ...moneyOf(spMoney, r.id),
      ...r,
      enquiry_count: Number(r.enquiry_count || 0),
      qr_count: Number(r.qr_count || 0),
      ocr_count: Number(r.ocr_count || 0),
      manual_count: Number(r.manual_count || 0),
      roleLabel: ROLE_LABELS[r.role] || r.role || '',
    }));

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

    // With one exhibition chosen, only that one (as on the Exhibitions tab).
    const exSheet = workbook.addWorksheet('Exhibition Report');
    exSheet.columns = [
      { header: 'Exhibition', key: 'name', width: 32 },
      { header: 'Code', key: 'code', width: 16 },
      { header: 'City', key: 'city', width: 16 },
      { header: 'Active Reps', key: 'active_reps', width: 14 },
      { header: 'Total Enquiries', key: 'enquiry_count', width: 18 },
      { header: 'Status', key: 'statusLabel', width: 22 },
      ...moneyColumns(),
    ];
    styleHeader(exSheet);
    agg.byExhibition
      .filter((x) => !f.exhibitionId || Number(x.id) === f.exhibitionId)
      .forEach((x) => {
        const status = STATUS_LABELS[x.status] || x.status || '';
        exSheet.addRow({
          ...moneyOf(exMoney, x.id),
          ...x,
          active_reps: Number(x.active_reps || 0),
          enquiry_count: Number(x.enquiry_count || 0),
          statusLabel: x.archived_at ? `${status} (archived)` : status,
        });
      });

    // The Sales tab's figures, for the same exhibition and dates.
    const salesSheet = workbook.addWorksheet('Sales Report');
    salesSheet.columns = [
      { header: 'Figure', key: 'figure', width: 34 },
      { header: 'Value', key: 'value', width: 20 },
      { header: 'Details', key: 'details', width: 60 },
    ];
    styleHeader(salesSheet);
    let exName = 'All exhibitions';
    if (f.exhibitionId) {
      const ex = await db.get('SELECT name FROM exhibitions WHERE id = ?', [f.exhibitionId]);
      exName = ex ? ex.name : '';
    }
    let period = 'All dates';
    if (f.from && f.to) period = `${f.from} to ${f.to}`;
    else if (f.from) period = `From ${f.from}`;
    else if (f.to) period = `Up to ${f.to}`;
    const line = (figure, value = '', details = '', money = false) => {
      const row = salesSheet.addRow({ figure, value, details });
      if (money) row.getCell('value').numFmt = MONEY_FORMAT;
      return row;
    };
    const heading = (figure, value = '') => { line(figure, value).font = { bold: true }; };
    line('Exhibition', exName);
    line('Period', period, f.from || f.to ? 'India time' : '');
    salesSheet.addRow({});
    if (!sales) {
      line('Could not work out the sales figures. Please try again.');
    } else {
      const t = sales.totals;
      const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
      line('Quoted (\u20b9)', t.quoted, count(t.quotations, 'quotation'), true);
      line('Won (\u20b9)', t.acceptedValue, `${t.accepted} accepted${t.winRate === null ? '' : `, win rate ${t.winRate}%`}`, true);
      line('Ordered (\u20b9)', t.ordered, `${count(t.orders, 'sales order')} confirmed by customers`, true);
      line('Invoiced (\u20b9)', t.invoiced, 'Tax invoices issued, less credit notes', true);
      line('Received (\u20b9)', t.received, 'Payments recorded', true);
      line('Due (\u20b9)', t.outstanding, 'Still to collect on open proforma and tax invoices, whenever they were made', true);
      salesSheet.addRow({});
      heading('Quotations by result', 'Quotations');
      line('Quotations', t.quotations, 'The newest revision of each quotation');
      line('Accepted', t.accepted);
      line('Open, waiting for an answer', t.open);
      line('Rejected', t.rejected);
      line('Expired', t.expired);
      line('Win rate', t.winRate === null ? '' : `${t.winRate}%`, t.winRate === null
        ? 'No quotation has been accepted, rejected or expired yet'
        : `${t.accepted} of the ${t.accepted + t.rejected + t.expired} quotations that got an answer or expired were accepted`);
      salesSheet.addRow({});
      heading('Why quotations were rejected', 'Quotations');
      if (!sales.rejectionReasons.length) line('No quotation was rejected.');
      sales.rejectionReasons.forEach((r) => line(r.reason, r.count));
    }

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="exhibition-analytics-${f.today}.xlsx"`);
    await workbook.xlsx.write(res);
    res.end();
  } catch (err) {
    if (res.headersSent) {
      console.error('[reports] export', err);
      res.end();
      return;
    }
    fail(res, err, 'Could not make the Excel file. Please try again.');
  }
});

module.exports = router;
