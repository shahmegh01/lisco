// The inbox API: conversation list and detail, messages, replies, notes, templates, assignment,
// status, labels, canned replies, notifications, file downloads and a live event stream.
// A salesperson only ever sees the conversations assigned to them; admins see all.
const express = require('express');
const multer = require('multer');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { logActivity } = require('../utils/activity');
const { InputError, text } = require('../utils/validate');
const inbox = require('../utils/inbox');
const whatsapp = require('../utils/whatsapp');
const outbox = require('../utils/outbox');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: outbox.MAX_FILE_BYTES, files: 10 } });

function fail(res, err) {
  if (err instanceof InputError || err instanceof inbox.InboxError || err instanceof whatsapp.WhatsAppError) {
    return res.status(err.status || 400).json({ error: err.message });
  }
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ error: 'A file is larger than 16 MB' });
  if (err && err.code === 'LIMIT_FILE_COUNT') return res.status(400).json({ error: 'Attach at most 10 files at a time' });
  if (outbox.channelError(err)) return res.status(err.status || 502).json({ error: err.message });
  console.error('[inbox]', err);
  return res.status(500).json({ error: 'Something went wrong' });
}

function uploadFiles(req, res, next) {
  upload.array('files', 10)(req, res, (err) => (err ? fail(res, err) : next()));
}

const STATUS_FILTERS = new Set(['open', 'pending', 'resolved', 'snoozed', 'all']);

// WHERE clause limiting a list to what this person may see, plus the tab they chose.
function scopeFor(user, tab) {
  if (user.role !== 'admin') return { sql: 'c.assignee_id = ?', params: [user.id] };
  if (tab === 'mine') return { sql: 'c.assignee_id = ?', params: [user.id] };
  if (tab === 'unassigned') return { sql: 'c.assignee_id IS NULL', params: [] };
  return { sql: '1 = 1', params: [] };
}

const UNREAD_SQL = `(SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.direction = 'in'
  AND m.id > COALESCE((SELECT r.last_read_message_id FROM conversation_reads r WHERE r.user_id = ? AND r.conversation_id = c.id), 0))`;

async function labelsFor(ids) {
  if (!ids.length) return new Map();
  const rows = await db.query(
    `SELECT cl.conversation_id, l.id, l.name, l.color FROM conversation_labels cl JOIN inbox_labels l ON l.id = cl.label_id
     WHERE cl.conversation_id IN (${ids.map(() => '?').join(', ')}) ORDER BY l.name`,
    ids
  );
  const map = new Map();
  for (const r of rows) {
    if (!map.has(Number(r.conversation_id))) map.set(Number(r.conversation_id), []);
    map.get(Number(r.conversation_id)).push({ id: Number(r.id), name: r.name, color: r.color });
  }
  return map;
}

function listItem(row, labels) {
  return {
    id: Number(row.id),
    channel: row.channel,
    contactName: row.contact_name || '',
    contactPhone: row.contact_phone || '',
    contactEmail: row.contact_email || '',
    companyName: row.company_name || '',
    enquiryId: row.enquiry_id ? Number(row.enquiry_id) : null,
    enquiryCode: row.enquiry_code || null,
    exhibitionName: row.exhibition_name || null,
    assignee: row.assignee_id ? { id: Number(row.assignee_id), name: row.assignee_name || '' } : null,
    status: row.status,
    snoozedUntil: inbox.toIso(row.snoozed_until),
    subject: row.subject || '',
    lastMessageAt: inbox.toIso(row.last_message_at || row.created_at),
    preview: row.last_message_preview || '',
    lastDirection: row.last_message_direction || '',
    unread: Number(row.unread || 0),
    labels: labels.get(Number(row.id)) || [],
    window: inbox.replyWindow(row),
  };
}

