const db = require('../db');
const config = require('../config');

function renderTemplate(body, vars) {
  const replacements = {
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
    // Default India country code if 10 digits without country code
    digits = `91${digits}`;
  }
  return digits;
}

async function getSetting(key, fallback = '') {
  const row = await db.get('SELECT setting_value FROM app_settings WHERE setting_key = ?', [key]);
  return row ? row.setting_value : fallback;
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

  const fallbackBody =
    'Hello [Customer Name],\n\nThank you for visiting [Company Name] at [Exhibition Name].\n\nWe appreciate your interest in our products. Our team will contact you shortly.\n\nRegards,\n[Company Name]';

  const renderedBody = renderTemplate(template ? template.body : fallbackBody, {
    customerName,
    companyName,
    exhibitionName,
    enquiryCode,
    salespersonName,
    productsText,
  });

  const cleanPhone = normalizePhoneForWhatsApp(recipientPhone);
  const effectiveMode = modeSetting === 'cloud' && phoneNumberId && accessToken ? 'cloud' : 'sandbox';
  const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');

  let deliveryStatus = 'queued';
  let providerMessageId = '';
  let errorMessage = '';

  if (effectiveMode === 'cloud') {
    try {
      const endpoint = `https://graph.facebook.com/${config.whatsapp.apiVersion}/${phoneNumberId}/messages`;
      const payload = {
        messaging_product: 'whatsapp',
        to: cleanPhone,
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
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const json = await resp.json();
      if (!resp.ok) {
        deliveryStatus = 'failed';
        errorMessage = json?.error?.message || `HTTP ${resp.status}`;
      } else {
        deliveryStatus = 'sent';
        providerMessageId = json?.messages?.[0]?.id || `wamid.${Date.now()}`;
      }
    } catch (err) {
      deliveryStatus = 'failed';
      errorMessage = err.message;
    }
  } else {
    deliveryStatus = 'sent';
    providerMessageId = `wamid.SANDBOX.${Date.now().toString(36).toUpperCase()}`;
  }

  const logRes = await db.run(
    `INSERT INTO whatsapp_logs (
      enquiry_id, template_id, recipient_phone, recipient_name, message_body,
      provider_message_id, delivery_status, error_message, mode, sent_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      enquiryId,
      template ? template.id : null,
      recipientPhone,
      customerName,
      renderedBody,
      providerMessageId,
      deliveryStatus,
      errorMessage,
      effectiveMode,
      nowStr,
    ]
  );

  const logId = logRes.lastInsertRowid;

  // Simulate realistic WhatsApp Cloud API delivery webhook callbacks in sandbox mode
  if (effectiveMode === 'sandbox' && deliveryStatus === 'sent') {
    setTimeout(async () => {
      try {
        const ts = new Date().toISOString().slice(0, 19).replace('T', ' ');
        await db.run(
          "UPDATE whatsapp_logs SET delivery_status = 'delivered', delivered_at = ? WHERE id = ? AND delivery_status = 'sent'",
          [ts, logId]
        );
      } catch {
        // Ignore background update error if DB closed
      }
    }, 2500);
  }

  return {
    skipped: false,
    logId,
    mode: effectiveMode,
    deliveryStatus,
    providerMessageId,
    messageBody: renderedBody,
    templateName: template ? template.name : 'Default',
  };
}

module.exports = {
  renderTemplate,
  dispatchEnquiryWhatsApp,
};
