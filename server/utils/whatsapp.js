const db = require('../db');
const config = require('../config');

function renderTemplate(body, vars) {
  const replacements = {
    '{{customer_name}}': vars.customerName || 'Valued Visitor',
    '{{company_name}}': vars.companyName || config.companyName,
    '{{exhibition_name}}': vars.exhibitionName || 'our Exhibition',
    '{{enquiry_id}}': vars.enquiryCode || '',
    '{{salesperson_name}}': vars.salespersonName || 'our team',
    '{{products}}': vars.productsText || 'our products',
    // Backward compatibility for existing bracketed templates
    '[Customer Name]': vars.customerName || 'Valued Visitor',
    '[Company Name]': vars.companyName || config.companyName,
    '[Exhibition Name]': vars.exhibitionName || 'our Exhibition',
    '[Enquiry ID]': vars.enquiryCode || '',
    '[Salesperson Name]': vars.salespersonName || 'our team',
    '[Products]': vars.productsText || 'our products',
  };

  let rendered = String(body || '');
  for (const [token, value] of Object.entries(replacements)) {
    rendered = rendered.split(token).join(value);
  }
  return rendered;
}

function normalizePhoneForWhatsApp(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 10) {
    digits = `91${digits}`;
  }
  return digits;
}

async function getSetting(key, fallback = '') {
  const row = await db.get('SELECT setting_value FROM app_settings WHERE setting_key = ?', [key]);
  return row ? row.setting_value : fallback;
}

async function sendViaMetaCloud({ phoneNumberId, accessToken, toPhone, template, customerName, companyName, exhibitionName }) {
  const endpoint = `https://graph.facebook.com/${config.whatsapp.apiVersion}/${phoneNumberId}/messages`;
  const payload = {
    messaging_product: 'whatsapp',
    to: toPhone,
    type: 'template',
    template: {
      name: template ? template.meta_template_name : 'exhibition_visitor_welcome',
      language: { code: template ? template.language_code : 'en' },
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: customerName },
            { type: 'text', text: companyName },
            { type: 'text', text: exhibitionName },
          ],
        },
      ],
    },
  };

  const resp = await fetch(endpoint, {
    method: 'POST',
    signal: AbortSignal.timeout(8000),
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const json = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const errMsg = json?.error?.message || `WhatsApp API HTTP ${resp.status}`;
    return { ok: false, errorMessage: errMsg, providerMessageId: '' };
  }
  return {
    ok: true,
    errorMessage: '',
    providerMessageId: json?.messages?.[0]?.id || '',
  };
}

const FALLBACK_MESSAGE_BODY =
  'Hello {{customer_name}},\n\nThank you for visiting {{company_name}} at {{exhibition_name}}.\n\nWe appreciate your interest in our products. Our team will contact you shortly.\n\nRegards,\n{{company_name}}';

// Build the message text for an enquiry without sending anything. Used on create, and again
// whenever an edit changes something the message mentions.
async function renderEnquiryMessageBody({
  enquiryCode,
  customerName,
  exhibitionName,
  salespersonName,
  productsText,
}) {
  const companyName = await getSetting('company_name', config.companyName);
  const template = (await db.get('SELECT * FROM whatsapp_templates WHERE is_default = 1 AND is_active = 1 LIMIT 1'))
    || (await db.get('SELECT * FROM whatsapp_templates WHERE is_active = 1 ORDER BY id ASC LIMIT 1'));
  return renderTemplate(template ? template.body : FALLBACK_MESSAGE_BODY, {
    customerName,
    companyName,
    exhibitionName,
    enquiryCode,
    salespersonName,
    productsText,
  });
}