router.get('/conversations', requireAuth, async (req, res) => {
  try {
    const q = req.query || {};
    const tab = ['mine', 'unassigned', 'all'].includes(q.tab) ? q.tab : (req.user.role === 'admin' ? 'all' : 'mine');
    const status = STATUS_FILTERS.has(q.status) ? q.status : 'open';
    const scope = scopeFor(req.user, tab);
    const where = [scope.sql];
    const params = [...scope.params];
    if (status !== 'all') {
      where.push('c.status = ?');
      params.push(status);
    }
    if (['whatsapp', 'email'].includes(q.channel)) {
      where.push('c.channel = ?');
      params.push(q.channel);
    }
    if (q.label && Number(q.label) > 0) {
      where.push('EXISTS (SELECT 1 FROM conversation_labels cl WHERE cl.conversation_id = c.id AND cl.label_id = ?)');
      params.push(Number(q.label));
    }
    if (q.exhibition === 'none') {
      where.push('(c.enquiry_id IS NULL OR en.exhibition_id IS NULL)');
    } else if (Number(q.exhibition) > 0) {
      where.push('en.exhibition_id = ?');
      params.push(Number(q.exhibition));
    }
    if (q.unread === '1') {
      where.push(`${UNREAD_SQL} > 0`);
      params.push(req.user.id);
    }
    if (q.q) {
      const term = `%${String(q.q).trim().slice(0, 80).toLowerCase()}%`;
      const digits = String(q.q).replace(/\D/g, '');
      const phoneTerm = digits.length >= 3 ? `%${digits}%` : term;
      where.push(`(LOWER(c.contact_name) LIKE ? OR c.contact_phone LIKE ? OR LOWER(c.contact_email) LIKE ? OR LOWER(c.subject) LIKE ?
        OR LOWER(COALESCE(en.company_name, '')) LIKE ? OR LOWER(COALESCE(en.enquiry_code, '')) LIKE ?
        OR EXISTS (SELECT 1 FROM messages mq WHERE mq.conversation_id = c.id AND LOWER(COALESCE(mq.body, '')) LIKE ?))`);
      params.push(term, phoneTerm, term, term, term, term, term);
    }
    const limit = Math.min(100, Math.max(1, Number(q.limit) || 40));
    const offset = Math.max(0, Number(q.offset) || 0);
    const rows = await db.query(
      `SELECT c.*, u.name AS assignee_name, en.enquiry_code, en.company_name, ex.name AS exhibition_name, ${UNREAD_SQL} AS unread
       FROM conversations c
       LEFT JOIN users u ON u.id = c.assignee_id
       LEFT JOIN enquiries en ON en.id = c.enquiry_id
       LEFT JOIN exhibitions ex ON ex.id = en.exhibition_id
       WHERE ${where.join(' AND ')}
       ORDER BY COALESCE(c.last_message_at, c.created_at) DESC, c.id DESC
       LIMIT ${limit + 1} OFFSET ${offset}`,
      [req.user.id, ...params]
    );
    const page = rows.slice(0, limit);
    const labels = await labelsFor(page.map((r) => Number(r.id)));
    res.json({ conversations: page.map((r) => listItem(r, labels)), hasMore: rows.length > limit, tab, status });
  } catch (err) {
    fail(res, err);
  }
});

