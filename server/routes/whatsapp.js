const express = require('express');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');

const router = express.Router();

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
    const { name, meta_template_name, language_code, body, approval_status, is_default, is_active } = req.body || {};
    if (!name || !body) {
      return res.status(400).json({ error: 'Template name and body are required' });
    }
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
        approval_status || 'approved',
        is_default ? 1 : 0,
        is_active === false ? 0 : 1,
      ]
    );
    const created = await db.get('SELECT * FROM whatsapp_templates WHERE id = ?', [resIns.lastInsertRowid]);
    res.status(201).json({ template: created });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.put('/templates/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = await db.get('SELECT * FROM whatsapp_templates WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Template not found' });

    const { name, meta_template_name, language_code, body, approval_status, is_default, is_active } = req.body || {};
    if (is_default) {
      await db.run('UPDATE whatsapp_templates SET is_default = 0');
    }

    const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await db.run(
      `UPDATE whatsapp_templates
       SET name = ?, meta_template_name = ?, language_code = ?, body = ?, approval_status = ?, is_default = ?, is_active = ?, updated_at = ?
       WHERE id = ?`,
      [
        (name ?? existing.name).trim(),
        (meta_template_name ?? existing.meta_template_name).trim(),
        (language_code ?? existing.language_code).trim(),
        (body ?? existing.body).trim(),
        approval_status ?? existing.approval_status,
        is_default === undefined ? existing.is_default : (is_default ? 1 : 0),
        is_active === undefined ? existing.is_active : (is_active ? 1 : 0),
        nowStr,
        id,
      ]
    );

    const updated = await db.get('SELECT * FROM whatsapp_templates WHERE id = ?', [id]);
    res.json({ template: updated });
  } catch (err) {
    res.status(400).json({ error: err.message });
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

// Logs
router.get('/logs', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { status } = req.query;
    let sql = `
      SELECT wl.*, en.enquiry_code, en.company_name, wt.name AS template_name, ex.name AS exhibition_name
      FROM whatsapp_logs wl
      JOIN enquiries en ON en.id = wl.enquiry_id
      JOIN exhibitions ex ON ex.id = en.exhibition_id
      LEFT JOIN whatsapp_templates wt ON wt.id = wl.template_id
      WHERE 1=1
    `;
    const params = [];
    if (status) {
      sql += ' AND wl.delivery_status = ?';
      params.push(status);
    }
    sql += ' ORDER BY wl.sent_at DESC, wl.id DESC';
    const logs = await db.query(sql, params);
    res.json({ logs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/logs/:id/status', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { status } = req.body || {};
    if (!['queued', 'sent', 'delivered', 'read', 'failed'].includes(status)) {
      return res.status(400).json({ error: 'Invalid delivery status' });
    }
    const ts = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await db.run(
      `UPDATE whatsapp_logs
       SET delivery_status = ?,
           delivered_at = CASE WHEN ? IN ('delivered', 'read') AND delivered_at IS NULL THEN ? ELSE delivered_at END,
           read_at = CASE WHEN ? = 'read' THEN ? ELSE read_at END
       WHERE id = ?`,
      [status, status, ts, status, ts, id]
    );
    const updated = await db.get('SELECT * FROM whatsapp_logs WHERE id = ?', [id]);
    res.json({ log: updated });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Settings
router.get('/settings', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await db.query('SELECT setting_key, setting_value FROM app_settings');
    const settings = {};
    for (const r of rows) settings[r.setting_key] = r.setting_value;
    res.json({ settings });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.put('/settings', requireAuth, requireAdmin, async (req, res) => {
  try {
    const allowed = ['company_name', 'whatsapp_mode', 'whatsapp_phone_number_id', 'whatsapp_auto_send'];
    const nowStr = new Date().toISOString().slice(0, 19).replace('T', ' ');
    for (const key of allowed) {
      if (req.body[key] !== undefined) {
        const val = String(req.body[key]);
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
    res.status(400).json({ error: err.message });
  }
});

module.exports = router;