async function dispatchEnquiryWhatsApp({
  enquiryId,
  enquiryCode,
  customerName,
  recipientPhone,
  exhibitionName,
  salespersonName,
  productsText,
  consent,
  templateId = null,
}) {
  if (!consent) {
    return { skipped: true, reason: 'Customer WhatsApp consent not granted' };
  }

  const autoSend = await getSetting('whatsapp_auto_send', 'true');
  if (autoSend !== 'true') {
    return { skipped: true, reason: 'Automatic WhatsApp sending is paused by Admin' };
  }

  let template = null;
  if (templateId) {
    template = await db.get('SELECT * FROM whatsapp_templates WHERE id = ? AND is_active = 1', [templateId]);
  }
  if (!template) {
    template = await db.get('SELECT * FROM whatsapp_templates WHERE is_default = 1 AND is_active = 1 LIMIT 1');
  }
  if (!template) {
    template = await db.get('SELECT * FROM whatsapp_templates WHERE is_active = 1 ORDER BY id ASC LIMIT 1');
  }

  const companyName = await getSetting('company_name', config.companyName);
  const modeSetting = await getSetting('whatsapp_mode', config.whatsapp.mode);
  const phoneNumberId = (await getSetting('whatsapp_phone_number_id', '')) || config.whatsapp.phoneNumberId;
  const accessToken = config.whatsapp.accessToken;

  const renderedBody = renderTemplate(template ? template.body : FALLBACK_MESSAGE_BODY, {
    customerName,
    companyName,
    exhibitionName,
    enquiryCode,
    salespersonName,
    productsText,
  });

  const cleanPhone = normalizePhoneForWhatsApp(recipientPhone);
  const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const configuredMode = modeSetting === 'cloud' ? 'cloud' : 'sandbox';

  let deliveryStatus = 'queued';
  let providerMessageId = '';
  let errorMessage = '';

  if (template && template.approval_status !== 'approved') {
    deliveryStatus = 'failed';
    errorMessage = `Template "${template.name}" is "${template.approval_status}" and cannot be sent`;
  } else if (cleanPhone.length < 7 || cleanPhone.length > 15) {
    deliveryStatus = 'failed';
    errorMessage = 'Invalid recipient WhatsApp phone number';
  } else if (configuredMode === 'cloud') {
    if (!phoneNumberId || !accessToken) {
      deliveryStatus = 'failed';
      errorMessage = 'WhatsApp Cloud API credentials (phoneNumberId / accessToken) are not configured';
    } else {
      try {
        const sendRes = await sendViaMetaCloud({
          phoneNumberId,
          accessToken,
          toPhone: cleanPhone,
          template,
          customerName,
          companyName,
          exhibitionName,
        });
        if (sendRes.ok) {
          deliveryStatus = 'sent';
          providerMessageId = sendRes.providerMessageId;
        } else {
          deliveryStatus = 'failed';
          errorMessage = sendRes.errorMessage;
        }
      } catch (err) {
        deliveryStatus = 'failed';
        errorMessage = err.message || 'WhatsApp Cloud API request failed';
      }
    }
  } else {
    // Sandbox mode: record truthfully as queued (not fake delivered) until Cloud API is connected
    deliveryStatus = 'queued';
    errorMessage = 'Queued in local sandbox mode (Cloud API not active)';
  }

  const logRes = await db.run(
    `INSERT INTO whatsapp_logs (
      enquiry_id, template_id, recipient_phone, recipient_name, message_body,
      provider_message_id, delivery_status, error_message, mode, sent_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      enquiryId,
      template ? template.id : null,
      recipientPhone,
      customerName,
      renderedBody,
      providerMessageId,
      deliveryStatus,
      errorMessage,
      configuredMode,
      nowStr,
      nowStr,
    ]
  );

  return {
    skipped: false,
    logId: logRes.lastInsertRowid,
    mode: configuredMode,
    deliveryStatus,
    errorMessage,
    providerMessageId,
    messageBody: renderedBody,
    templateName: template ? template.name : 'Default',
  };
}

async function retryWhatsAppLog(logId) {
  const log = await db.get(
    `SELECT wl.*, en.enquiry_code, en.whatsapp_consent, ex.name AS exhibition_name
     FROM whatsapp_logs wl
     JOIN enquiries en ON en.id = wl.enquiry_id
     JOIN exhibitions ex ON ex.id = en.exhibition_id
     WHERE wl.id = ?`,
    [logId]
  );
  if (!log) {
    return { status: 404, error: 'WhatsApp log not found' };
  }
  if (['sent', 'delivered', 'read'].includes(log.delivery_status)) {
    return { status: 409, error: 'Message already sent/delivered; duplicate retry blocked' };
  }
  if (!log.whatsapp_consent) {
    return { status: 400, error: 'Cannot retry: customer consent was not granted' };
  }

  const template = log.template_id
    ? await db.get('SELECT * FROM whatsapp_templates WHERE id = ?', [log.template_id])
    : null;
  if (template && template.approval_status !== 'approved') {
    return { status: 400, error: `Cannot retry: template approval_status is '${template.approval_status}'` };
  }

  const companyName = await getSetting('company_name', config.companyName);
  const modeSetting = await getSetting('whatsapp_mode', config.whatsapp.mode);
  const phoneNumberId = (await getSetting('whatsapp_phone_number_id', '')) || config.whatsapp.phoneNumberId;
  const accessToken = config.whatsapp.accessToken;
  const configuredMode = modeSetting === 'cloud' ? 'cloud' : 'sandbox';
  const cleanPhone = normalizePhoneForWhatsApp(log.recipient_phone);
  const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');

  let nextStatus = log.delivery_status;
  let nextProviderId = log.provider_message_id || '';
  let nextError = '';

  if (configuredMode === 'cloud') {
    if (!phoneNumberId || !accessToken) {
      nextStatus = 'failed';
      nextError = 'WhatsApp Cloud API credentials (phoneNumberId / accessToken) are not configured';
    } else {
      try {
        const sendRes = await sendViaMetaCloud({
          phoneNumberId,
          accessToken,
          toPhone: cleanPhone,
          template,
          customerName: log.recipient_name,
          companyName,
          exhibitionName: log.exhibition_name,
        });
        if (sendRes.ok) {
          nextStatus = 'sent';
          nextProviderId = sendRes.providerMessageId;
        } else {
          nextStatus = 'failed';
          nextError = sendRes.errorMessage;
        }
      } catch (err) {
        nextStatus = 'failed';
        nextError = err.message || 'WhatsApp Cloud API request failed';
      }
    }
  } else {
    nextStatus = 'queued';
    nextError = 'Queued in local sandbox mode (Cloud API not active)';
  }

  await db.run(
    `UPDATE whatsapp_logs
     SET delivery_status = ?, error_message = ?, provider_message_id = ?, mode = ?,
         retry_count = retry_count + 1, last_retry_at = ?, updated_at = ?
     WHERE id = ?`,
    [nextStatus, nextError, nextProviderId, configuredMode, nowStr, nowStr, log.id]
  );

  const updated = await db.get('SELECT * FROM whatsapp_logs WHERE id = ?', [log.id]);
  return { status: 200, log: updated };
}

const STATUS_RANK = { queued: 0, sent: 1, delivered: 2, read: 3, failed: 1 };

async function processWebhookStatusUpdate({ providerMessageId, status, errorMessage = '' }) {
  if (!providerMessageId || !['sent', 'delivered', 'read', 'failed'].includes(status)) {
    return { updated: false };
  }
  const existing = await db.get('SELECT * FROM whatsapp_logs WHERE provider_message_id = ? LIMIT 1', [providerMessageId]);
  if (!existing) {
    return { updated: false };
  }
  // Idempotent monotonic status guard (never regress read -> delivered)
  const currentRank = STATUS_RANK[existing.delivery_status] ?? 0;
  const nextRank = STATUS_RANK[status] ?? 0;
  if (existing.delivery_status === status || (status !== 'failed' && nextRank < currentRank)) {
    return { updated: false, duplicate: true };
  }

  const ts = new Date().toISOString().slice(0, 19).replace('T', ' ');
  await db.run(
    `UPDATE whatsapp_logs
     SET delivery_status = ?,
         error_message = CASE WHEN ? = 'failed' THEN ? ELSE error_message END,
         delivered_at = CASE WHEN ? IN ('delivered', 'read') AND delivered_at IS NULL THEN ? ELSE delivered_at END,
         read_at = CASE WHEN ? = 'read' AND read_at IS NULL THEN ? ELSE read_at END,
         updated_at = ?
     WHERE id = ?`,
    [status, status, errorMessage, status, ts, status, ts, ts, existing.id]
  );
  return { updated: true, logId: existing.id };
}

module.exports = {
  renderTemplate,
  dispatchEnquiryWhatsApp,
  renderEnquiryMessageBody,
  retryWhatsAppLog,
  processWebhookStatusUpdate,
};