// Badge numbers: unread conversations per channel, open counts per tab, unread notifications.
router.get('/summary', requireAuth, async (req, res) => {
  try {
    const u = req.user;
    const mineScope = scopeFor(u, 'mine');
    const allScope = scopeFor(u, 'all');
    const unread = await db.query(
      `SELECT c.channel, COUNT(*) AS n FROM conversations c WHERE ${allScope.sql} AND ${UNREAD_SQL} > 0 GROUP BY c.channel`,
      [...allScope.params, u.id]
    );
    const byChannel = { whatsapp: 0, email: 0 };
    for (const r of unread) byChannel[r.channel] = Number(r.n);
    const count = async (scope) => Number((await db.get(`SELECT COUNT(*) AS n FROM conversations c WHERE ${scope.sql} AND c.status = 'open'`, scope.params))?.n || 0);
    const notif = await db.get('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL', [u.id]);
    res.json({
      unread: byChannel.whatsapp + byChannel.email,
      unreadByChannel: byChannel,
      open: {
        mine: await count(mineScope),
        unassigned: u.role === 'admin' ? await count(scopeFor(u, 'unassigned')) : 0,
        all: await count(allScope),
      },
      notifications: Number(notif?.n || 0),
    });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/conversations/:id', requireAuth, async (req, res) => {
  try {
    const conv = await inbox.conversationFor(req.user, req.params.id);
    const row = await db.get(
      `SELECT c.*, u.name AS assignee_name, ${UNREAD_SQL} AS unread FROM conversations c LEFT JOIN users u ON u.id = c.assignee_id WHERE c.id = ?`,
      [req.user.id, conv.id]
    );
    const labels = await labelsFor([conv.id]);
    const item = listItem(row, labels);

    let enquiry = null;
    if (conv.enquiry_id) {
      const en = await db.get(
        `SELECT en.id, en.enquiry_code, en.contact_name, en.company_name, en.designation, en.mobile, en.whatsapp_number, en.email,
                en.website, en.city, en.state, en.country, en.notes, en.status, en.created_at, en.salesperson_id,
                u.name AS salesperson_name, ex.name AS exhibition_name
         FROM enquiries en JOIN users u ON u.id = en.salesperson_id JOIN exhibitions ex ON ex.id = en.exhibition_id WHERE en.id = ?`,
        [conv.enquiry_id]
      );
      if (en) {
        const products = await db.query(
          `SELECT COALESCE(NULLIF(ep.product_name, ''), p.name) AS name, ep.quantity FROM enquiry_products ep
           LEFT JOIN products p ON p.id = ep.product_id WHERE ep.enquiry_id = ? ORDER BY ep.id`,
          [en.id]
        );
        enquiry = { ...en, createdAt: inbox.toIso(en.created_at), products: products.map((p) => p.name).filter(Boolean) };
      }
    }

    // The visitor's other conversations this person may open (other channel, older enquiries).
    const others = await db.query(
      `SELECT c.id, c.channel, c.status, c.last_message_at, c.created_at, c.assignee_id, c.last_message_preview FROM conversations c
       WHERE c.id <> ? AND ((c.contact_phone <> '' AND c.contact_phone = ?) OR (c.contact_email <> '' AND c.contact_email = ?)
         OR (c.enquiry_id IS NOT NULL AND c.enquiry_id = ?))
       ORDER BY COALESCE(c.last_message_at, c.created_at) DESC, c.id DESC LIMIT 20`,
      [conv.id, conv.contact_phone || '-', conv.contact_email || '-', conv.enquiry_id || -1]
    );
    const previous = others.filter((o) => inbox.canSee(req.user, o)).map((o) => ({
      id: Number(o.id), channel: o.channel, status: o.status, lastMessageAt: inbox.toIso(o.last_message_at || o.created_at), preview: o.last_message_preview || '',
    }));

    const team = req.user.role === 'admin'
      ? (await db.query('SELECT id, name, role FROM users WHERE is_active = 1 ORDER BY role, name, id')).map((t) => ({ id: Number(t.id), name: t.name, role: t.role }))
      : [];
    const documents = conv.enquiry_id
      ? (await db.query('SELECT id, doc_type, doc_number, status, grand_total FROM sales_documents WHERE enquiry_id = ? ORDER BY id DESC LIMIT 10', [conv.enquiry_id]))
      : [];
    res.json({ conversation: item, enquiry, previous, team, documents });
  } catch (err) {
    fail(res, err);
  }
});

async function messagePayload(rows) {
  if (!rows.length) return [];
  const ids = rows.map((r) => Number(r.id));
  const atts = await db.query(
    `SELECT id, message_id, file_name, mime, size FROM message_attachments WHERE message_id IN (${ids.map(() => '?').join(', ')}) ORDER BY id`,
    ids
  );
  const byMsg = new Map();
  for (const a of atts) {
    if (!byMsg.has(Number(a.message_id))) byMsg.set(Number(a.message_id), []);
    byMsg.get(Number(a.message_id)).push({ id: Number(a.id), fileName: a.file_name, mime: a.mime, size: Number(a.size) });
  }
  return rows.map((m) => ({
    id: Number(m.id),
    direction: m.direction,
    private: Boolean(Number(m.is_private)),
    kind: m.kind,
    body: m.body || '',
    subject: m.subject || '',
    templateName: m.template_name || '',
    status: m.status,
    error: m.error || '',
    sender: m.sender_user_id ? { id: Number(m.sender_user_id), name: m.sender_name || '' } : null,
    createdAt: inbox.toIso(m.created_at),
    attachments: byMsg.get(Number(m.id)) || [],
  }));
}

router.get('/conversations/:id/messages', requireAuth, async (req, res) => {
  try {
    const conv = await inbox.conversationFor(req.user, req.params.id);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 60));
    const before = Number(req.query.before) || 0;
    const after = Number(req.query.after) || 0;
    const where = ['m.conversation_id = ?'];
    const params = [conv.id];
    if (before) { where.push('m.id < ?'); params.push(before); }
    if (after) { where.push('m.id > ?'); params.push(after); }
    const rows = await db.query(
      `SELECT m.*, u.name AS sender_name FROM messages m LEFT JOIN users u ON u.id = m.sender_user_id
       WHERE ${where.join(' AND ')} ORDER BY m.id ${after ? 'ASC' : 'DESC'} LIMIT ${limit + 1}`,
      params
    );
    const page = rows.slice(0, limit);
    if (!after) page.reverse();
    res.json({ messages: await messagePayload(page), hasMore: rows.length > limit });
  } catch (err) {
    fail(res, err);
  }
});

