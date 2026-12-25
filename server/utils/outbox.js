// Sending from a conversation, the same way for every caller (inbox replies, welcome messages,
// quotations): the message is stored first, so it shows at once with a clock, then handed to
// WhatsApp or the mail server; the outcome (sent, or failed with the reason) is written back.
const db = require('../db');
const inbox = require('./inbox');
const whatsapp = require('./whatsapp');
const email = require('./email');

const MAX_FILE_BYTES = 16 * 1024 * 1024; // WhatsApp's document limit is 100 MB, images 5 MB; keep it sane.

function channelError(err) {
  return err instanceof whatsapp.WhatsAppError || err instanceof email.EmailError || err instanceof inbox.InboxError;
}

async function senderName(userId) {
  if (!userId) return '';
  const u = await db.get('SELECT name FROM users WHERE id = ?', [userId]);
  const company = await db.get("SELECT setting_value FROM app_settings WHERE setting_key = 'company_name'");
  return [u?.name, company?.setting_value].filter(Boolean).join(' | ');
}

function storeFiles(files) {
  return files.map((f) => {
    if (!f.buffer || !f.buffer.length) throw new inbox.InboxError(`"${f.fileName}" is empty`);
    if (f.buffer.length > MAX_FILE_BYTES) throw new inbox.InboxError(`"${f.fileName}" is larger than 16 MB`);
    return { ...f, size: f.buffer.length, storagePath: inbox.saveFile(f.buffer, f.fileName) };
  });
}

// A private note: only the team sees it. "@username" alerts that person.
async function addNote(user, conv, text) {
  const body = String(text || '').trim();
  if (!body) throw new inbox.InboxError('Write the note first');
  const id = await inbox.addMessage({ conversationId: conv.id, direction: 'out', isPrivate: true, kind: 'note', body, status: 'sent', senderUserId: user.id });
  await inbox.notifyMentions(conv, id, body, user);
  return id;
}

// A normal reply: text and/or files. WhatsApp sends each file as its own message.
async function sendReply(user, conv, { text = '', files = [], subject = '' } = {}) {
  const body = String(text || '').trim();
  if (!body && !files.length) throw new inbox.InboxError('Write a message or attach a file');
  const stored = storeFiles(files);

  if (conv.channel === 'whatsapp') {
    if (!inbox.replyWindow(conv).open) {
      throw new inbox.InboxError('WhatsApp allows free replies only within 24 hours of the visitor\'s last message. Send a template instead.', 409);
    }
    const ids = [];
    if (body) {
      const id = await inbox.addMessage({ conversationId: conv.id, direction: 'out', kind: 'text', body, status: 'pending', senderUserId: user.id });
      ids.push(id);
      try {
        const wid = await whatsapp.sendText(conv.contact_phone, body);
        await inbox.markMessage(id, { external_id: wid, status: 'sent', error: '' });
      } catch (err) {
        await inbox.markMessage(id, { status: 'failed', error: err.message.slice(0, 500) });
        if (!channelError(err)) throw err;
      }
    }
    for (const f of stored) {
      const id = await inbox.addMessage({ conversationId: conv.id, direction: 'out', kind: whatsapp.mediaKind(f.mime), body: '', status: 'pending', senderUserId: user.id, attachments: [f] });
      ids.push(id);
      try {
        const wid = await whatsapp.sendFile(conv.contact_phone, { buffer: f.buffer, mime: f.mime, fileName: f.fileName });
        await inbox.markMessage(id, { external_id: wid, status: 'sent', error: '' });
      } catch (err) {
        await inbox.markMessage(id, { status: 'failed', error: err.message.slice(0, 500) });
        if (!channelError(err)) throw err;
      }
    }
    return ids;
  }

  // Email: one message with every file attached, in the same thread as before.
  const thread = await email.threadFor(conv);
  const subj = String(subject || '').trim() || email.replySubject(thread.subject) || 'Following up on your visit';
  const id = await inbox.addMessage({ conversationId: conv.id, direction: 'out', kind: 'email', body, subject: subj, status: 'pending', senderUserId: user.id, attachments: stored });
  try {
    const mid = await email.send({
      to: conv.contact_email,
      subject: subj,
      text: body,
      attachments: stored,
      inReplyTo: thread.inReplyTo,
      references: thread.references,
      senderName: await senderName(user.id),
    });
    await inbox.markMessage(id, { external_id: mid, status: 'sent', error: '' });
  } catch (err) {
    await inbox.markMessage(id, { status: 'failed', error: err.message.slice(0, 500) });
    if (!channelError(err)) throw err;
  }
  return [id];
}

