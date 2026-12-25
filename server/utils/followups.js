// Follow-ups: things to do on a date, for a visitor (enquiry), a chat, or nobody in particular.
//
// Dates and times are stored as the person typed them ("2026-12-28 11:30:00", wall-clock), so the
// calendar shows the same day and hour on every device. A follow-up without a time is all_day = 1
// and stored at 00:00:00.
//
// Who sees what: admins see and change every follow-up. A salesperson sees the ones assigned to them
// or that they created, and the ones on their own enquiries (from the enquiry). They change only
// the ones assigned to them or that they created, and only delete the ones they created.
const db = require('../db');
const { phoneDigitsSql, phoneSearchDigits, likeContains } = require('./phoneSearch');
const { safeId } = require('./validate');

const TYPES = ['call', 'whatsapp', 'email', 'meeting', 'demo', 'task'];
const STATUSES = ['pending', 'completed', 'cancelled'];
const TITLE_MAX = 160;
const TEXT_MAX = 2000;

class FollowupError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const nowStr = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const isAdmin = (user) => user && user.role === 'admin';
const pad = (n) => String(n).padStart(2, '0');
// A stored id as a number, or null.
const idOf = (v) => (v === null || v === undefined ? null : Number(v));

// A whole number above 0 (12 or "12"), or null for anything else: "abc", "1.5", "-3", or a number
// too big to be exact. Ids and limits are checked with it before they reach the database, because
// PostgreSQL refuses such values where SQLite just finds nothing; this way both answer the same.
// The same id rule as everywhere else (validate.safeId): a whole number above 0, at most 16 digits
// when typed, so a zero-padded id such as "00000000000000000001" is refused here too.
function wholeNumber(v) {
  return safeId(v);
}

function validDate(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

// "2026-12-28" -> "2026-12-28", anything else -> null
function parseDay(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || '').trim());
  if (!m || !validDate(+m[1], +m[2], +m[3])) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

// "11:30" -> "11:30", "" -> "", anything else -> null
function parseTime(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(s);
  if (!m || +m[1] > 23 || +m[2] > 59) return null;
  return `${pad(+m[1])}:${m[2]}`;
}

// The older "scheduled_at" field: "2026-12-20" (all day), "2026-12-20 10:00", "2026-12-20T10:00:00"
// or an ISO time ("2026-12-20T10:00:00.000Z"). The date and the clock time are kept as written, never
// moved to another time zone. Returns { day, time }, or null for anything else and for a day or
// time that doesn't exist ("2026-02-30", "24:00"): those are refused, not moved to another day.
function parseLegacy(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?)?$/i.exec(String(v).trim());
  if (!m || !validDate(+m[1], +m[2], +m[3])) return null;
  const day = `${m[1]}-${m[2]}-${m[3]}`;
  if (m[4] === undefined) return { day, time: '' };
  if (+m[4] > 23 || +m[5] > 59 || (m[6] !== undefined && +m[6] > 59)) return null;
  return { day, time: `${pad(+m[4])}:${m[5]}` };
}

function text(label, v, max) {
  if (v === undefined) return undefined;
  if (v !== null && typeof v !== 'string') throw new FollowupError(`${label} must be text`);
  const s = String(v || '').trim();
  if (s.length > max) throw new FollowupError(`${label} is too long (max ${max} characters)`);
  return s;
}

function optionalId(label, v) {
  if (v === undefined) return undefined;
  if (v === null || v === '' || v === 0) return null;
  const n = wholeNumber(v);
  if (!n) throw new FollowupError(`${label} is not valid`);
  return n;
}