// A reply (text and/or files), or a private note when `private` is true.
router.post('/conversations/:id/messages', requireAuth, uploadFiles, async (req, res) => {
  try {
    const conv = await inbox.conversationFor(req.user, req.params.id);
    const b = req.body || {};
    const body = text(b.text, 'Message', { max: 8000 });
    const isPrivate = b.private === true || b.private === 'true';
    const files = (req.files || []).map((f) => ({ buffer: f.buffer, mime: f.mimetype || 'application/octet-stream', fileName: f.originalname || 'file' }));
    let ids;
    if (isPrivate) {
      if (files.length) throw new InputError('Notes cannot carry files');
      ids = [await outbox.addNote(req.user, conv, body)];
    } else {
      ids = await outbox.sendReply(req.user, conv, { text: body, files, subject: text(b.subject, 'Subject', { max: 300 }) });
    }
    const rows = await db.query(
      `SELECT m.*, u.name AS sender_name FROM messages m LEFT JOIN users u ON u.id = m.sender_user_id WHERE m.id IN (${ids.map(() => '?').join(', ')}) ORDER BY m.id`,
      ids
    );
    const messages = await messagePayload(rows);
    const failed = messages.find((m) => m.status === 'failed');
    res.status(failed ? 502 : 201).json({ messages, error: failed ? failed.error : undefined });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/conversations/:id/template', requireAuth, async (req, res) => {
  try {
    const conv = await inbox.conversationFor(req.user, req.params.id);
    const b = req.body || {};
    const name = text(b.name, 'Template', { max: 512, required: true });
    const language = text(b.language, 'Language', { max: 20 }) || 'en';
    const params = Array.isArray(b.params) ? b.params.slice(0, 10).map((p) => text(p, 'Template value', { max: 1024 })) : [];
    const result = await outbox.sendTemplate(req.user, conv, { name, language, params });
    const rows = await db.query('SELECT m.*, u.name AS sender_name FROM messages m LEFT JOIN users u ON u.id = m.sender_user_id WHERE m.id = ?', [result.id]);
    res.status(result.sent ? 201 : 502).json({ messages: await messagePayload(rows), error: result.error });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/conversations/:id/read', requireAuth, async (req, res) => {
  try {
    const conv = await inbox.conversationFor(req.user, req.params.id);
    await inbox.markRead(req.user.id, conv.id);
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

// Status (open, pending, resolved, snoozed), labels and — for admins — the assignee.
router.patch('/conversations/:id', requireAuth, async (req, res) => {
  try {
    let conv = await inbox.conversationFor(req.user, req.params.id);
    const b = req.body || {};
    if (b.assigneeId !== undefined) {
      if (req.user.role !== 'admin') throw new InputError('Only an admin can reassign conversations', 403);
      const before = conv.assignee_id;
      conv = await inbox.assign(conv, b.assigneeId, req.user);
      await logActivity({ actorUserId: req.user.id, entityType: 'conversation', entityId: conv.id, action: 'conversation.assign', details: { from: before, to: conv.assignee_id }, ipAddress: req.ip || '' });
    }
    if (b.status !== undefined) conv = await inbox.setStatus(conv, String(b.status), b.snoozedUntil);
    if (b.labelIds !== undefined) {
      if (!Array.isArray(b.labelIds)) throw new InputError('Labels must be a list');
      await inbox.setLabels(conv, b.labelIds);
    }
    res.json({ ok: true, status: conv.status, assigneeId: conv.assignee_id ? Number(conv.assignee_id) : null });
  } catch (err) {
    fail(res, err);
  }
});

// Visitors an admin can start a chat with ("New chat"): enquiries matching the search, newest
// first, with the conversation already open with them on the chosen channel, if any.
router.get('/contacts', requireAuth, requireAdmin, async (req, res) => {
  try {
    const channel = req.query.channel === 'email' ? 'email' : 'whatsapp';
    const raw = String(req.query.q || '').trim().slice(0, 80);
    const where = [];
    const params = [];
    if (raw) {
      const term = `%${raw.toLowerCase()}%`;
      const digits = raw.replace(/\D/g, '');
      const phoneTerm = digits.length >= 3 ? `%${digits}%` : term;
      where.push(`(LOWER(COALESCE(e.contact_name, '')) LIKE ? OR LOWER(COALESCE(e.company_name, '')) LIKE ?
        OR LOWER(COALESCE(e.email, '')) LIKE ? OR COALESCE(e.mobile, '') LIKE ? OR COALESCE(e.whatsapp_number, '') LIKE ?
        OR LOWER(COALESCE(e.enquiry_code, '')) LIKE ?)`);
      params.push(term, term, term, phoneTerm, phoneTerm, term);
    }
    const rows = await db.query(
      `SELECT e.id, e.enquiry_code, e.contact_name, e.company_name, e.mobile, e.whatsapp_number, e.email, ex.name AS exhibition_name
       FROM enquiries e LEFT JOIN exhibitions ex ON ex.id = e.exhibition_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY e.id DESC LIMIT 8`,
      params
    );
    const contacts = [];
    for (const r of rows) {
      const phone = inbox.normalizePhone(r.whatsapp_number || r.mobile);
      const email = inbox.normalizeEmail(r.email);
      const conv = await db.get('SELECT id FROM conversations WHERE enquiry_id = ? AND channel = ? ORDER BY id LIMIT 1', [r.id, channel]);
      contacts.push({
        enquiryId: Number(r.id),
        code: r.enquiry_code || '',
        name: r.contact_name || r.company_name || 'Visitor',
        company: r.contact_name ? (r.company_name || '') : '',
        phone,
        email,
        exhibition: r.exhibition_name || '',
        reachable: channel === 'email' ? Boolean(email) : Boolean(phone),
        conversationId: conv ? Number(conv.id) : null,
      });
    }
    res.json({ contacts });
  } catch (err) {
    fail(res, err);
  }
});

// Starts (or reopens) a chat. With an enquiry: "Chat" on an enquiry, or "New chat" picking a visitor.
// Without one (admins only): a new email address or WhatsApp number typed into "New chat"; it joins
// the conversation that already exists with that address or number, or the enquiry that has it.
router.post('/conversations', requireAuth, async (req, res) => {
  try {
    const b = req.body || {};
    const channel = b.channel === 'email' ? 'email' : 'whatsapp';
    if (b.enquiryId === undefined || b.enquiryId === null || b.enquiryId === '') {
      if (req.user.role !== 'admin') throw new InputError('Choose an enquiry');
      const key = channel === 'email' ? inbox.normalizeEmail(b.email) : inbox.normalizePhone(b.phone);
      if (!key) throw new InputError(channel === 'email' ? 'Enter a valid email address.' : 'Enter a valid WhatsApp number, with the country code.');
      const col = channel === 'email' ? 'contact_email' : 'contact_phone';
      let conv = await db.get(
        `SELECT * FROM conversations WHERE channel = ? AND ${col} = ? ORDER BY COALESCE(last_message_at, created_at) DESC, id DESC LIMIT 1`,
        [channel, key]
      );
      let created = false;
      if (!conv) {
        const enquiries = await db.query('SELECT id, mobile, whatsapp_number, email FROM enquiries ORDER BY id DESC LIMIT 5000');
        const match = enquiries.find((en) => (channel === 'email'
          ? inbox.normalizeEmail(en.email) === key
          : inbox.normalizePhone(en.whatsapp_number || en.mobile) === key || inbox.normalizePhone(en.mobile) === key));
        if (match) conv = await inbox.conversationForEnquiry(match.id, channel);
        else {
          conv = await inbox.createConversation({
            channel,
            name: text(b.name, 'Name', { max: 200 }),
            phone: channel === 'whatsapp' ? key : '',
            email: channel === 'email' ? key : '',
            assigneeId: req.user.id,
          });
          created = true;
          await logActivity({ actorUserId: req.user.id, entityType: 'conversation', entityId: conv.id, action: 'conversation.start', details: { channel }, ipAddress: req.ip || '' });
        }
      }
      return res.json({ id: Number(conv.id), created });
    }
    const enquiryId = Number(b.enquiryId);
    if (!Number.isInteger(enquiryId) || enquiryId <= 0) throw new InputError('Choose an enquiry');
    const en = await db.get('SELECT id, salesperson_id FROM enquiries WHERE id = ?', [enquiryId]);
    if (!en || (req.user.role !== 'admin' && Number(en.salesperson_id) !== Number(req.user.id))) throw new InputError('Enquiry not found', 404);
    let conv = await inbox.conversationForEnquiry(enquiryId, channel);
    if (!inbox.canSee(req.user, conv)) {
      // The visitor's conversation was handed to someone else; their salesperson cannot open it.
      throw new InputError('This conversation is assigned to someone else. Ask an admin.', 403);
    }
    conv = await inbox.getConversation(conv.id);
    res.json({ id: Number(conv.id) });
  } catch (err) {
    fail(res, err);
  }
});

// Files of a message, only for people who can see its conversation.
router.get('/attachments/:id', requireAuth, async (req, res) => {
  try {
    const att = await db.get(
      'SELECT a.*, m.conversation_id FROM message_attachments a JOIN messages m ON m.id = a.message_id WHERE a.id = ?',
      [Number(req.params.id)]
    );
    if (!att) return res.status(404).json({ error: 'File not found' });
    await inbox.conversationFor(req.user, att.conversation_id);
    const inline = /^(image\/(jpeg|png|webp|gif)|application\/pdf|audio\/|video\/)/.test(att.mime) && req.query.download !== '1';
    res.setHeader('Content-Type', att.mime);
    res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename="${encodeURIComponent(att.file_name)}"`);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox");
    res.sendFile(inbox.filePath(att.storage_path), (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: 'File is missing' });
    });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/templates', requireAuth, async (req, res) => {
  try {
    res.json({ templates: await whatsapp.listTemplates({ approvedOnly: req.query.all !== '1' || req.user.role !== 'admin' }) });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/team', requireAuth, requireAdmin, async (req, res) => {
  try {
    const rows = await db.query('SELECT id, name, username, role FROM users WHERE is_active = 1 ORDER BY role, name, id');
    res.json({ team: rows.map((r) => ({ id: Number(r.id), name: r.name, username: r.username, role: r.role })) });
  } catch (err) {
    fail(res, err);
  }
});

// People a note can @mention in this conversation (they must be able to open it).
router.get('/conversations/:id/mentionable', requireAuth, async (req, res) => {
  try {
    const conv = await inbox.conversationFor(req.user, req.params.id);
    const rows = await db.query('SELECT id, name, username, role FROM users WHERE is_active = 1 ORDER BY name, id');
    res.json({ people: rows.filter((u) => inbox.canSee(u, conv) && Number(u.id) !== Number(req.user.id)).map((u) => ({ name: u.name, username: u.username })) });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// Canned replies and labels: everyone uses them, admins manage them.
// ---------------------------------------------------------------------------

router.get('/canned', requireAuth, async (req, res) => {
  try {
    const rows = await db.query('SELECT id, short_code, content FROM canned_responses ORDER BY short_code');
    res.json({ canned: rows.map((r) => ({ id: Number(r.id), shortCode: r.short_code, content: r.content })) });
  } catch (err) {
    fail(res, err);
  }
});

function readCanned(b) {
  const shortCode = text(b.shortCode, 'Short code', { max: 40, required: true }).toLowerCase().replace(/^\//, '');
  if (!/^[a-z0-9_-]+$/.test(shortCode)) throw new InputError('Short code: letters, numbers, - and _ only');
  return { shortCode, content: text(b.content, 'Reply text', { max: 4000, required: true }) };
}

function isUnique(err) {
  return /unique|duplicate/i.test(String(err && (err.message || err.code)));
}

router.post('/canned', requireAuth, requireAdmin, async (req, res) => {
  try {
    const c = readCanned(req.body || {});
    await db.run('INSERT INTO canned_responses (short_code, content, created_by) VALUES (?, ?, ?)', [c.shortCode, c.content, req.user.id]);
    res.status(201).json({ ok: true });
  } catch (err) {
    if (isUnique(err)) return res.status(409).json({ error: 'That short code is already used' });
    fail(res, err);
  }
});

router.put('/canned/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const c = readCanned(req.body || {});
    const r = await db.run('UPDATE canned_responses SET short_code = ?, content = ?, updated_at = ? WHERE id = ?', [c.shortCode, c.content, inbox.nowStr(), Number(req.params.id)]);
    if (!r.changes) return res.status(404).json({ error: 'Canned reply not found' });
    res.json({ ok: true });
  } catch (err) {
    if (isUnique(err)) return res.status(409).json({ error: 'That short code is already used' });
    fail(res, err);
  }
});

router.delete('/canned/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    await db.run('DELETE FROM canned_responses WHERE id = ?', [Number(req.params.id)]);
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/labels', requireAuth, async (req, res) => {
  try {
    const rows = await db.query(
      `SELECT l.id, l.name, l.color, (SELECT COUNT(*) FROM conversation_labels cl WHERE cl.label_id = l.id) AS used FROM inbox_labels l ORDER BY l.name`
    );
    res.json({ labels: rows.map((r) => ({ id: Number(r.id), name: r.name, color: r.color, used: Number(r.used) })) });
  } catch (err) {
    fail(res, err);
  }
});

function readLabel(b) {
  const name = text(b.name, 'Label name', { max: 40, required: true }).toLowerCase().replace(/\s+/g, '-');
  if (!/^[a-z0-9_-]+$/.test(name)) throw new InputError('Label name: letters, numbers, - and _ only');
  const color = text(b.color, 'Colour', { max: 16 }) || '#6B675F';
  if (!/^#[0-9a-f]{6}$/i.test(color)) throw new InputError('Colour must look like #B3261E');
  return { name, color };
}

router.post('/labels', requireAuth, requireAdmin, async (req, res) => {
  try {
    const l = readLabel(req.body || {});
    await db.run('INSERT INTO inbox_labels (name, color) VALUES (?, ?)', [l.name, l.color]);
    res.status(201).json({ ok: true });
  } catch (err) {
    if (isUnique(err)) return res.status(409).json({ error: 'That label already exists' });
    fail(res, err);
  }
});

router.put('/labels/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const l = readLabel(req.body || {});
    const r = await db.run('UPDATE inbox_labels SET name = ?, color = ? WHERE id = ?', [l.name, l.color, Number(req.params.id)]);
    if (!r.changes) return res.status(404).json({ error: 'Label not found' });
    res.json({ ok: true });
  } catch (err) {
    if (isUnique(err)) return res.status(409).json({ error: 'That label already exists' });
    fail(res, err);
  }
});

router.delete('/labels/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    await db.run('DELETE FROM conversation_labels WHERE label_id = ?', [Number(req.params.id)]);
    await db.run('DELETE FROM inbox_labels WHERE id = ?', [Number(req.params.id)]);
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

router.get('/notifications', requireAuth, async (req, res) => {
  try {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
    const where = ['n.user_id = ?'];
    if (req.query.unread === '1') where.push('n.read_at IS NULL');
    const rows = await db.query(
      `SELECT n.*, c.channel FROM notifications n LEFT JOIN conversations c ON c.id = n.conversation_id
       WHERE ${where.join(' AND ')} ORDER BY n.id DESC LIMIT ${limit}`,
      [req.user.id]
    );
    const unread = await db.get('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL', [req.user.id]);
    res.json({
      notifications: rows.map((r) => ({
        id: Number(r.id), type: r.type, body: r.body, conversationId: r.conversation_id ? Number(r.conversation_id) : null,
        channel: r.channel || null, link: r.link || '', read: Boolean(r.read_at), createdAt: inbox.toIso(r.created_at),
      })),
      unread: Number(unread?.n || 0),
    });
  } catch (err) {
    fail(res, err);
  }
});

router.post('/notifications/read', requireAuth, async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter((n) => n > 0).slice(0, 500) : [];
    if (ids.length) {
      await db.run(`UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND id IN (${ids.map(() => '?').join(', ')})`, [inbox.nowStr(), req.user.id, ...ids]);
    } else {
      await db.run('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', [inbox.nowStr(), req.user.id]);
    }
    inbox.bus.emit('event', { type: 'read', userId: Number(req.user.id) });
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// Live updates (Server-Sent Events over a normal authenticated request)
// ---------------------------------------------------------------------------

function visibleTo(user, event) {
  if (event.userId !== undefined) return Number(event.userId) === Number(user.id);
  if (user.role === 'admin') return true;
  return Number(event.assigneeId) === Number(user.id) || Number(event.previousAssigneeId) === Number(user.id);
}

router.get('/stream', requireAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();
  res.write('event: ready\ndata: {}\n\n');
  const user = req.user;
  const onEvent = (event) => {
    if (!visibleTo(user, event)) return;
    res.write(`event: inbox\ndata: ${JSON.stringify(event)}\n\n`);
  };
  inbox.bus.on('event', onEvent);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => {
    clearInterval(ping);
    inbox.bus.off('event', onEvent);
  });
});

module.exports = router;
