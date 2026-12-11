const crypto = require('node:crypto');
const express = require('express');
const db = require('../db');
const config = require('../config');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { retryWhatsAppLog, processWebhookStatusUpdate } = require('../utils/whatsapp');
const { logActivity } = require('../utils/activity');
const { InputError, text, textOr } = require('../utils/validate');

const router = express.Router();

function templateError(res, err) {
  if (err instanceof InputError) return res.status(err.status).json({ error: err.message });
  return res.status(400).json({ error: err.message });
}

// Public Meta Cloud API Webhook Verification
router.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && config.whatsapp.webhookVerifyToken && token === config.whatsapp.webhookVerifyToken) {
    return res.status(200).send(String(challenge || ''));
  }
  return res.status(403).json({ error: 'Webhook verification failed' });
});

// Public Meta Cloud API Delivery Webhook Receiver
router.post('/webhook', async (req, res) => {
  try {
    if (config.whatsapp.mode === 'cloud' && !config.whatsapp.appSecret) {
      return res.status(401).json({ error: 'Webhook signing secret is not configured' });
    }
    if (config.whatsapp.appSecret) {
      const sig = String(req.headers['x-hub-signature-256'] || '');
      const rawPayload = Buffer.isBuffer(req.rawBody)
        ? req.rawBody
        : Buffer.from(JSON.stringify(req.body || {}), 'utf8');
      const expected = 'sha256=' + crypto
        .createHmac('sha256', config.whatsapp.appSecret)
        .update(rawPayload)
        .digest('hex');
      const sigBuf = Buffer.from(sig, 'utf8');
      const expBuf = Buffer.from(expected, 'utf8');
      if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        return res.status(401).json({ error: 'Invalid webhook signature' });
      }
    }

    const entries = Array.isArray(req.body?.entry) ? req.body.entry : [];
    let processed = 0;
    for (const entry of entries) {
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];
      for (const change of changes) {
        const statuses = Array.isArray(change?.value?.statuses) ? change.value.statuses : [];
        for (const st of statuses) {
          const errMsg = Array.isArray(st?.errors) && st.errors[0] ? (st.errors[0].title || st.errors[0].message || '') : '';
          const resUpd = await processWebhookStatusUpdate({
            providerMessageId: st.id,
            status: st.status,
            errorMessage: errMsg,
          });
          if (resUpd.updated) processed += 1;
        }
      }
    }

    res.status(200).json({ received: true, processed });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Templates
router.get('/templates', requireAuth, requireAdmin, async (req, res) => {
  try {
    const templates = await db.query('SELECT * FROM whatsapp_templates ORDER BY is_default DESC, id ASC');
    res.json({ templates });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/templates', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { approval_status, is_default, is_active } = req.body || {};
    if (!req.body?.name || !req.body?.body) {
      return res.status(400).json({ error: 'Template name and body are required' });
    }
    const name = text(req.body.name, 'Template name', { max: 120, required: true });
    const body = text(req.body.body, 'Template body', { max: 1024, required: true });
    const meta_template_name = text(req.body.meta_template_name, 'Meta template name', { max: 120 });
    const language_code = text(req.body.language_code, 'Language code', { max: 20 });
    const statusVal = ['approved', 'pending', 'rejected'].includes(approval_status) ? approval_status : 'approved';
    if (is_default) {
      await db.run('UPDATE whatsapp_templates SET is_default = 0');
    }
    const metaCode = (meta_template_name || name.toLowerCase().replace(/[^a-z0-9]+/g, '_')).trim();
    const resIns = await db.run(
      `INSERT INTO whatsapp_templates (name, meta_template_name, language_code, body, approval_status, is_default, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        name.trim(),
        metaCode,
        (language_code || 'en').trim(),
        body.trim(),
        statusVal,
        is_default ? 1 : 0,
        is_active === false ? 0 : 1,
      ]
    );
    const created = await db.get('SELECT * FROM whatsapp_templates WHERE id = ?', [resIns.lastInsertRowid]);
    await logActivity({
      actorUserId: req.user.id,
      entityType: 'whatsapp_template',
      entityId: created.id,
      action: 'whatsapp_template.create',
      ipAddress: req.ip || '',
    });
    res.status(201).json({ template: created });
  } catch (err) {
    templateError(res, err);
  }
});

router.put('/templates/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await db.get('SELECT * FROM whatsapp_templates WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Template not found' });

    const { approval_status, is_default, is_active } = req.body || {};
    const name = textOr(req.body?.name, existing.name, 'Template name', { max: 120, required: true });
    const body = textOr(req.body?.body, existing.body, 'Template body', { max: 1024, required: true });
    const meta_template_name = textOr(req.body?.meta_template_name, existing.meta_template_name, 'Meta template name', { max: 120 });
    const language_code = textOr(req.body?.language_code, existing.language_code, 'Language code', { max: 20 });
    if (is_default) {
      await db.run('UPDATE whatsapp_templates SET is_default = 0');
    }
    const nextApproval = approval_status && ['approved', 'pending', 'rejected'].includes(approval_status)
      ? approval_status
      : existing.approval_status;

    const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await db.run(
      `UPDATE whatsapp_templates
       SET name = ?, meta_template_name = ?, language_code = ?, body = ?, approval_status = ?, is_default = ?, is_active = ?, updated_at = ?
       WHERE id = ?`,
      [
        name,
        meta_template_name,
        language_code,
        body,
        nextApproval,
        is_default === undefined ? existing.is_default : (is_default ? 1 : 0),
        is_active === undefined ? existing.is_active : (is_active ? 1 : 0),
        nowStr,
        id,
      ]
    );

    const updated = await db.get('SELECT * FROM whatsapp_templates WHERE id = ?', [id]);
    res.json({ template: updated });
  } catch (err) {
    templateError(res, err);
  }
});

router.delete('/templates/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await db.get('SELECT * FROM whatsapp_templates WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Template not found' });
    if (existing.is_default) {
      return res.status(400).json({ error: 'Cannot delete the default WhatsApp template. Set another template as default first.' });
    }
    await db.run('DELETE FROM whatsapp_templates WHERE id = ?', [id]);
    res.json({ success: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Logs & Retry (Admin-only paginated logs)
router.get('/logs', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { status } = req.query;
    const page = Math.max(1, Number.parseInt(req.query.page || '1', 10) || 1);
    const requestedLimit = Number.parseInt(req.query.limit || '50', 10) || 50;
    const limit = Math.min(100, Math.max(1, requestedLimit));
    const offset = (page - 1) * limit;

    let where = 'WHERE 1=1';
    const params = [];
    if (status) {
      where += ' AND wl.delivery_status = ?';
      params.push(status);
    }

    const countRow = await db.get(
      `SELECT COUNT(*) AS cnt
       FROM whatsapp_logs wl
       ${where}`,
      params
    );
    const total = Number(countRow?.cnt || 0);

    const logs = await db.query(
      `SELECT wl.*, en.enquiry_code, en.company_name, wt.name AS template_name, ex.name AS exhibition_name
       FROM whatsapp_logs wl
       JOIN enquiries en ON en.id = wl.enquiry_id
       JOIN exhibitions ex ON ex.id = en.exhibition_id
       LEFT JOIN whatsapp_templates wt ON wt.id = wl.template_id
       ${where}
       ORDER BY wl.sent_at DESC, wl.id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );

    res.json({
      logs,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/logs/:id/retry', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid log ID' });
    }
    const result = await retryWhatsAppLog(id);
    if (result.error) {
      return res.status(result.status).json({ error: result.error });
    }
    await logActivity({
      actorUserId: req.user.id,
      entityType: 'whatsapp_log',
      entityId: id,
      action: 'whatsapp_log.retry',
      details: { status: result.log.delivery_status },
      ipAddress: req.ip || '',
    });
    res.json({ log: result.log });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Settings & Provider Connection Status
router.get('/settings', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await db.query('SELECT setting_key, setting_value FROM app_settings');
    const settings = {};
    for (const r of rows) settings[r.setting_key] = r.setting_value;
    const phoneId = settings.whatsapp_phone_number_id || config.whatsapp.phoneNumberId;
    const hasToken = Boolean(config.whatsapp.accessToken);
    res.json({
      settings,
      providerStatus: {
        configuredMode: settings.whatsapp_mode || config.whatsapp.mode,
        cloudCredentialsReady: Boolean(phoneId && hasToken),
        hasAccessToken: hasToken,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/settings', requireAuth, requireAdmin, async (req, res) => {
  try {
    const allowed = ['company_name', 'whatsapp_mode', 'whatsapp_phone_number_id', 'whatsapp_auto_send'];
    const b = req.body || {};
    if (b.whatsapp_mode !== undefined && !['sandbox', 'cloud'].includes(b.whatsapp_mode)) {
      return res.status(400).json({ error: 'WhatsApp mode must be sandbox or cloud' });
    }
    if (b.whatsapp_auto_send !== undefined && !['true', 'false', true, false].includes(b.whatsapp_auto_send)) {
      return res.status(400).json({ error: 'Auto-send must be true or false' });
    }
    if (b.company_name !== undefined) text(b.company_name, 'Company name', { max: 120, required: true });
    if (b.whatsapp_phone_number_id !== undefined) text(b.whatsapp_phone_number_id, 'Phone number ID', { max: 40 });
    const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
    for (const key of allowed) {
      if (b[key] !== undefined) {
        const val = String(b[key]).trim();
        const exists = await db.get('SELECT setting_key FROM app_settings WHERE setting_key = ?', [key]);
        if (exists) {
          await db.run('UPDATE app_settings SET setting_value = ?, updated_at = ? WHERE setting_key = ?', [val, nowStr, key]);
        } else {
          await db.run('INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, ?)', [key, val, nowStr]);
        }
      }
    }
    const rows = await db.query('SELECT setting_key, setting_value FROM app_settings');
    const settings = {};
    for (const r of rows) settings[r.setting_key] = r.setting_value;
    res.json({ settings });
  } catch (err) {
    templateError(res, err);
  }
});

module.exports = router;