// Reads what the request may change. Only the fields it sends are returned.
function readInput(body) {
  const b = body || {};
  const out = {};
  const title = text('What to do', b.title, TITLE_MAX);
  if (title !== undefined) out.title = title;
  const notes = text('Details', b.notes, TEXT_MAX);
  if (notes !== undefined) out.notes = notes;
  const outcome = text('Outcome', b.outcome, TEXT_MAX);
  if (outcome !== undefined) out.outcome = outcome;

  const type = b.followup_type !== undefined ? b.followup_type : b.type;
  if (type !== undefined) {
    if (!TYPES.includes(type)) throw new FollowupError('Choose call, WhatsApp, email, meeting, demo or to-do');
    out.followup_type = type;
  }
  if (b.status !== undefined) {
    if (!STATUSES.includes(b.status)) throw new FollowupError('Status must be "To do", "Done" or "Cancelled"');
    out.status = b.status;
  }

  // The day and the time are read separately: changing only one keeps the other.
  // day: 'YYYY-MM-DD' or null (no date); time: 'HH:MM' or '' (all day). Undefined = not sent.
  if (b.date !== undefined) {
    if (b.date === null || b.date === '') out.day = null;
    else {
      const day = parseDay(b.date);
      if (!day) throw new FollowupError('Choose a valid date');
      out.day = day;
    }
  }
  if (b.time !== undefined) {
    const time = parseTime(b.time);
    if (time === null) throw new FollowupError('Choose a valid time');
    out.time = time;
  }
  if (b.date === undefined && b.scheduled_at !== undefined) {
    if (b.scheduled_at === null || b.scheduled_at === '') {
      out.day = null;
    } else {
      if (typeof b.scheduled_at !== 'string') throw new FollowupError('Choose a valid date and time for the follow-up');
      const p = parseLegacy(b.scheduled_at);
      if (!p) throw new FollowupError('Choose a valid date and time for the follow-up');
      out.day = p.day;
      out.time = p.time;
    }
  }

  const enquiryId = optionalId('Visitor', b.enquiry_id);
  if (enquiryId !== undefined) out.enquiry_id = enquiryId;
  const conversationId = optionalId('Chat', b.conversation_id);
  if (conversationId !== undefined) out.conversation_id = conversationId;
  const assignee = optionalId('Assigned person', b.assigned_to);
  if (assignee !== undefined) out.assigned_to = assignee;
  return out;
}

// The stored form: scheduled_at 'YYYY-MM-DD HH:MM:00' (00:00 when all day), all_day 1/0.
function when(day, time) {
  if (!day) return { scheduled_at: null, all_day: 0 };
  return { scheduled_at: `${day} ${time || '00:00'}:00`, all_day: time ? 0 : 1 };
}

const SELECT = `
  SELECT f.*, cu.name AS user_name, au.name AS assignee_name, au.role AS assignee_role,
         en.enquiry_code, en.company_name, en.contact_name, en.salesperson_id AS enquiry_salesperson_id,
         COALESCE(en.whatsapp_number, en.mobile) AS visitor_phone, en.email AS visitor_email,
         cv.channel AS conversation_channel, cv.contact_name AS conversation_name,
         cv.contact_email AS conversation_email, cv.contact_phone AS conversation_phone
  FROM enquiry_followups f
  LEFT JOIN users cu ON cu.id = f.user_id
  LEFT JOIN users au ON au.id = f.assigned_to
  LEFT JOIN enquiries en ON en.id = f.enquiry_id
  LEFT JOIN conversations cv ON cv.id = f.conversation_id`;

function canEdit(user, f) {
  if (isAdmin(user)) return true;
  return Number(f.assigned_to) === Number(user.id) || Number(f.user_id) === Number(user.id);
}

function canDelete(user, f) {
  return isAdmin(user) || Number(f.user_id) === Number(user.id);
}

function view(user, f) {
  const at = f.scheduled_at ? String(f.scheduled_at) : '';
  const allDay = Number(f.all_day) === 1;
  const num = (v) => (v === null || v === undefined ? null : Number(v));
  return {
    id: Number(f.id),
    title: f.title || f.notes || 'Follow-up',
    notes: f.notes || '',
    outcome: f.outcome || '',
    followup_type: f.followup_type,
    status: f.status,
    scheduled_at: at || null,
    date: at ? at.slice(0, 10) : '',
    time: at && !allDay ? at.slice(11, 16) : '',
    all_day: allDay,
    enquiry_id: num(f.enquiry_id),
    enquiry_code: f.enquiry_code || '',
    company_name: f.company_name || '',
    contact_name: f.contact_name || '',
    visitor_phone: f.visitor_phone || '',
    visitor_email: f.visitor_email || '',
    conversation_id: num(f.conversation_id),
    conversation_channel: f.conversation_channel || '',
    conversation_name: f.conversation_name || '',
    conversation_contact: f.conversation_email || f.conversation_phone || '',
    user_id: num(f.user_id),
    user_name: f.user_name || '',
    assigned_to: num(f.assigned_to),
    assignee_name: f.assignee_name || '',
    completed_at: f.completed_at || null,
    created_at: f.created_at,
    updated_at: f.updated_at || f.created_at,
    can_edit: canEdit(user, f),
    can_delete: canDelete(user, f),
  };
}

