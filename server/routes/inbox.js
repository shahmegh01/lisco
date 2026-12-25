// The inbox API: conversation list and detail, messages, replies, notes, templates, assignment,
// status, labels, canned replies, notifications, file downloads and a live event stream.
// A salesperson only ever sees the conversations assigned to them; admins see all.
const express = require('express');
const multer = require('multer');
const db = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { logActivity } = require('../utils/activity');
const { InputError, text, queryString, safeId } = require('../utils/validate');
const { phoneDigitsSql, phoneSearchDigits, likeContains } = require('../utils/phoneSearch');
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
     WHERE cl.conversation_id IN (${ids.map(() => '?').join(', ')}) ORDER BY LOWER(l.name), l.id`,
    ids
  );
  const map = new Map();
  for (const r of rows) {
    if (!map.has(Number(r.conversation_id))) map.set(Number(r.conversation_id), []);
    map.get(Number(r.conversation_id)).push({ id: Number(r.id), name: r.name, color: r.color });
  }
  return map;
}

// Who wrote each conversation's latest message (private notes aside): a team member, nobody (an
// automatic message such as a welcome) or the visitor. One query for a whole page of conversations.
async function lastAuthorsFor(ids) {
  if (!ids.length) return new Map();
  const rows = await db.query(
    `SELECT m.conversation_id, m.direction, m.sender_user_id, m.status, u.name AS sender_name
     FROM messages m LEFT JOIN users u ON u.id = m.sender_user_id
     WHERE m.id IN (SELECT MAX(m2.id) FROM messages m2
                    WHERE m2.conversation_id IN (${ids.map(() => '?').join(', ')}) AND m2.is_private = 0
                    GROUP BY m2.conversation_id)`,
    ids
  );
  return new Map(rows.map((r) => [Number(r.conversation_id), r]));
}

function listItem(row, labels, authors = new Map()) {
  const last = authors.get(Number(row.id)) || null;
  const out = Boolean(last && last.direction === 'out');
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
    // The latest message's author, so a list can say "You:" only for your own words.
    lastAuthorId: out && last.sender_user_id ? Number(last.sender_user_id) : null,
    lastAuthorName: out && last.sender_user_id ? (last.sender_name || null) : null,
    lastAuto: Boolean(out && !last.sender_user_id),
    lastFailed: Boolean(last && last.status === 'failed'),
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
    // Admins can narrow the list to one team member's chats, or to chats nobody owns. A
    // salesperson's list is always their own chats, so the filter doesn't apply to them.
    let assignee = null;
    if (req.user.role === 'admin' && q.assignee !== undefined && q.assignee !== '') {
      if (q.assignee === 'none') {
        assignee = 'none';
        where.push('c.assignee_id IS NULL');
      } else {
        const aid = safeId(q.assignee);
        const person = aid ? await db.get('SELECT id FROM users WHERE id = ?', [aid]) : null;
        if (!person) throw new InputError('Choose a team member from the list, or "Unassigned"');
        assignee = aid;
        where.push('c.assignee_id = ?');
        params.push(aid);
      }
    }
    const labelId = safeId(q.label);
    if (labelId) {
      where.push('EXISTS (SELECT 1 FROM conversation_labels cl WHERE cl.conversation_id = c.id AND cl.label_id = ?)');
      params.push(labelId);
    }
    const exhibitionId = safeId(q.exhibition);
    if (q.exhibition === 'none') {
      where.push('(c.enquiry_id IS NULL OR en.exhibition_id IS NULL)');
    } else if (exhibitionId) {
      where.push('en.exhibition_id = ?');
      params.push(exhibitionId);
    }
    if (q.unread === '1') {
      where.push(`${UNREAD_SQL} > 0`);
      params.push(req.user.id);
    }
    const search = queryString(q.q).trim().slice(0, 80);
    if (search) {
      // A search box is not a pattern box: % and _ (and the escape character !) match themselves.
      const term = likeContains(search.toLowerCase());
      const digits = search.replace(/\D/g, '');
      // Chat numbers are kept as digits with the country code: "+91 98765 43210" and "098765 43210"
      // both look for the last ten.
      const phoneTerm = digits.length >= 3 ? `%${digits.length > 10 ? digits.slice(-10) : digits}%` : term;
      where.push(`(LOWER(c.contact_name) LIKE ? ESCAPE '!' OR c.contact_phone LIKE ? ESCAPE '!' OR LOWER(c.contact_email) LIKE ? ESCAPE '!'
        OR LOWER(c.subject) LIKE ? ESCAPE '!' OR LOWER(COALESCE(en.company_name, '')) LIKE ? ESCAPE '!'
        OR LOWER(COALESCE(en.enquiry_code, '')) LIKE ? ESCAPE '!'
        OR EXISTS (SELECT 1 FROM messages mq WHERE mq.conversation_id = c.id AND LOWER(COALESCE(mq.body, '')) LIKE ? ESCAPE '!'))`);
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
    const ids = page.map((r) => Number(r.id));
    const labels = await labelsFor(ids);
    const authors = await lastAuthorsFor(ids);
    res.json({ conversations: page.map((r) => listItem(r, labels, authors)), hasMore: rows.length > limit, tab, status, assignee });
  } catch (err) {
    fail(res, err);
  }
});

// Badge numbers: unread conversations per channel, open counts per tab (both channels together,
// and per channel for the WhatsApp and Email pages), unread notifications.
router.get('/summary', requireAuth, async (req, res) => {
  try {
    const u = req.user;
    const isAdmin = u.role === 'admin';
    const allScope = scopeFor(u, 'all');
    const unread = await db.query(
      `SELECT c.channel, COUNT(*) AS n FROM conversations c WHERE ${allScope.sql} AND ${UNREAD_SQL} > 0 GROUP BY c.channel`,
      [...allScope.params, u.id]
    );
    const byChannel = { whatsapp: 0, email: 0 };
    for (const r of unread) byChannel[r.channel] = Number(r.n);
    // Open conversations this person can see, per channel: theirs, nobody's (admins only) and all.
    const openRows = await db.query(
      `SELECT c.channel,
              SUM(CASE WHEN c.assignee_id = ? THEN 1 ELSE 0 END) AS mine,
              SUM(CASE WHEN c.assignee_id IS NULL THEN 1 ELSE 0 END) AS unassigned,
              COUNT(*) AS total
       FROM conversations c WHERE ${allScope.sql} AND c.status = 'open' GROUP BY c.channel`,
      [u.id, ...allScope.params]
    );
    const tally = (rows) => ({
      mine: rows.reduce((n, r) => n + Number(r.mine || 0), 0),
      unassigned: isAdmin ? rows.reduce((n, r) => n + Number(r.unassigned || 0), 0) : 0,
      all: rows.reduce((n, r) => n + Number(r.total || 0), 0),
    });
    const notifications = await inbox.unreadNotificationCount(u); // the bell's number, as its list
    res.json({
      unread: byChannel.whatsapp + byChannel.email,
      unreadByChannel: byChannel,
      open: tally(openRows),
      openByChannel: {
        whatsapp: tally(openRows.filter((r) => r.channel === 'whatsapp')),
        email: tally(openRows.filter((r) => r.channel === 'email')),
      },
      notifications,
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
    const item = listItem(row, labels, await lastAuthorsFor([Number(conv.id)]));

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
      // % and _ typed in the search match themselves (see likeContains).
      const term = likeContains(raw.toLowerCase());
      const digits = phoneSearchDigits(raw, 3);
      const phoneTerm = digits ? `%${digits}%` : term;
      where.push(`(LOWER(COALESCE(e.contact_name, '')) LIKE ? ESCAPE '!' OR LOWER(COALESCE(e.company_name, '')) LIKE ? ESCAPE '!'
        OR LOWER(COALESCE(e.email, '')) LIKE ? ESCAPE '!' OR ${phoneDigitsSql('e.mobile')} LIKE ? ESCAPE '!'
        OR ${phoneDigitsSql('e.whatsapp_number')} LIKE ? ESCAPE '!' OR LOWER(COALESCE(e.enquiry_code, '')) LIKE ? ESCAPE '!')`);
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
    const enquiryId = safeId(b.enquiryId);
    if (!enquiryId) throw new InputError('Choose an enquiry');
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
    const attId = safeId(req.params.id);
    const att = attId ? await db.get(
      'SELECT a.*, m.conversation_id FROM message_attachments a JOIN messages m ON m.id = a.message_id WHERE a.id = ?',
      [attId]
    ) : null;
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
      `SELECT l.id, l.name, l.color, (SELECT COUNT(*) FROM conversation_labels cl WHERE cl.label_id = l.id) AS used FROM inbox_labels l ORDER BY LOWER(l.name), l.id`
    );
    res.json({ labels: rows.map((r) => ({ id: Number(r.id), name: r.name, color: r.color, used: Number(r.used) })) });
  } catch (err) {
    fail(res, err);
  }
});

// A label keeps its name as typed ("Site Visit"). Names that differ only in capitals or in spaces
// versus dashes are the same label: "site visit" and "site-visit" are "Site Visit" again. Accents
// and vowel signs typed as separate marks count the same as the joined letter, and the invisible
// joiners some Indian spellings use (ZWJ, ZWNJ) don't make a different label.
const labelKey = (name) => String(name || '').normalize('NFC').replace(/[\u200C\u200D]/g, '').trim().toLowerCase().replace(/\s+/g, '-');

// Letters may carry marks: the vowel signs and viramas of Hindi or Gujarati ("हॉट लीड"), or accents
// typed separately. A mark must follow a letter or number, and the invisible joiners ZWJ/ZWNJ may
// only sit inside a word (as in "र्‍या"). Other invisible characters, enclosing marks (keycaps),
// emoji and symbols are refused, and a name still needs a letter or a number.
const LABEL_NAME = /^(?:[\p{L}\p{N}](?:[\p{Mn}\p{Mc}]|[\u200C\u200D](?=[\p{L}\p{Mn}\p{Mc}]))*|[ _-])+$/u;
function readLabel(b) {
  const typed = typeof b.name === 'string' ? b.name.normalize('NFC') : b.name;
  const name = text(typed, 'Label name', { max: 40, required: true }).replace(/\s+/g, ' ');
  if (!LABEL_NAME.test(name) || !/[\p{L}\p{N}]/u.test(name) || /\p{Default_Ignorable_Code_Point}/u.test(name.replace(/[\u200C\u200D]/g, ''))) {
    throw new InputError('A label name can only have letters, numbers, spaces, - and _');
  }
  const color = text(b.color, 'Colour', { max: 16 }) || '#6B675F';
  if (!/^#[0-9a-f]{6}$/i.test(color)) throw new InputError('Colour must look like #B3261E');
  return { name, color };
}

// Saves a new label (id null) or renames/recolours one; refuses a name another label already has.
// The check and the save happen in one transaction, so two admins can't add the same name at once.
// Returns false when the label to change doesn't exist.
function saveLabel(l, id = null) {
  return db.transaction(async () => {
    const all = await db.query('SELECT id, name FROM inbox_labels');
    if (id && !all.some((r) => Number(r.id) === id)) return false;
    if (all.some((r) => Number(r.id) !== id && labelKey(r.name) === labelKey(l.name))) throw new InputError('That label already exists', 409);
    if (id) await db.run('UPDATE inbox_labels SET name = ?, color = ? WHERE id = ?', [l.name, l.color, id]);
    else await db.run('INSERT INTO inbox_labels (name, color) VALUES (?, ?)', [l.name, l.color]);
    return true;
  });
}

router.post('/labels', requireAuth, requireAdmin, async (req, res) => {
  try {
    await saveLabel(readLabel(req.body || {}));
    res.status(201).json({ ok: true });
  } catch (err) {
    if (isUnique(err)) return res.status(409).json({ error: 'That label already exists' });
    fail(res, err);
  }
});

router.put('/labels/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = safeId(req.params.id);
    const l = readLabel(req.body || {});
    if (!id || !(await saveLabel(l, id))) return res.status(404).json({ error: 'Label not found' });
    res.json({ ok: true });
  } catch (err) {
    if (isUnique(err)) return res.status(409).json({ error: 'That label already exists' });
    fail(res, err);
  }
});

router.delete('/labels/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = safeId(req.params.id);
    if (id) {
      await db.run('DELETE FROM conversation_labels WHERE label_id = ?', [id]);
      await db.run('DELETE FROM inbox_labels WHERE id = ?', [id]);
    }
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

// Alerts about chats this person can no longer open (handed to someone else) are left out of the
// list and the unread count (see inbox.notificationScope); alerts not about a chat always show.
router.get('/notifications', requireAuth, async (req, res) => {
  try {
    const rows = await inbox.notificationsFor(req.user, { limit: req.query.limit, unreadOnly: req.query.unread === '1' });
    res.json({
      notifications: rows.map((r) => ({
        id: Number(r.id), type: r.type, body: r.body, conversationId: r.conversation_id ? Number(r.conversation_id) : null,
        channel: r.channel || null, link: r.link || '', read: Boolean(r.read_at), createdAt: inbox.toIso(r.created_at),
      })),
      unread: await inbox.unreadNotificationCount(req.user),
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

// The sign-in check before this waits on the database, so a page that is reloaded quickly can be
// gone before the stream starts: its 'close' has already fired, and a ping and listener set up now
// would never be removed. Such a request gets nothing; any other one is cleaned up once, whichever
// of the request or the response reports the close.
router.get('/stream', requireAuth, (req, res) => {
  if (req.destroyed || res.destroyed || (req.socket && req.socket.destroyed)) return;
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
  let open = true;
  const stop = () => {
    if (!open) return;
    open = false;
    clearInterval(ping);
    inbox.bus.off('event', onEvent);
  };
  req.on('close', stop);
  res.on('close', stop);
});

module.exports = router;
