// A stand-in for Meta's Graph API, so tests can send WhatsApp messages without reaching Meta.
// It records every call, answers message sends with a fresh wamid, serves templates, and can be
// told to fail the next request the way Meta does.
const http = require('node:http');
const crypto = require('node:crypto');

async function startFakeMeta({ templates = [] } = {}) {
  const state = {
    calls: [],
    templates: [...templates],
    failNext: null,
    health: 'AVAILABLE',
    media: new Map(),
  };
  let seq = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://fake');
      const call = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization, body: null };
      try { call.body = JSON.parse(raw.toString('utf8')); } catch { call.body = null; }
      if (/multipart\/form-data/.test(req.headers['content-type'] || '')) call.multipart = raw.toString('latin1');
      state.calls.push(call);
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

      if (state.failNext) {
        const f = state.failNext;
        state.failNext = null;
        return send(f.status || 400, { error: { message: f.message || 'Failed', code: f.code || 100, error_user_title: f.title } });
      }
      const p = url.pathname.replace(/^\/v[\d.]+/, '');
      if (req.method === 'POST' && /^\/\d+\/messages$/.test(p)) {
        seq += 1;
        return send(200, { messaging_product: 'whatsapp', contacts: [{ wa_id: call.body?.to }], messages: [{ id: `wamid.FAKE${seq}` }] });
      }
      if (req.method === 'POST' && /^\/\d+\/media$/.test(p)) {
        seq += 1;
        return send(200, { id: `media${seq}` });
      }
      if (/^\/\d+\/message_templates$/.test(p)) {
        if (req.method === 'GET') return send(200, { data: state.templates, paging: {} });
        const t = call.body || {};
        state.templates.push({ name: t.name, language: t.language, category: t.category, status: 'PENDING', components: t.components || [] });
        return send(200, { id: `tpl${state.templates.length}`, status: 'PENDING', category: t.category });
      }
      // Media the visitor sent: info first, then the file itself.
      if (req.method === 'GET' && /^\/media-file\//.test(url.pathname)) {
        const m = state.media.get(url.pathname.split('/').pop());
        if (!m) return send(404, { error: { message: 'no media' } });
        res.writeHead(200, { 'Content-Type': m.mime });
        return res.end(m.buffer);
      }
      if (req.method === 'GET' && state.media.has(p.slice(1))) {
        const id = p.slice(1);
        return send(200, { url: `${baseUrl}/media-file/${id}`, mime_type: state.media.get(id).mime });
      }
      if (req.method === 'GET' && /^\/\d+$/.test(p)) {
        return send(200, { display_phone_number: '+1 555-000-0000', verified_name: 'Test Business', quality_rating: 'GREEN', health_status: { can_send_message: state.health, entities: [] } });
      }
      return send(404, { error: { message: `Not faked: ${req.method} ${url.pathname}` } });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  return {
    url: baseUrl,
    state,
    sends: () => state.calls.filter((c) => c.method === 'POST' && /\/messages$/.test(c.path)).map((c) => c.body),
    addMedia(id, buffer, mime) { state.media.set(id, { buffer, mime }); },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// Points LISCO's WhatsApp settings at the fake and returns a function that restores them.
function useFakeMeta(config, fake, overrides = {}) {
  const saved = { ...config.whatsapp };
  Object.assign(config.whatsapp, {
    phoneNumberId: '1500000000001',
    accessToken: 'fake-token',
    wabaId: '2800000000001',
    appSecret: 'fake-app-secret',
    verifyToken: 'fake-verify-token',
    graphUrl: fake.url,
    ...overrides,
  });
  return () => Object.assign(config.whatsapp, saved);
}

// Signs a webhook body the way Meta does (X-Hub-Signature-256).
function signWebhook(secret, body) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
}

function template(name, text, { status = 'APPROVED', language = 'en', category = 'UTILITY', documentHeader = false } = {}) {
  const components = [{ type: 'BODY', text }];
  if (documentHeader) components.unshift({ type: 'HEADER', format: 'DOCUMENT' });
  return { name, language, status, category, components };
}

module.exports = { startFakeMeta, useFakeMeta, signWebhook, template };