async function getRow(id) {
  return db.get(`${SELECT} WHERE f.id = ?`, [id]);
}

const LIMIT_DEFAULT = 500;
const LIMIT_MAX = 1000;

// An id filter: not given (null), a whole number, or a 404 (nothing can have such an id).
function filterId(v, notFound) {
  if (v === undefined || v === null || v === '') return null;
  const id = wholeNumber(v);
  if (!id) throw new FollowupError(notFound, 404);
  return id;
}

// filters: from, to (YYYY-MM-DD, both days included), assignee ('me', an id, or '' for everyone),
// status ('open', 'done', 'cancelled', 'all'), enquiryId, conversationId, undated (also rows without
// a date), q (search), limit (500 unless asked, at most 1000), order ('desc': newest first; oldest
// first unless asked). Returns { followups, truncated }: truncated is true when more matched than
// the limit, so a screen can say it isn't showing all of them.
async function listPage(user, filters = {}) {
  const where = [];
  const params = [];
  const from = parseDay(filters.from);
  const to = parseDay(filters.to);
  if ((filters.from && !from) || (filters.to && !to)) throw new FollowupError('Choose a valid date range');
  const dated = [];
  if (from) { dated.push('f.scheduled_at >= ?'); params.push(`${from} 00:00:00`); }
  if (to) { dated.push('f.scheduled_at <= ?'); params.push(`${to} 23:59:59`); }
  if (dated.length) where.push(filters.undated ? `(f.scheduled_at IS NULL OR (${dated.join(' AND ')}))` : dated.join(' AND '));

  const status = { open: 'pending', done: 'completed', cancelled: 'cancelled' }[filters.status];
  if (status) { where.push('f.status = ?'); params.push(status); }

  const enquiryId = filterId(filters.enquiryId, 'Visitor not found');
  const conversationId = filterId(filters.conversationId, 'Chat not found');
  if (enquiryId) { where.push('f.enquiry_id = ?'); params.push(enquiryId); }
  if (conversationId) {
    // A chat with an enquiry shows that visitor's follow-ups too.
    const conv = await db.get('SELECT enquiry_id FROM conversations WHERE id = ?', [conversationId]);
    if (conv && conv.enquiry_id) {
      where.push('(f.conversation_id = ? OR f.enquiry_id = ?)');
      params.push(conversationId, Number(conv.enquiry_id));
    } else {
      where.push('f.conversation_id = ?');
      params.push(conversationId);
    }
  }

  // A salesperson sees the follow-ups assigned to them or that they added. From an enquiry or a
  // chat they may open (the route checks that), every follow-up on it shows.
  if (!isAdmin(user) && !enquiryId && !conversationId) {
    where.push('(f.assigned_to = ? OR f.user_id = ?)');
    params.push(user.id, user.id);
  }
  // assignee: 'me', or a person's id (an admin looking at someone's calendar).
  if (filters.assignee === 'me') {
    where.push('f.assigned_to = ?');
    params.push(user.id);
  } else if (filters.assignee && isAdmin(user)) {
    const id = wholeNumber(filters.assignee);
    if (!id) throw new FollowupError('Choose a valid person');
    where.push('f.assigned_to = ?');
    params.push(id);
  }

  const q = String(filters.q || '').trim().toLowerCase().slice(0, 80);
  if (q) {
    const term = likeContains(q);
    where.push(`(LOWER(COALESCE(f.title, '')) LIKE ? ESCAPE '!' OR LOWER(COALESCE(f.notes, '')) LIKE ? ESCAPE '!'
      OR LOWER(COALESCE(en.company_name, '')) LIKE ? ESCAPE '!' OR LOWER(COALESCE(en.contact_name, '')) LIKE ? ESCAPE '!'
      OR LOWER(COALESCE(en.enquiry_code, '')) LIKE ? ESCAPE '!' OR LOWER(COALESCE(cv.contact_name, '')) LIKE ? ESCAPE '!')`);
    params.push(term, term, term, term, term, term);
  }

  let limit = LIMIT_DEFAULT;
  if (filters.limit !== undefined && filters.limit !== null && filters.limit !== '') {
    limit = wholeNumber(filters.limit);
    if (!limit) throw new FollowupError('Choose a valid limit');
    limit = Math.min(limit, LIMIT_MAX);
  }
  const order = String(filters.order || 'asc').toLowerCase();
  if (order !== 'asc' && order !== 'desc') throw new FollowupError('Choose a valid order');
  const dir = order === 'desc' ? 'DESC' : 'ASC';

  // One row more than asked for tells whether there are more.
  const rows = await db.query(
    `${SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY CASE WHEN f.scheduled_at IS NULL THEN 1 ELSE 0 END, f.scheduled_at ${dir}, f.id ${dir}
     LIMIT ${limit + 1}`,
    params
  );
  return { followups: rows.slice(0, limit).map((r) => view(user, r)), truncated: rows.length > limit };
}

