#!/usr/bin/env node
// Creates the WhatsApp message templates LISCO uses, in any Meta WhatsApp Business Account, and
// subscribes your Meta app to that account so delivery updates and replies reach Chatwoot.
//
// Usage (values from Meta for Developers; nothing is printed back):
//   META_TOKEN=... META_WABA_ID=... META_APP_ID=... npm run meta:setup
//   META_TOKEN=... META_WABA_ID=... npm run meta:setup -- --check     (only show status)
//
// META_TOKEN    A System User token with whatsapp_business_management and whatsapp_business_messaging.
// META_WABA_ID  The WhatsApp Business Account ID (WhatsApp > API Setup).
// META_APP_ID   Your Meta app's ID. Needed only to upload the sample PDF for the two document templates.
//
// Templates that already exist are left alone, so the script is safe to run again.

const docs = require('../server/utils/documents');

const GRAPH = 'https://graph.facebook.com/v21.0';
const token = (process.env.META_TOKEN || '').trim();
const wabaId = (process.env.META_WABA_ID || '').trim();
const appId = (process.env.META_APP_ID || '').trim();
const checkOnly = process.argv.includes('--check');

const SAMPLE = { customer: 'Ravi Kumar', company: 'Apex Industrial Solutions', exhibition: 'IND-TECH Industrial Expo 2026' };

const TEMPLATES = [
  {
    name: 'exhibition_visitor_welcome',
    category: 'UTILITY',
    body: 'Hello {{1}},\n\nThank you for visiting {{2}} at {{3}}. We have recorded your enquiry and our team will contact you shortly.\n\nRegards,\nSales Team',
    example: [SAMPLE.customer, SAMPLE.company, SAMPLE.exhibition],
  },
  {
    name: 'exhibition_catalog_followup',
    category: 'UTILITY',
    body: 'Dear {{1}},\n\nThis is {{2}} following up on your enquiry at {{3}}. Our technical specialist will share pricing and datasheets with you shortly.\n\nBest regards,\nSales Team',
    example: [SAMPLE.customer, SAMPLE.company, SAMPLE.exhibition],
  },
  {
    name: 'quotation_document',
    category: 'UTILITY',
    document: true,
    body: 'Dear {{1}},\n\nPlease find attached our quotation {{2}} from {{3}}. Reply to this message if you have any questions.',
    example: [SAMPLE.customer, 'QT-2026-27-0001', SAMPLE.company],
  },
  {
    name: 'proforma_invoice_document',
    category: 'UTILITY',
    document: true,
    body: 'Dear {{1}},\n\nPlease find attached proforma invoice {{2}} from {{3}}. Payment details are in the document. Reply to this message if you have any questions.',
    example: [SAMPLE.customer, 'PI-2026-27-0001', SAMPLE.company],
  },
];

async function graph(method, path, body) {
  const res = await fetch(`${GRAPH}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const e = data.error || {};
    throw new Error(`${e.message || res.statusText}${e.error_user_msg ? ` (${e.error_user_msg})` : ''}`);
  }
  return data;
}

async function samplePdf() {
  const { lines, totals } = docs.calculate([
    { name: 'Centrifugal pump CP-200', hsn_code: '8413', quantity: 2, unit_label: 'Nos', unit_price: 48500, discount_pct: 0, gst_rate: 18 },
  ], 'inter');
  return docs.renderPdf({
    doc_type: 'quotation', doc_number: 'QT-2026-27-0001', created_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
    valid_until: '', customer_company: 'Sample Customer Pvt Ltd', customer_name: SAMPLE.customer, customer_state: 'Maharashtra',
    supply_type: 'inter', ...totals, notes: 'Sample document for template review.', terms: '',
    seller_json: JSON.stringify({ seller_name: SAMPLE.company, seller_state: 'Gujarat' }),
  }, lines);
}

// Meta wants a sample PDF for a document header, uploaded through the Resumable Upload API.
async function uploadSample() {
  if (!appId) throw new Error('META_APP_ID is needed to upload the sample PDF for document templates');
  const pdf = await samplePdf();
  const session = await graph('POST', `/${appId}/uploads?file_name=sample-quotation.pdf&file_length=${pdf.length}&file_type=application/pdf`);
  const res = await fetch(`${GRAPH}/${session.id}`, {
    method: 'POST',
    headers: { Authorization: `OAuth ${token}`, file_offset: '0', 'Content-Type': 'application/pdf' },
    body: pdf,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.h) throw new Error(`Sample PDF upload failed: ${data.error?.message || res.statusText}`);
  return data.h;
}

function components(t, handle) {
  const list = [];
  if (t.document) list.push({ type: 'HEADER', format: 'DOCUMENT', example: { header_handle: [handle] } });
  list.push({ type: 'BODY', text: t.body, example: { body_text: [t.example] } });
  return list;
}

async function main() {
  if (!token || !wabaId) {
    console.error('Set META_TOKEN and META_WABA_ID (and META_APP_ID for the document templates). See docs/WHATSAPP_SETUP.md.');
    process.exit(1);
  }
  const existing = await graph('GET', `/${wabaId}/message_templates?fields=name,language,status,category&limit=200`);
  const byName = new Map((existing.data || []).map((t) => [`${t.name}|${t.language}`, t]));

  console.log('\nTemplates');
  let handle = null;
  for (const t of TEMPLATES) {
    const found = byName.get(`${t.name}|en`);
    if (found) {
      console.log(`  ${t.name.padEnd(30)} ${found.status} (${found.category})`);
      continue;
    }
    if (checkOnly) {
      console.log(`  ${t.name.padEnd(30)} missing`);
      continue;
    }
    try {
      if (t.document && !handle) handle = await uploadSample();
      const created = await graph('POST', `/${wabaId}/message_templates`, {
        name: t.name, language: 'en', category: t.category, components: components(t, handle),
      });
      console.log(`  ${t.name.padEnd(30)} created, ${created.status || 'PENDING'}`);
    } catch (err) {
      console.log(`  ${t.name.padEnd(30)} NOT created: ${err.message}`);
    }
  }

  console.log('\nApp subscription');
  const subs = await graph('GET', `/${wabaId}/subscribed_apps`);
  const apps = (subs.data || []).map((a) => a.whatsapp_business_api_data || {});
  const subscribed = appId ? apps.some((a) => String(a.id) === appId) : apps.length > 0;
  if (subscribed) {
    console.log('  Your app is subscribed to this WhatsApp account.');
  } else if (checkOnly) {
    console.log('  Your app is NOT subscribed, so Chatwoot gets no delivery updates or replies.');
  } else {
    await graph('POST', `/${wabaId}/subscribed_apps`);
    console.log('  Subscribed your app to this WhatsApp account.');
  }

  const health = await graph('GET', `/${wabaId}?fields=health_status`);
  console.log('\nCan this account send messages?');
  for (const e of health.health_status?.entities || []) {
    const errors = (e.errors || []).map((x) => `${x.error_code}: ${x.error_description}`).join('; ');
    console.log(`  ${String(e.entity_type).padEnd(10)} ${e.can_send_message}${errors ? `  (${errors})` : ''}`);
  }
  console.log('\nNew templates are reviewed by Meta, usually within minutes to a few hours.');
  console.log('After approval, open the WhatsApp inbox in Chatwoot and sync templates (or wait for its automatic sync).\n');
}

main().catch((err) => {
  console.error(`\nStopped: ${err.message}`);
  process.exit(1);
});
