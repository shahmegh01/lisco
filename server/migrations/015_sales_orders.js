// Sales orders: the customer's confirmed order, made from a quotation (or on its own), from which the
// proforma or tax invoice is made. A sales order is a row of sales_documents like the others
// (doc_type 'sales_order', numbered SO-2026-27-0001); it needs no table of its own.
//
// - customer_po_number / customer_po_date: the customer's own purchase order, written on the sales
//   order and carried to the proforma and tax invoice made from it.
// - A standard print design for sales orders, like the one each other document type has.
//
// Runs on SQLite and on PostgreSQL, in one transaction, and is safe to run again.
const fs = require('node:fs');
const path = require('node:path');
const { addColumnIfMissing } = require('./helpers');

const TEMPLATE_DIR = path.join(__dirname, '..', 'print-templates');

async function salesOrders(ctx) {
  await addColumnIfMissing(ctx, 'sales_documents', 'customer_po_number', "TEXT DEFAULT ''");
  await addColumnIfMissing(ctx, 'sales_documents', 'customer_po_date', "TEXT DEFAULT ''");

  const has = await ctx.get("SELECT COUNT(*) AS n FROM print_templates WHERE doc_type = 'sales_order'");
  if (!Number(has.n)) {
    const html = fs.readFileSync(path.join(TEMPLATE_DIR, 'standard.html'), 'utf8');
    const css = fs.readFileSync(path.join(TEMPLATE_DIR, 'standard.css'), 'utf8');
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await ctx.run(
      'INSERT INTO print_templates (name, doc_type, html, css, is_default, is_active, is_system, created_at) VALUES (?, ?, ?, ?, 1, 1, 1, ?)',
      ['Standard sales order', 'sales_order', html, css, now]
    );
  }
}

module.exports = {
  version: '015',
  name: 'sales_orders',
  // On PostgreSQL the migrations already run in one transaction, so this simply joins it.
  up: (ctx) => ctx.transaction(() => salesOrders(ctx)),
};