// The same, only the follow-ups.
async function list(user, filters = {}) {
  return (await listPage(user, filters)).followups;
}

// What a salesperson may attach a follow-up to: their own visitor, or the visitor of a chat they
// may open (conv, already checked). A chat can be handed to someone who isn't the visitor's
// salesperson, and they must still be able to add follow-ups from it. Returns the enquiry row,
// or null when only the chat allows it.
async function checkEnquiry(user, enquiryId, authorizeEnquiry, conv = null) {
  const access = await authorizeEnquiry(enquiryId, user);
  if (!access.error) return access.row;
  if (access.status === 403 && conv && idOf(conv.enquiry_id) === enquiryId) return null;
  throw new FollowupError(access.status === 404 ? 'Visitor not found' : 'You can only add follow-ups for your own visitors', access.status);
}

// The chat, if the user may open it (an admin, or the person it is assigned to); otherwise null.
async function openableChat(user, conversationId) {
  const conv = await db.get('SELECT id, enquiry_id, assignee_id FROM conversations WHERE id = ?', [conversationId]);
  if (!conv || (!isAdmin(user) && Number(conv.assignee_id) !== Number(user.id))) return null;
  return conv;
}

async function checkConversation(user, conversationId) {
  const conv = await openableChat(user, conversationId);
  if (!conv) throw new FollowupError('Chat not found', 404);
  return conv;
}

// The id of an active admin or salesperson, or null.
async function activePerson(id) {
  if (!id) return null;
  const u = await db.get("SELECT id FROM users WHERE id = ? AND is_active = 1 AND role IN ('admin', 'salesperson')", [Number(id)]);
  return u ? Number(u.id) : null;
}

async function checkAssignee(id) {
  const active = await activePerson(id);
  if (!active) throw new FollowupError('Choose an active admin or salesperson');
  return active;
}

