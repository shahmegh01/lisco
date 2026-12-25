// LISCO's inbox: one conversation per visitor per channel (WhatsApp or email), its messages,
// attachments, who has read what, labels and notifications. The channel modules (whatsapp.js,
// email.js) only move messages in and out; everything a person sees is kept here.
//
// Visibility: an admin sees every conversation; a salesperson sees only the conversations
// assigned to them (the visitors they captured, or ones an admin handed over).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const db = require('../db');

const bus = new EventEmitter();
bus.setMaxListeners(500);

const STORAGE_ROOT = path.join(__dirname, '..', '..', 'data', 'inbox');
const STATUS_ORDER = ['pending', 'sent', 'delivered', 'read'];
const CONVERSATION_STATUSES = new Set(['open', 'pending', 'resolved', 'snoozed']);
const REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;

class InboxError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function nowStr(date = new Date()) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

// Stored timestamps are UTC 'YYYY-MM-DD HH:MM:SS' (MySQL may hand back Date objects).
function toDate(value) {
  if (!value) return null;
  if (value instanceof Date) return value;
  const d = new Date(`${String(value).replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

function toIso(value) {
  const d = toDate(value);
  return d ? d.toISOString() : null;
}

// WhatsApp wants international digits without '+'. Ten digits are taken as an Indian mobile.
function normalizePhone(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 10) digits = `91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) digits = `91${digits.slice(1)}`;
  if (digits.length < 8 || digits.length > 15) return '';
  return digits;
}

function normalizeEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : '';
}

function preview(text, max = 140) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

function safeFileName(name) {
  const base = path.basename(String(name || 'file')).replace(/[^\w.\- ()]+/g, '_').replace(/^\.+/, '');
  return (base || 'file').slice(0, 120);
}

// Saves an attachment under data/inbox/YYYY/MM and returns the path relative to that folder.
function saveFile(buffer, fileName) {
  const now = new Date();
  const dir = path.join(String(now.getUTCFullYear()), String(now.getUTCMonth() + 1).padStart(2, '0'));
  fs.mkdirSync(path.join(STORAGE_ROOT, dir), { recursive: true });
  const rel = path.join(dir, `${crypto.randomBytes(12).toString('hex')}-${safeFileName(fileName)}`);
  fs.writeFileSync(path.join(STORAGE_ROOT, rel), buffer);
  return rel;
}

function filePath(storagePath) {
  const full = path.resolve(STORAGE_ROOT, storagePath);
  if (!full.startsWith(path.resolve(STORAGE_ROOT) + path.sep)) throw new InboxError('Invalid file path', 400);
  return full;
}

function readFile(storagePath) {
  return fs.readFileSync(filePath(storagePath));
}

// ---------------------------------------------------------------------------
// Visibility
// ---------------------------------------------------------------------------

function canSee(user, conv) {
  if (!user || !conv) return false;
  if (user.role === 'admin') return true;
  return Number(conv.assignee_id) === Number(user.id);
}

async function getConversation(id) {
  return db.get('SELECT * FROM conversations WHERE id = ?', [id]);
}

async function conversationFor(user, id) {
  const convId = Number(id);
  if (!Number.isSafeInteger(convId) || convId <= 0) throw new InboxError('Invalid conversation', 400);
  const conv = await getConversation(convId);
  if (!conv || !canSee(user, conv)) throw new InboxError('Conversation not found', 404);
  return conv;
}

// Everyone who should hear about a conversation: its assignee, or every admin while unassigned.
async function audienceFor(conv) {
  if (conv.assignee_id) return [Number(conv.assignee_id)];
  const admins = await db.query("SELECT id FROM users WHERE role = 'admin' AND is_active = 1");
  return admins.map((a) => Number(a.id));
}

function emit(type, conv, extra = {}) {
  bus.emit('event', {
    type,
    conversationId: conv ? Number(conv.id) : null,
    assigneeId: conv && conv.assignee_id ? Number(conv.assignee_id) : null,
    ...extra,
  });
}

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

