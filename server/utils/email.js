// Email through one shared company mailbox: LISCO sends with SMTP and reads replies with IMAP.
// A reply joins the conversation of the email it answers (In-Reply-To / References); otherwise
// it goes to that contact's conversation, but only when the address is saved on an enquiry or
// LISCO has emailed it before. Other mail in the mailbox (newsletters, alerts) is skipped.
const crypto = require('node:crypto');
const nodemailer = require('nodemailer');
const db = require('../db');
const config = require('../config');
const inbox = require('./inbox');

class EmailError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.status = status;
  }
}

const state = { lastPollAt: null, lastError: null, polling: false, timer: null, received: 0 };
let transporter = null;
// With EMAIL_TRANSPORT=json nothing leaves the machine; the last messages are kept here (tests).
const recorded = [];

function canSend() {
  if (config.email.transport === 'json') return Boolean(config.email.fromAddress);
  return Boolean(config.email.smtpHost && config.email.user && config.email.password && config.email.fromAddress);
}

function canReceive() {
  return Boolean(config.email.imapHost && config.email.user && config.email.password);
}

function getTransport() {
  if (transporter) return transporter;
  if (config.email.transport === 'json') {
    transporter = nodemailer.createTransport({ jsonTransport: true });
  } else {
    transporter = nodemailer.createTransport({
      host: config.email.smtpHost,
      port: config.email.smtpPort,
      secure: config.email.smtpSecure,
      auth: { user: config.email.user, pass: config.email.password },
      connectionTimeout: 20000,
      greetingTimeout: 20000,
      socketTimeout: 30000,
    });
  }
  return transporter;
}

function domainOf(address) {
  return String(address || '').split('@')[1] || 'lisco.local';
}

function newMessageId() {
  return `<lisco.${Date.now().toString(36)}.${crypto.randomBytes(8).toString('hex')}@${domainOf(config.email.fromAddress)}>`;
}

function fromHeader(senderName) {
  const name = senderName || config.email.fromName;
  return name ? { name, address: config.email.fromAddress } : config.email.fromAddress;
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function textToHtml(text) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#1F1E1C">${escapeHtml(text).replace(/\n/g, '<br>')}</div>`;
}

// Sends one email. Returns the Message-ID, which later replies point back to.
async function send({ to, subject, text, attachments = [], inReplyTo = null, references = [], senderName = '' }) {
  if (!canSend()) throw new EmailError('Email is not set up. Add the mailbox details (EMAIL_SMTP_HOST, EMAIL_USER, EMAIL_PASSWORD) to .env and restart LISCO.', 400);
  const messageId = newMessageId();
  try {
    await getTransport().sendMail({
      from: fromHeader(senderName),
      to,
      subject: String(subject || '').slice(0, 300),
      text,
      html: textToHtml(text),
      messageId,
      inReplyTo: inReplyTo || undefined,
      references: references.length ? references.join(' ') : undefined,
      attachments: attachments.map((a) => ({ filename: a.fileName, content: a.buffer, contentType: a.mime })),
    });
  } catch (err) {
    throw new EmailError(`The mail server did not accept the email: ${err.message}`);
  }
  if (config.email.transport === 'json') {
    recorded.push({ to, subject, text, messageId, inReplyTo, references, attachments: attachments.map((a) => a.fileName) });
    if (recorded.length > 100) recorded.shift();
  }
  return messageId;
}

// The thread an outgoing email continues: subject and the Message-IDs it replies to.
async function threadFor(conv) {
  const rows = await db.query(
    "SELECT external_id, subject FROM messages WHERE conversation_id = ? AND is_private = 0 AND external_id IS NOT NULL AND external_id <> '' ORDER BY id DESC LIMIT 10",
    [conv.id]
  );
  const references = rows.map((r) => r.external_id).reverse();
  const lastSubject = rows.find((r) => r.subject)?.subject || conv.subject || '';
  return { inReplyTo: rows[0]?.external_id || null, references, subject: lastSubject };
}

function replySubject(subject) {
  const s = String(subject || '').trim();
  if (!s) return '';
  return /^re:/i.test(s) ? s : `Re: ${s}`;
}