// authorizeEnquiry(enquiryId, user) -> { row } or { error, status }: the enquiry routes' own check.
async function create(user, body, { authorizeEnquiry, legacy = false } = {}) {
  const input = readInput(body);
  if (legacy && !input.title) {
    // The older route had only a note: it becomes the title (and isn't repeated as the details).
    input.title = (input.notes || input.outcome || '').slice(0, TITLE_MAX) || 'Follow-up';
    if (input.notes === input.title) input.notes = '';
  }
  if (!input.title) throw new FollowupError('Write what needs to be done');
  if (!legacy && !input.day) throw new FollowupError('Choose a date');
  if (!input.day && input.time) throw new FollowupError('Choose a date for the time');
  const at = when(input.day, input.time);

  let enquiry = null;
  let conv = null;
  if (input.conversation_id) {
    conv = await checkConversation(user, input.conversation_id);
    if (conv.enquiry_id && !input.enquiry_id) input.enquiry_id = Number(conv.enquiry_id);
  }
  if (input.enquiry_id) enquiry = await checkEnquiry(user, input.enquiry_id, authorizeEnquiry, conv);

  let assignee;
  if (!isAdmin(user)) {
    if (input.assigned_to && input.assigned_to !== Number(user.id)) throw new FollowupError('Only an admin can assign follow-ups to someone else', 403);
    assignee = Number(user.id);
  } else if (input.assigned_to) assignee = await checkAssignee(input.assigned_to);
  else {
    // The visitor's salesperson, else the chat's person, while they are active; else the admin.
    assignee = (await activePerson(enquiry && enquiry.salesperson_id))
      || (await activePerson(conv && conv.assignee_id))
      || Number(user.id);
  }

  const status = input.status || 'pending';
  const now = nowStr();
  const ins = await db.run(
    `INSERT INTO enquiry_followups (enquiry_id, conversation_id, user_id, assigned_to, followup_type, title, scheduled_at, all_day,
       outcome, notes, status, completed_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [input.enquiry_id || null, input.conversation_id || null, user.id, assignee, input.followup_type || 'call', input.title,
      at.scheduled_at, at.all_day, input.outcome || '', input.notes || '', status,
      status === 'completed' ? now : null, now, now]
  );
  return view(user, await getRow(ins.lastInsertRowid));
}

async function find(user, id, { authorizeEnquiry } = {}) {
  const fid = wholeNumber(id);
  const row = fid ? await getRow(fid) : null;
  if (!row) throw new FollowupError('Follow-up not found', 404);
  if (isAdmin(user) || canEdit(user, row)) return row;
  if (row.enquiry_id && authorizeEnquiry) {
    const access = await authorizeEnquiry(Number(row.enquiry_id), user);
    if (!access.error) return row;
  }
  throw new FollowupError('Follow-up not found', 404);
}

async function update(user, id, body, { authorizeEnquiry } = {}) {
  const row = await find(user, id, { authorizeEnquiry });
  if (!canEdit(user, row)) throw new FollowupError('Only the person it is assigned to, or an admin, can change this follow-up', 403);
  const input = readInput(body);

  if (input.title !== undefined && !input.title) throw new FollowupError('Write what needs to be done');
  if (input.day !== undefined || input.time !== undefined) {
    const oldAt = row.scheduled_at ? String(row.scheduled_at) : '';
    const day = input.day !== undefined ? input.day : (oldAt ? oldAt.slice(0, 10) : null);
    const time = input.time !== undefined ? input.time : (oldAt && Number(row.all_day) !== 1 ? oldAt.slice(11, 16) : '');
    if (!day && input.time) throw new FollowupError('Choose a date for the time');
    Object.assign(input, when(day, time));
    delete input.day;
    delete input.time;
  }
  // Only a change is checked. The visitor, chat or person it already has stays as it is, even when
  // the visitor or chat has since been handed to someone else or the person is no longer active:
  // whoever may change this follow-up may still save it.
  const chatId = input.conversation_id !== undefined ? input.conversation_id : idOf(row.conversation_id);
  let conv = null;
  if (chatId && chatId !== idOf(row.conversation_id)) {
    conv = await checkConversation(user, chatId);
    if (conv.enquiry_id && input.enquiry_id === undefined) input.enquiry_id = Number(conv.enquiry_id);
  }
  if (input.enquiry_id && input.enquiry_id !== idOf(row.enquiry_id)) {
    // Another visitor: their own, or the visitor of the chat it is on, if they may open that chat.
    if (!conv && chatId) conv = await openableChat(user, chatId);
    await checkEnquiry(user, input.enquiry_id, authorizeEnquiry, conv);
  }
  if (input.assigned_to !== undefined && input.assigned_to !== idOf(row.assigned_to)) {
    if (!isAdmin(user)) throw new FollowupError('Only an admin can assign follow-ups to someone else', 403);
    if (!input.assigned_to) throw new FollowupError('Choose who should do it');
    input.assigned_to = await checkAssignee(input.assigned_to);
  }
  if (input.status !== undefined && input.status !== row.status) {
    input.completed_at = input.status === 'completed' ? nowStr() : null;
  }

  const cols = Object.keys(input);
  if (cols.length) {
    input.updated_at = nowStr();
    const set = Object.keys(input).map((c) => `${c} = ?`).join(', ');
    await db.run(`UPDATE enquiry_followups SET ${set} WHERE id = ?`, [...Object.values(input), row.id]);
  }
  return view(user, await getRow(row.id));
}

async function remove(user, id, { authorizeEnquiry } = {}) {
  const row = await find(user, id, { authorizeEnquiry });
  if (!canDelete(user, row)) throw new FollowupError('Only an admin or the person who added it can delete this follow-up', 403);
  await db.run('DELETE FROM enquiry_followups WHERE id = ?', [row.id]);
  return view(user, row);
}

// For "Assigned to" and the calendar's person filter: active admins and salespeople (admins first,
// then by name). After them, anyone no longer active who still has open follow-ups (active: false),
// so those follow-ups can be found and handed on.
async function people() {
  const rows = await db.query(
    `SELECT u.id, u.name, u.role, u.is_active FROM users u
     WHERE (u.is_active = 1 AND u.role IN ('admin', 'salesperson'))
        OR (COALESCE(u.is_active, 0) <> 1
            AND EXISTS (SELECT 1 FROM enquiry_followups f WHERE f.assigned_to = u.id AND f.status = 'pending'))
     ORDER BY CASE WHEN u.is_active = 1 THEN 0 ELSE 1 END, CASE WHEN u.role = 'admin' THEN 0 ELSE 1 END, u.name, u.id`
  );
  return rows.map((u) => ({ id: Number(u.id), name: u.name, role: u.role, active: Number(u.is_active) === 1 }));
}

// Visitors a follow-up can be for: every enquiry for an admin, their own for a salesperson.
async function visitors(user, q, { visibleEnquiryFilter } = {}) {
  const raw = String(q || '').trim().slice(0, 80);
  const where = [];
  const params = [];
  if (raw) {
    const term = likeContains(raw.toLowerCase());
    const digits = phoneSearchDigits(raw, 3);
    // Too few digits for a phone search: the phone columns are searched for the text as typed.
    const phoneTerm = digits ? `%${digits}%` : term;
    where.push(`(LOWER(COALESCE(en.contact_name, '')) LIKE ? ESCAPE '!' OR LOWER(COALESCE(en.company_name, '')) LIKE ? ESCAPE '!'
      OR LOWER(COALESCE(en.email, '')) LIKE ? ESCAPE '!' OR ${phoneDigitsSql('en.mobile')} LIKE ? ESCAPE '!'
      OR ${phoneDigitsSql('en.whatsapp_number')} LIKE ? ESCAPE '!' OR LOWER(COALESCE(en.enquiry_code, '')) LIKE ? ESCAPE '!')`);
    params.push(term, term, term, phoneTerm, phoneTerm, term);
  }
  if (!isAdmin(user) && visibleEnquiryFilter) {
    const f = await visibleEnquiryFilter(user);
    where.push(f.sql);
    params.push(...f.params);
  }
  const rows = await db.query(
    `SELECT en.id, en.enquiry_code, en.contact_name, en.company_name, en.salesperson_id, u.name AS salesperson_name, ex.name AS exhibition_name
     FROM enquiries en
     LEFT JOIN users u ON u.id = en.salesperson_id
     LEFT JOIN exhibitions ex ON ex.id = en.exhibition_id
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY en.id DESC LIMIT 8`,
    params
  );
  return rows.map((r) => ({
    id: Number(r.id),
    code: r.enquiry_code || '',
    name: r.contact_name || r.company_name || 'Visitor',
    company: r.contact_name ? (r.company_name || '') : '',
    exhibition: r.exhibition_name || '',
    salesperson_id: r.salesperson_id ? Number(r.salesperson_id) : null,
    salesperson_name: r.salesperson_name || '',
  }));
}

module.exports = {
  TYPES, STATUSES, FollowupError, readInput, list, listPage, create, update, remove, find, people, visitors, view,
  wholeNumber, filterId,
};
