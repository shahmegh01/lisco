// Invoices past their due date.
//
// An issued tax invoice that is not fully paid by its due date (valid_until) is announced once to
// every admin through the bell. The check runs at start-up and then every hour.
const db = require('../db');
const inbox = require('./inbox');

function money(amount, currency) {
  const n = Number(amount) || 0;
  try {
    return new Intl.NumberFormat('en-IN', { style: 'currency', currency: currency || 'INR', maximumFractionDigits: 2 }).format(n);
  } catch {
    return `${currency || 'INR'} ${n.toFixed(2)}`;
  }
}

function prettyDate(ymd) {
  const d = new Date(`${String(ymd).slice(0, 10)}T00:00:00`);
  if (Number.isNaN(d.getTime())) return String(ymd);
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

async function checkOverdueInvoices(today = new Date()) {
  const ymd = today.toISOString().slice(0, 10);
  const rows = await db.query(
    `SELECT id, doc_number, customer_company, customer_name, grand_total, amount_paid, currency_code, valid_until
     FROM sales_documents
     WHERE doc_type = 'invoice' AND stage = 'issued' AND payment_status IN ('unpaid', 'partial')
       AND valid_until IS NOT NULL AND valid_until <> '' AND valid_until < ? AND overdue_notified_at IS NULL
     ORDER BY id`,
    [ymd]
  );
  for (const r of rows) {
    const balance = Math.max(0, Number(r.grand_total || 0) - Number(r.amount_paid || 0));
    const who = r.customer_company || r.customer_name || 'a customer';
    await inbox.notifyAdmins(
      'overdue',
      `Invoice ${r.doc_number} for ${who} is overdue: ${money(balance, r.currency_code)} was due on ${prettyDate(r.valid_until)}`,
      `/admin/tax-invoices?doc=${r.id}`
    );
    await db.run('UPDATE sales_documents SET overdue_notified_at = ? WHERE id = ?', [inbox.nowStr(), r.id]);
  }
  return rows.length;
}

function startOverdueChecks() {
  const run = () => checkOverdueInvoices().catch((err) => console.error('[overdue]', err));
  setTimeout(run, 20 * 1000).unref();
  setInterval(run, 60 * 60 * 1000).unref();
}

module.exports = { checkOverdueInvoices, startOverdueChecks };