// Removes the quoted earlier conversation that mail apps add below a reply.
function stripQuoted(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^On .+wrote:\s*$/i.test(line.trim()) || (/^On .+/i.test(line.trim()) && /wrote:\s*$/i.test(`${line} ${lines[i + 1] || ''}`.trim()))) break;
    if (/^-{2,}\s*Original Message\s*-{2,}/i.test(line.trim())) break;
    if (/^From:\s.+/i.test(line.trim()) && out.length && /^(Sent|Date):/i.test(String(lines[i + 1] || '').trim())) break;
    if (/^>/.test(line)) continue;
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Stores one received email (already parsed by mailparser).
async function processInbound(parsed) {
  const from = parsed.from?.value?.[0] || {};
  const email = inbox.normalizeEmail(from.address);
  if (!email) return { ignored: 'no sender' };
  if (email === inbox.normalizeEmail(config.email.fromAddress) || email === inbox.normalizeEmail(config.email.user)) return { ignored: 'own address' };
  if (/^(mailer-daemon|postmaster|no-?reply)@/i.test(email) && !parsed.inReplyTo) return { ignored: 'system sender' };
  const messageId = parsed.messageId || `<inbound.${crypto.randomBytes(8).toString('hex')}@${domainOf(email)}>`;
  const dup = await db.get('SELECT id FROM messages WHERE external_id = ?', [messageId]);
  if (dup) return { ignored: 'duplicate' };

  // Bounces and replies point back at a message we sent.
  const refs = [parsed.inReplyTo, ...(Array.isArray(parsed.references) ? parsed.references : String(parsed.references || '').split(/\s+/))]
    .filter(Boolean)
    .map((r) => String(r).trim());
  let conv = null;
  for (const ref of refs.reverse()) {
    const hit = await db.get('SELECT conversation_id FROM messages WHERE external_id = ? ORDER BY id DESC LIMIT 1', [ref]);
    if (hit) {
      conv = await inbox.getConversation(hit.conversation_id);
      if (conv) break;
    }
  }
  if (!conv) {
    // Only known contacts come into the inbox: a reply to an email LISCO sent (matched above), a new
    // email from an address saved on an enquiry, or from someone LISCO has already emailed (an admin's
    // "New chat"). Everything else in the shared mailbox (newsletters, alerts, personal mail) stays in
    // the mailbox and is skipped here.
    const known = await db.get('SELECT id FROM enquiries WHERE LOWER(TRIM(email)) = ? ORDER BY id DESC LIMIT 1', [email])
      || await db.get(
        `SELECT c.id FROM conversations c WHERE c.channel = 'email' AND c.contact_email = ?
           AND (c.enquiry_id IS NOT NULL OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND m.direction = 'out' AND m.is_private = 0))
         LIMIT 1`,
        [email]
      );
    if (!known) return { ignored: 'not an enquiry' };
    conv = await inbox.conversationForInbound('email', { email, name: from.name || '', subject: parsed.subject || '' });
  }

  const attachments = [];
  for (const a of parsed.attachments || []) {
    if (a.related || !a.content) continue; // inline images of the signature
    if (a.size > 20 * 1024 * 1024) continue;
    const fileName = a.filename || `attachment-${attachments.length + 1}`;
    attachments.push({ fileName, mime: a.contentType || 'application/octet-stream', size: a.size || a.content.length, storagePath: inbox.saveFile(a.content, fileName) });
  }
  const text = stripQuoted(parsed.text || '') || (parsed.html ? stripQuoted(String(parsed.html).replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ')) : '');
  const sentAt = parsed.date instanceof Date && !Number.isNaN(parsed.date.getTime()) ? inbox.nowStr(parsed.date) : null;
  const id = await inbox.addMessage({
    conversationId: conv.id,
    direction: 'in',
    kind: 'email',
    body: text,
    subject: parsed.subject || '',
    externalId: messageId,
    inReplyTo: parsed.inReplyTo || null,
    status: 'received',
    attachments,
    createdAt: sentAt && sentAt < inbox.nowStr() ? sentAt : null,
  });
  if (!conv.contact_name && from.name) await db.run('UPDATE conversations SET contact_name = ? WHERE id = ?', [String(from.name).slice(0, 200), conv.id]);
  return { conversationId: Number(conv.id), messageId: id };
}

// ---------------------------------------------------------------------------
// IMAP polling
// ---------------------------------------------------------------------------

async function getSetting(key) {
  const row = await db.get('SELECT setting_value FROM app_settings WHERE setting_key = ?', [key]);
  return row ? row.setting_value : '';
}

async function setSetting(key, value) {
  const existing = await db.get('SELECT setting_key FROM app_settings WHERE setting_key = ?', [key]);
  if (existing) await db.run('UPDATE app_settings SET setting_value = ? WHERE setting_key = ?', [String(value), key]);
  else await db.run('INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)', [key, String(value)]);
}

// Reads mail that arrived since the last check. The first check only notes where the mailbox
// stands, so years of older mail are not pulled into the inbox.
async function pollOnce() {
  if (!canReceive() || state.polling) return { skipped: true };
  state.polling = true;
  const { ImapFlow } = require('imapflow');
  const { simpleParser } = require('mailparser');
  const client = new ImapFlow({
    host: config.email.imapHost,
    port: config.email.imapPort,
    secure: config.email.imapSecure,
    auth: { user: config.email.user, pass: config.email.password },
    logger: false,
    socketTimeout: 60000,
  });
  let count = 0;
  try {
    await client.connect();
    const lock = await client.getMailboxLock('INBOX');
    try {
      const mailbox = client.mailbox;
      const validity = String(mailbox.uidValidity || '');
      const savedValidity = await getSetting('email_imap_uidvalidity');
      let lastUid = Number(await getSetting('email_imap_last_uid')) || 0;
      if (!savedValidity || savedValidity !== validity) {
        lastUid = Math.max(0, Number(mailbox.uidNext || 1) - 1);
        await setSetting('email_imap_uidvalidity', validity);
        await setSetting('email_imap_last_uid', lastUid);
      } else if (Number(mailbox.uidNext || 0) - 1 > lastUid) {
        for await (const msg of client.fetch(`${lastUid + 1}:*`, { uid: true, source: true }, { uid: true })) {
          if (Number(msg.uid) <= lastUid) continue;
          try {
            const parsed = await simpleParser(msg.source);
            const res = await processInbound(parsed);
            if (!res.ignored) count += 1;
          } catch (err) {
            console.error('[email] could not read message', msg.uid, err.message);
          }
          lastUid = Math.max(lastUid, Number(msg.uid));
          await setSetting('email_imap_last_uid', lastUid);
        }
      }
    } finally {
      lock.release();
    }
    await client.logout();
    state.lastError = null;
  } catch (err) {
    state.lastError = err.message;
    try { await client.close(); } catch { /* already closed */ }
  } finally {
    state.polling = false;
    state.lastPollAt = new Date().toISOString();
    state.received += count;
  }
  return { received: count, error: state.lastError };
}

function startPolling() {
  if (state.timer || !canReceive()) return false;
  const tick = () => pollOnce().catch((err) => { state.lastError = err.message; });
  setTimeout(tick, 5000).unref();
  state.timer = setInterval(tick, config.email.pollSeconds * 1000);
  state.timer.unref();
  return true;
}

function stopPolling() {
  if (state.timer) clearInterval(state.timer);
  state.timer = null;
}

async function verify() {
  if (!canSend()) throw new EmailError('Email is not set up', 400);
  if (config.email.transport === 'json') return true;
  try {
    await getTransport().verify();
    return true;
  } catch (err) {
    throw new EmailError(`Could not sign in to the mail server: ${err.message}`);
  }
}

function status() {
  return {
    canSend: canSend(),
    canReceive: canReceive(),
    address: config.email.fromAddress || null,
    fromName: config.email.fromName || null,
    smtpHost: config.email.smtpHost || null,
    imapHost: config.email.imapHost || null,
    pollSeconds: config.email.pollSeconds,
    polling: Boolean(state.timer),
    lastPollAt: state.lastPollAt,
    lastError: state.lastError,
  };
}

module.exports = {
  recorded,
  EmailError,
  canSend,
  canReceive,
  send,
  threadFor,
  replySubject,
  stripQuoted,
  processInbound,
  pollOnce,
  startPolling,
  stopPolling,
  verify,
  status,
};