// An approved WhatsApp template (the only kind of message allowed outside the 24-hour window).
async function sendTemplate(user, conv, { name, language = 'en', params = [], headerDocument = null, attachment = null }) {
  if (conv.channel !== 'whatsapp') throw new inbox.InboxError('Templates are for WhatsApp conversations');
  const tpl = await whatsapp.approvedTemplate(name, language);
  const values = (params || []).map((v) => String(v ?? ''));
  const needed = (String(tpl.body || '').match(/\{\{\s*\d+\s*\}\}/g) || []).length;
  if (values.length < needed || values.slice(0, needed).some((v) => !v.trim())) {
    throw new inbox.InboxError(`Fill in all ${needed} blank${needed === 1 ? '' : 's'} of the template`);
  }
  if (String(tpl.header_format || '').toUpperCase() === 'DOCUMENT' && !headerDocument) {
    throw new inbox.InboxError('This template needs a document. Send it from Quotes & invoices.');
  }
  const body = whatsapp.renderTemplateText(tpl.body, values) || `Template: ${tpl.name}`;
  const id = await inbox.addMessage({
    conversationId: conv.id,
    direction: 'out',
    kind: 'template',
    body,
    templateName: tpl.name,
    status: 'pending',
    senderUserId: user ? user.id : null,
    attachments: attachment ? [attachment] : [],
  });
  try {
    const wid = await whatsapp.sendTemplate(conv.contact_phone, { name: tpl.name, language: tpl.language, bodyParams: values.slice(0, needed), headerDocument });
    await inbox.markMessage(id, { external_id: wid, status: 'sent', error: '' });
    return { id, sent: true };
  } catch (err) {
    await inbox.markMessage(id, { status: 'failed', error: err.message.slice(0, 500) });
    if (!channelError(err)) throw err;
    return { id, sent: false, error: err.message };
  }
}

// One file with a caption as a single WhatsApp message (a quotation PDF). Inside the 24-hour window only.
async function sendWhatsAppDocument(user, conv, { buffer, fileName, mime = 'application/pdf', caption = '' }) {
  if (!inbox.replyWindow(conv).open) throw new inbox.InboxError('The 24-hour WhatsApp window is closed', 409);
  const [stored] = storeFiles([{ buffer, fileName, mime }]);
  const id = await inbox.addMessage({ conversationId: conv.id, direction: 'out', kind: 'document', body: caption, status: 'pending', senderUserId: user ? user.id : null, attachments: [stored] });
  try {
    const wid = await whatsapp.sendFile(conv.contact_phone, { buffer, mime, fileName, caption });
    await inbox.markMessage(id, { external_id: wid, status: 'sent', error: '' });
    return { id, sent: true };
  } catch (err) {
    await inbox.markMessage(id, { status: 'failed', error: err.message.slice(0, 500) });
    if (!channelError(err)) throw err;
    return { id, sent: false, error: err.message };
  }
}

// An email sent by LISCO itself (welcome email), not typed in the inbox. It is kept as an automatic
// message (no sender), like the WhatsApp welcome, so no one's list says "You:" for it; `userId`
// (the visitor's salesperson) only gives the From name.
async function sendSystemEmail(conv, { subject, text, attachments = [], userId = null }) {
  const stored = storeFiles(attachments);
  const id = await inbox.addMessage({ conversationId: conv.id, direction: 'out', kind: 'email', body: text, subject, status: 'pending', senderUserId: null, attachments: stored });
  try {
    const mid = await email.send({ to: conv.contact_email, subject, text, attachments: stored, senderName: await senderName(userId) });
    await inbox.markMessage(id, { external_id: mid, status: 'sent', error: '' });
    return { id, sent: true };
  } catch (err) {
    await inbox.markMessage(id, { status: 'failed', error: err.message.slice(0, 500) });
    if (!channelError(err)) throw err;
    return { id, sent: false, error: err.message };
  }
}

module.exports = { addNote, sendReply, sendTemplate, sendWhatsAppDocument, sendSystemEmail, storeFiles, channelError, MAX_FILE_BYTES };