async function createConversation({ channel, enquiryId = null, name = '', phone = '', email = '', assigneeId = null, subject = '' }) {
  const ts = nowStr();
  const res = await db.run(
    `INSERT INTO conversations (channel, enquiry_id, contact_name, contact_phone, contact_email, assignee_id, status, subject, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
    [channel, enquiryId, String(name || '').slice(0, 200), phone || '', email || '', assigneeId, String(subject || '').slice(0, 300), ts, ts]
  );
  const conv = await getConversation(res.lastInsertRowid);
  emit('conversation.created', conv);
  return conv;
}

// The conversation for one enquiry on one channel, created (assigned to the enquiry's salesperson) if missing.
async function conversationForEnquiry(enquiryId, channel) {
  const existing = await db.get('SELECT * FROM conversations WHERE enquiry_id = ? AND channel = ? ORDER BY id LIMIT 1', [enquiryId, channel]);
  const en = await db.get('SELECT id, contact_name, company_name, mobile, whatsapp_number, email, salesperson_id FROM enquiries WHERE id = ?', [enquiryId]);
  if (!en) throw new InboxError('Enquiry not found', 404);
  const phone = normalizePhone(en.whatsapp_number || en.mobile);
  const email = normalizeEmail(en.email);
  if (channel === 'whatsapp' && !phone) throw new InboxError('This visitor has no valid WhatsApp number.');
  if (channel === 'email' && !email) throw new InboxError('This visitor has no valid email address.');
  if (existing) {
    // Keep the contact details in step with edits made to the enquiry.
    if (existing.contact_phone !== phone || existing.contact_email !== email) {
      await db.run('UPDATE conversations SET contact_phone = ?, contact_email = ? WHERE id = ?', [phone, email, existing.id]);
      return getConversation(existing.id);
    }
    return existing;
  }
  return createConversation({
    channel,
    enquiryId,
    name: en.contact_name || en.company_name || '',
    phone,
    email,
    assigneeId: en.salesperson_id || null,
  });
}

// Where an incoming message belongs: the most recently active conversation with that number or
// address; else a new one linked to the newest enquiry with it; else a new unassigned one.
async function conversationForInbound(channel, { phone = '', email = '', name = '', subject = '' }) {
  const key = channel === 'whatsapp' ? phone : email;
  const col = channel === 'whatsapp' ? 'contact_phone' : 'contact_email';
  if (!key) throw new InboxError('Message has no sender');
  const existing = await db.get(
    `SELECT * FROM conversations WHERE channel = ? AND ${col} = ?
     ORDER BY COALESCE(last_message_at, created_at) DESC, id DESC LIMIT 1`,
    [channel, key]
  );
  if (existing) return existing;

  const enquiries = await db.query(
    'SELECT id, mobile, whatsapp_number, email, salesperson_id FROM enquiries ORDER BY id DESC LIMIT 5000'
  );
  const match = enquiries.find((en) => (channel === 'whatsapp'
    ? normalizePhone(en.whatsapp_number || en.mobile) === key || normalizePhone(en.mobile) === key
    : normalizeEmail(en.email) === key));
  if (match) {
    const conv = await conversationForEnquiry(match.id, channel).catch(() => null);
    if (conv) return conv;
  }
  return createConversation({ channel, name, phone, email, subject });
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

async function addMessage({
  conversationId, direction, isPrivate = false, kind = 'text', body = '', subject = '', templateName = '',
  externalId = null, inReplyTo = null, status = 'pending', error = '', senderUserId = null, attachments = [],
  createdAt = null,
}) {
  const ts = createdAt || nowStr();
  const res = await db.run(
    `INSERT INTO messages (conversation_id, direction, is_private, kind, body, subject, template_name, external_id, in_reply_to, status, error, sender_user_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [conversationId, direction, isPrivate ? 1 : 0, kind, body || '', String(subject || '').slice(0, 300), templateName || '',
      externalId, inReplyTo, status, error || '', senderUserId, ts, nowStr()]
  );
  const messageId = Number(res.lastInsertRowid);
  for (const a of attachments) {
    await db.run(
      'INSERT INTO message_attachments (message_id, file_name, mime, size, storage_path) VALUES (?, ?, ?, ?, ?)',
      [messageId, safeFileName(a.fileName), a.mime || 'application/octet-stream', Number(a.size || 0), a.storagePath]
    );
  }

  let conv = await getConversation(conversationId);
  if (!isPrivate) {
    const label = preview(body) || (attachments[0] ? `📎 ${attachments[0].fileName}` : kind);
    const fields = ['last_message_at = ?', 'last_message_preview = ?', 'last_message_direction = ?', 'updated_at = ?'];
    const values = [ts, label, direction, nowStr()];
    if (direction === 'in') {
      fields.push('last_inbound_at = ?');
      values.push(ts);
      // A visitor writing again brings a resolved or snoozed conversation back to the open list.
      if (['resolved', 'snoozed'].includes(conv.status)) {
        fields.push("status = 'open'", 'snoozed_until = NULL');
      }
    }
    if (subject && !conv.subject) {
      fields.push('subject = ?');
      values.push(String(subject).slice(0, 300));
    }
    await db.run(`UPDATE conversations SET ${fields.join(', ')} WHERE id = ?`, [...values, conversationId]);
    conv = await getConversation(conversationId);
  }

  // The sender has obviously seen their own message.
  if (senderUserId) await markRead(senderUserId, conversationId, messageId);

  if (direction === 'in') {
    const who = conv.contact_name || conv.contact_phone || conv.contact_email || 'A visitor';
    const text = `${who}: ${preview(body, 120) || (attachments[0] ? attachments[0].fileName : 'new message')}`;
    await notify(await audienceFor(conv), 'message', conv, messageId, text);
  }
  emit('message.created', conv, { messageId, direction, isPrivate: Boolean(isPrivate) });
  return messageId;
}

// Delivery updates can arrive out of order; a message never moves back from read to delivered.
async function updateMessageStatus(externalId, status, error = '') {
  if (!externalId) return null;
  const msg = await db.get('SELECT * FROM messages WHERE external_id = ? ORDER BY id DESC LIMIT 1', [externalId]);
  if (!msg) return null;
  if (status !== 'failed' && STATUS_ORDER.indexOf(status) <= STATUS_ORDER.indexOf(msg.status) && msg.status !== 'failed') {
    return msg;
  }
  if (status !== 'failed' && STATUS_ORDER.indexOf(status) < 0) return msg;
  await db.run('UPDATE messages SET status = ?, error = ?, updated_at = ? WHERE id = ?', [status, status === 'failed' ? String(error || 'Not delivered').slice(0, 500) : '', nowStr(), msg.id]);
  const conv = await getConversation(msg.conversation_id);
  emit('message.updated', conv, { messageId: Number(msg.id), status });
  if (status === 'failed' && msg.direction === 'out' && conv) {
    const who = conv.contact_name || conv.contact_phone || conv.contact_email || 'a visitor';
    const recipients = new Set(await audienceFor(conv));
    // Its sender too, unless the chat was handed to someone else since: they could not open it.
    if (msg.sender_user_id) {
      const sender = await db.get('SELECT id, role FROM users WHERE id = ?', [msg.sender_user_id]);
      if (canSee(sender, conv)) recipients.add(Number(sender.id));
    }
    await notify([...recipients], 'failed', conv, msg.id, `Message to ${who} was not delivered: ${preview(error, 140) || 'unknown reason'}`);
  }
  return { ...msg, status };
}

async function markMessage(messageId, fields) {
  const keys = Object.keys(fields);
  await db.run(`UPDATE messages SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, [...keys.map((k) => fields[k]), nowStr(), messageId]);
  const msg = await db.get('SELECT * FROM messages WHERE id = ?', [messageId]);
  const conv = msg ? await getConversation(msg.conversation_id) : null;
  if (conv) emit('message.updated', conv, { messageId: Number(messageId), status: msg.status });
  return msg;
}

async function markRead(userId, conversationId, messageId = null) {
  let lastId = messageId;
  if (!lastId) {
    const row = await db.get('SELECT MAX(id) AS m FROM messages WHERE conversation_id = ?', [conversationId]);
    lastId = Number(row?.m || 0);
  }
  const existing = await db.get('SELECT last_read_message_id FROM conversation_reads WHERE user_id = ? AND conversation_id = ?', [userId, conversationId]);
  if (!existing) {
    await db.run('INSERT INTO conversation_reads (user_id, conversation_id, last_read_message_id) VALUES (?, ?, ?)', [userId, conversationId, lastId]);
  } else if (Number(existing.last_read_message_id) < lastId) {
    await db.run('UPDATE conversation_reads SET last_read_message_id = ? WHERE user_id = ? AND conversation_id = ?', [lastId, userId, conversationId]);
  }
  // Message notifications for this conversation are read too.
  await db.run(
    "UPDATE notifications SET read_at = ? WHERE user_id = ? AND conversation_id = ? AND read_at IS NULL AND type = 'message'",
    [nowStr(), userId, conversationId]
  );
  bus.emit('event', { type: 'read', userId: Number(userId), conversationId: Number(conversationId) });
}

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------

// The alerts a person sees in the bell: every alert that is not about a conversation (a new
// enquiry, a failed welcome, an overdue invoice, a WhatsApp account notice), and the ones about a
// conversation they can open now, by the same rule as opening it (canSee): an admin any that
// exists, a salesperson those assigned to them. An alert about a chat handed to someone else
// stays stored, but is left out of the list and of the unread count until the chat is theirs again.
// SQL condition over `notifications n LEFT JOIN conversations c ON c.id = n.conversation_id`.
function notificationScope(user) {
  if (user.role === 'admin') return { sql: '(n.conversation_id IS NULL OR c.id IS NOT NULL)', params: [] };
  return { sql: '(n.conversation_id IS NULL OR c.assignee_id = ?)', params: [Number(user.id)] };
}

// This person's alerts, newest first: at most `limit`, only unread ones with `unreadOnly`.
async function notificationsFor(user, { limit = 30, unreadOnly = false } = {}) {
  const scope = notificationScope(user);
  const max = Math.min(100, Math.max(1, Math.floor(Number(limit)) || 30));
  return db.query(
    `SELECT n.*, c.channel FROM notifications n LEFT JOIN conversations c ON c.id = n.conversation_id
     WHERE n.user_id = ? AND ${scope.sql}${unreadOnly ? ' AND n.read_at IS NULL' : ''}
     ORDER BY n.id DESC LIMIT ${max}`,
    [user.id, ...scope.params]
  );
}

// How many of the alerts this person sees are unread (the bell's number).
async function unreadNotificationCount(user) {
  const scope = notificationScope(user);
  const row = await db.get(
    `SELECT COUNT(*) AS total FROM notifications n LEFT JOIN conversations c ON c.id = n.conversation_id
     WHERE n.user_id = ? AND n.read_at IS NULL AND ${scope.sql}`,
    [user.id, ...scope.params]
  );
  return Number(row?.total || 0);
}

async function notify(userIds, type, conv, messageId, body) {
  const unique = Array.from(new Set((userIds || []).map(Number).filter(Boolean)));
  for (const uid of unique) {
    const res = await db.run(
      'INSERT INTO notifications (user_id, type, conversation_id, message_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [uid, type, conv ? conv.id : null, messageId || null, String(body || '').slice(0, 300), nowStr()]
    );
    bus.emit('event', { type: 'notification', userId: uid, notificationId: Number(res.lastInsertRowid), conversationId: conv ? Number(conv.id) : null });
  }
}

// Alerts every active admin about something that is not a conversation (a new enquiry, a welcome
// message that failed, an overdue invoice). `link` is the admin address the alert opens.
async function notifyAdmins(type, body, link, { exceptUserId = null } = {}) {
  const admins = await db.query("SELECT id FROM users WHERE role = 'admin' AND is_active = 1");
  for (const a of admins) {
    const uid = Number(a.id);
    if (exceptUserId && uid === Number(exceptUserId)) continue;
    const res = await db.run(
      'INSERT INTO notifications (user_id, type, conversation_id, message_id, body, link, created_at) VALUES (?, ?, NULL, NULL, ?, ?, ?)',
      [uid, type, String(body || '').slice(0, 300), String(link || '').slice(0, 300), nowStr()]
    );
    bus.emit('event', { type: 'notification', userId: uid, notificationId: Number(res.lastInsertRowid), conversationId: null });
  }
}

// "@username" in a private note alerts that person, if they can open the conversation.
async function notifyMentions(conv, messageId, body, author) {
  const names = Array.from(new Set((String(body || '').match(/@([a-z0-9._-]{2,40})/gi) || []).map((m) => m.slice(1).toLowerCase())));
  if (!names.length) return [];
  const users = await db.query(
    `SELECT id, username, role FROM users WHERE is_active = 1 AND LOWER(username) IN (${names.map(() => '?').join(', ')})`,
    names
  );
  const targets = users.filter((u) => Number(u.id) !== Number(author.id) && canSee(u, conv)).map((u) => Number(u.id));
  const who = conv.contact_name || conv.contact_phone || conv.contact_email || 'a visitor';
  await notify(targets, 'mention', conv, messageId, `${author.name} mentioned you in a note on ${who}: ${preview(body, 120)}`);
  return targets;
}

// ---------------------------------------------------------------------------
// Assignment, status, labels
// ---------------------------------------------------------------------------

async function assign(conv, assigneeId, actor) {
  let id = assigneeId === null || assigneeId === '' || assigneeId === undefined ? null : Number(assigneeId);
  if (id !== null) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new InboxError('Choose an active team member');
    const user = await db.get('SELECT id, name, is_active FROM users WHERE id = ?', [id]);
    if (!user || !Number(user.is_active)) throw new InboxError('Choose an active team member');
    id = Number(user.id);
  }
  await db.run('UPDATE conversations SET assignee_id = ?, updated_at = ? WHERE id = ?', [id, nowStr(), conv.id]);
  const updated = await getConversation(conv.id);
  const previous = conv.assignee_id ? Number(conv.assignee_id) : null;
  if (previous && previous !== id) await clearStaleNotifications(previous, conv.id);
  // The previous assignee loses sight of it; tell their screens to drop it.
  emit('conversation.updated', updated, { previousAssigneeId: previous });
  if (id && id !== Number(actor?.id)) {
    const who = updated.contact_name || updated.contact_phone || updated.contact_email || 'a visitor';
    await notify([id], 'assigned', updated, null, `${actor?.name || 'An admin'} assigned you the conversation with ${who}`);
  }
  return updated;
}

// A chat handed to someone else (or to nobody): the previous owner's unread "assigned you" alerts
// for it are marked read. A salesperson loses the chat altogether, so their other unread alerts
// about it are marked read too (and the bell leaves them out: see notificationScope); an admin
// can still open it and keeps those.
async function clearStaleNotifications(userId, conversationId) {
  const user = await db.get('SELECT role FROM users WHERE id = ?', [userId]);
  const everyType = !user || user.role !== 'admin';
  const res = await db.run(
    `UPDATE notifications SET read_at = ? WHERE user_id = ? AND conversation_id = ? AND read_at IS NULL${everyType ? '' : " AND type = 'assigned'"}`,
    [nowStr(), userId, conversationId]
  );
  if (res && res.changes) bus.emit('event', { type: 'read', userId: Number(userId), conversationId: Number(conversationId) });
}

async function setStatus(conv, status, snoozedUntil = null) {
  if (!CONVERSATION_STATUSES.has(status)) throw new InboxError('Unknown conversation status');
  let until = null;
  if (status === 'snoozed') {
    const d = snoozedUntil ? new Date(snoozedUntil) : null;
    if (!d || Number.isNaN(d.getTime()) || d.getTime() <= Date.now()) throw new InboxError('Choose a time in the future to snooze until');
    until = nowStr(d);
  }
  await db.run('UPDATE conversations SET status = ?, snoozed_until = ?, updated_at = ? WHERE id = ?', [status, until, nowStr(), conv.id]);
  const updated = await getConversation(conv.id);
  emit('conversation.updated', updated);
  return updated;
}

async function setLabels(conv, labelIds) {
  const ids = Array.from(new Set((labelIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0)));
  if (ids.length) {
    const found = await db.query(`SELECT id FROM inbox_labels WHERE id IN (${ids.map(() => '?').join(', ')})`, ids);
    if (found.length !== ids.length) throw new InboxError('Unknown label');
  }
  await db.run('DELETE FROM conversation_labels WHERE conversation_id = ?', [conv.id]);
  for (const id of ids) await db.run('INSERT INTO conversation_labels (conversation_id, label_id) VALUES (?, ?)', [conv.id, id]);
  emit('conversation.updated', conv);
}

// Snoozed conversations come back to the open list when their time is up.
async function wakeSnoozed() {
  const due = await db.query("SELECT * FROM conversations WHERE status = 'snoozed' AND snoozed_until IS NOT NULL AND snoozed_until <= ?", [nowStr()]);
  for (const conv of due) {
    await db.run("UPDATE conversations SET status = 'open', snoozed_until = NULL, updated_at = ? WHERE id = ?", [nowStr(), conv.id]);
    const updated = await getConversation(conv.id);
    emit('conversation.updated', updated);
    const who = updated.contact_name || updated.contact_phone || updated.contact_email || 'a visitor';
    await notify(await audienceFor(updated), 'snooze', updated, null, `Snooze ended: conversation with ${who} is open again`);
  }
  return due.length;
}

// WhatsApp lets a business write freely only within 24 hours of the customer's last message.
function replyWindow(conv) {
  if (conv.channel !== 'whatsapp') return { open: true, closesAt: null };
  const last = toDate(conv.last_inbound_at);
  if (!last) return { open: false, closesAt: null };
  const closes = new Date(last.getTime() + REPLY_WINDOW_MS);
  return { open: closes.getTime() > Date.now(), closesAt: closes.toISOString() };
}

module.exports = {
  bus,
  notifyAdmins,
  InboxError,
  nowStr,
  toDate,
  toIso,
  normalizePhone,
  normalizeEmail,
  preview,
  saveFile,
  readFile,
  filePath,
  safeFileName,
  canSee,
  getConversation,
  conversationFor,
  createConversation,
  conversationForEnquiry,
  conversationForInbound,
  addMessage,
  updateMessageStatus,
  markMessage,
  markRead,
  notificationScope,
  notificationsFor,
  unreadNotificationCount,
  notify,
  notifyMentions,
  assign,
  setStatus,
  setLabels,
  wakeSnoozed,
  replyWindow,
  audienceFor,
  STORAGE_ROOT,
};
