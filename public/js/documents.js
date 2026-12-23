// Quotations and proforma invoices: the form, live GST totals and the documents list for a visitor.
// Shared by the admin and the salesperson app. Call LiscoDocs.init({ token, toast, isAdmin, openSettings }) first.
(() => {
  const cfg = { token: () => '', toast: () => {}, isAdmin: false, openSettings: null };
  const GST_RATES = [0, 0.25, 3, 5, 12, 18, 28, 40];
  const TYPE_LABEL = { quotation: 'Quotation', proforma: 'Proforma invoice' };
  const STATUS = {
    created: ['Not sent', 'docs-badge-gray'],
    sent: ['Sent', 'docs-badge-blue'],
    delivered: ['Delivered', 'docs-badge-green'],
    read: ['Read', 'docs-badge-green'],
    failed: ['Not delivered', 'docs-badge-red'],
  };

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
  const inr = (n) => `\u20b9${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const fmtDate = (s) => {
    if (!s) return '';
    const d = new Date(String(s).replace(' ', 'T') + (String(s).length > 10 ? 'Z' : 'T00:00:00'));
    return Number.isNaN(d.getTime()) ? String(s) : d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
  };

  async function api(path, opts = {}) {
    const res = await fetch(path, {
      method: opts.method || 'GET',
      headers: { Authorization: `Bearer ${cfg.token()}`, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok && !opts.allowError) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return { ok: res.ok, status: res.status, data };
  }

  async function openPdf(id, download) {
    // Opened via fetch because the PDF needs the sign-in token, which a plain link cannot carry.
    const win = download ? null : window.open('', '_blank');
    try {
      const res = await fetch(`/api/documents/${id}/pdf${download ? '?download=1' : ''}`, { headers: { Authorization: `Bearer ${cfg.token()}` } });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Could not open the PDF');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const name = (res.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/)?.[1] || 'document.pdf';
      if (win) {
        win.location.href = url;
      } else {
        const a = document.createElement('a');
        a.href = url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (err) {
      if (win) win.close();
      cfg.toast(err.message, true);
    }
  }

  function statusBadge(doc) {
    const [label, cls] = STATUS[doc.status] || [doc.status, 'docs-badge-gray'];
    return `<span class="docs-badge ${cls}" ${doc.error ? `title="${esc(doc.error)}"` : ''}>${esc(label)}</span>`;
  }

  // ---------------------------------------------------------------------------
  // The form
  // ---------------------------------------------------------------------------

  function supplyFor(state, draft) {
    const chosen = state.supplyType;
    if (chosen !== 'auto') return chosen;
    const country = String(draft.enquiry.country || '').trim().toLowerCase();
    if (country && !['india', 'in', 'bharat'].includes(country)) return 'export';
    const gst = String(state.customer.gstin || '').trim().toUpperCase();
    let custState = state.customer.state;
    if (/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gst)) {
      const code = gst.slice(0, 2);
      custState = draft.stateCodes?.[code] || custState;
    }
    if (!draft.sellerState || !custState) return 'intra';
    return draft.sellerState.toLowerCase() === String(custState).toLowerCase() ? 'intra' : 'inter';
  }

  function totals(state, supply) {
    let subtotal = 0; let taxable = 0; let tax = 0; let cgst = 0;
    for (const it of state.items) {
      const gross = round2(Number(it.quantity || 0) * Number(it.unit_price || 0));
      const t = round2(gross * (1 - Number(it.discount_pct || 0) / 100));
      const rate = supply === 'export' ? 0 : Number(it.gst_rate || 0);
      const lineTax = round2(t * rate / 100);
      subtotal += gross; taxable += t; tax += lineTax; cgst += round2(lineTax / 2);
      it._amount = round2(t + lineTax);
    }
    subtotal = round2(subtotal); taxable = round2(taxable); tax = round2(tax); cgst = round2(cgst);
    const exact = round2(taxable + tax);
    const grand = Math.round(exact);
    return {
      subtotal, discount: round2(subtotal - taxable), taxable,
      cgst: supply === 'intra' ? cgst : 0, sgst: supply === 'intra' ? round2(tax - cgst) : 0, igst: supply === 'inter' ? tax : 0,
      roundOff: round2(grand - exact), grand,
    };
  }

  function overlay(html) {
    const el = document.createElement('div');
    el.className = 'docs-overlay';
    el.innerHTML = `<div class="docs-sheet" role="dialog" aria-modal="true">${html}</div>`;
    document.body.appendChild(el);
    document.body.classList.add('docs-open');
    const close = () => {
      el.remove();
      if (!document.querySelector('.docs-overlay')) document.body.classList.remove('docs-open');
    };
    el.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
    return { el, close };
  }

  async function openComposer({ type, enquiryId, fromId, onDone }) {
    let draft;
    try {
      const q = fromId ? `type=${type}&fromId=${fromId}` : `type=${type}&enquiryId=${enquiryId}`;
      draft = (await api(`/api/documents/draft?${q}`)).data;
    } catch (err) {
      cfg.toast(err.message, true);
      return;
    }
    draft.stateCodes = Object.fromEntries(Object.entries(STATE_CODES));
    const state = {
      customer: { ...draft.customer },
      items: draft.items.map((i) => ({ ...i })),
      supplyType: draft.supplyType || 'auto',
      validUntil: draft.validUntil || '',
      notes: draft.notes || '',
      terms: draft.terms || '',
    };
    if (!state.items.length) state.items.push({ product_id: null, name: '', hsn_code: '', quantity: 1, unit_label: 'Unit', unit_price: 0, discount_pct: 0, gst_rate: 18 });

    const title = `New ${TYPE_LABEL[type].toLowerCase()}`;
    const { el, close } = overlay(`
      <div class="docs-head">
        <div>
          <div class="docs-title">${esc(title)}</div>
          <div class="docs-sub">${esc(draft.enquiry.code)}${fromId ? ' &middot; from a quotation' : ''}</div>
        </div>
        <button type="button" class="docs-x" data-act="close" aria-label="Close">&times;</button>
      </div>
      <div class="docs-body">
        ${draft.settingsMissing.length ? `<div class="docs-warn">Company details missing: ${esc(draft.settingsMissing.join(', '))}. The PDF will show blanks there.
          ${cfg.isAdmin && cfg.openSettings ? '<button type="button" class="docs-link" data-act="settings">Open billing settings</button>' : 'Ask an admin to fill in Billing settings.'}</div>` : ''}
        <div class="docs-error hidden" data-el="error" role="alert"></div>

        <section class="docs-section">
          <h4>Customer</h4>
          <div class="docs-grid">
            <label>Company<input data-c="company" maxlength="200" value="${esc(state.customer.company)}"></label>
            <label>Contact name<input data-c="name" maxlength="160" value="${esc(state.customer.name)}"></label>
            <label><span class="docs-lbl">GSTIN <span class="docs-hint">optional</span></span><input data-c="gstin" maxlength="15" placeholder="27ABCDE1234F1Z5" value="${esc(state.customer.gstin)}" style="text-transform:uppercase"></label>
            <label>State
              <input data-c="state" list="docsStates" maxlength="60" value="${esc(state.customer.state)}">
              <datalist id="docsStates">${draft.states.map((s) => `<option value="${esc(s)}">`).join('')}</datalist>
            </label>
            <label class="docs-span2">Address<textarea data-c="address" rows="2" maxlength="400">${esc(state.customer.address)}</textarea></label>
            <label>Phone<input data-c="phone" maxlength="40" value="${esc(state.customer.phone)}"></label>
            <label>Email<input data-c="email" type="email" maxlength="160" value="${esc(state.customer.email)}"></label>
          </div>
        </section>

        <section class="docs-section">
          <div class="docs-row-between">
            <h4>Items</h4>
            <label class="docs-inline">Tax
              <select data-el="supply">
                <option value="auto">Automatic</option>
                <option value="intra">Within state (CGST + SGST)</option>
                <option value="inter">Other state (IGST)</option>
                <option value="export">Export (no GST)</option>
              </select>
            </label>
          </div>
          <div class="docs-supply-note" data-el="supplyNote"></div>
          <div data-el="items"></div>
          <div class="docs-add">
            <select data-el="addProduct"><option value="">+ Add a product&hellip;</option>${draft.products.map((p) => `<option value="${p.id}">${esc(p.name)} (${inr(p.unit_price)})</option>`).join('')}</select>
            <button type="button" class="docs-btn docs-btn-ghost" data-act="addCustom">+ Custom line</button>
          </div>
        </section>

        <section class="docs-section docs-totals" data-el="totals"></section>

        <section class="docs-section">
          <div class="docs-grid">
            <label>${type === 'proforma' ? 'Pay by' : 'Valid until'}<input type="date" data-f="validUntil" value="${esc(state.validUntil)}"></label>
            <label class="docs-span2"><span class="docs-lbl">Notes <span class="docs-hint">shown on the PDF</span></span><textarea data-f="notes" rows="2" maxlength="4000">${esc(state.notes)}</textarea></label>
          </div>
          <details class="docs-terms"><summary>Terms and conditions</summary><textarea data-f="terms" rows="5" maxlength="4000">${esc(state.terms)}</textarea></details>
        </section>
      </div>
      <div class="docs-foot">
        <button type="button" class="docs-btn docs-btn-ghost" data-act="save">Save &amp; download PDF</button>
        <button type="button" class="docs-btn docs-btn-ghost" data-act="sendEmail" ${draft.canSendEmail ? '' : 'disabled title="Add the customer\'s email address to send it by email"'}>Save &amp; email</button>
        <button type="button" class="docs-btn docs-btn-primary" data-act="send" ${draft.canSendWhatsApp ? '' : 'disabled title="This visitor has no WhatsApp number or did not agree to WhatsApp messages"'}>Save &amp; send on WhatsApp</button>
      </div>
    `);

    const $ = (sel) => el.querySelector(sel);
    $('[data-el="supply"]').value = state.supplyType;

    const renderItems = () => {
      $('[data-el="items"]').innerHTML = state.items.map((it, i) => `
        <div class="docs-item" data-i="${i}">
          <label class="docs-item-name">Item<input data-k="name" maxlength="200" value="${esc(it.name)}"></label>
          <label>HSN<input data-k="hsn_code" maxlength="20" inputmode="numeric" value="${esc(it.hsn_code)}"></label>
          <label>Qty<input data-k="quantity" type="number" min="0.01" step="any" inputmode="decimal" value="${esc(it.quantity)}"></label>
          <label>Unit<input data-k="unit_label" maxlength="40" value="${esc(it.unit_label)}"></label>
          <label>Rate (\u20b9)<input data-k="unit_price" type="number" min="0" step="any" inputmode="decimal" value="${esc(it.unit_price)}"></label>
          <label>Disc %<input data-k="discount_pct" type="number" min="0" max="100" step="any" inputmode="decimal" value="${esc(it.discount_pct)}"></label>
          <label>GST %<select data-k="gst_rate">${Array.from(new Set([...GST_RATES, Number(it.gst_rate)])).sort((a, b) => a - b).map((r) => `<option value="${r}" ${Number(it.gst_rate) === r ? 'selected' : ''}>${r}%</option>`).join('')}</select></label>
          <div class="docs-item-amount"><span>Amount</span><b data-el="amt${i}"></b></div>
          <button type="button" class="docs-item-remove" data-remove="${i}" aria-label="Remove item" ${state.items.length === 1 ? 'disabled' : ''}>&times;</button>
        </div>`).join('');
      renderTotals();
    };

    const renderTotals = () => {
      const supply = supplyFor(state, draft);
      const t = totals(state, supply);
      state.items.forEach((it, i) => { const b = $(`[data-el="amt${i}"]`); if (b) b.textContent = inr(it._amount); });
      const note = {
        intra: 'CGST + SGST: the customer is in your state',
        inter: 'IGST: the customer is in another state',
        export: 'No GST: export outside India',
      }[supply];
      const unknownState = supply === 'intra' && !String(state.customer.state || '').trim() && !String(state.customer.gstin || '').trim();
      $('[data-el="supplyNote"]').textContent = state.supplyType !== 'auto'
        ? note
        : (unknownState ? 'Automatic: the customer\'s state is not filled in, so CGST + SGST is assumed. Enter the state or GSTIN to be sure.' : `Automatic: ${note}`);
      const row = (k, v, cls = '') => `<div class="docs-total-row ${cls}"><span>${k}</span><b>${v}</b></div>`;
      $('[data-el="totals"]').innerHTML = [
        row('Subtotal', inr(t.subtotal)),
        t.discount ? row('Discount', `- ${inr(t.discount)}`) : '',
        row('Taxable value', inr(t.taxable)),
        supply === 'intra' ? row('CGST', inr(t.cgst)) + row('SGST', inr(t.sgst)) : '',
        supply === 'inter' ? row('IGST', inr(t.igst)) : '',
        t.roundOff ? row('Round off', inr(t.roundOff)) : '',
        row('Total', inr(t.grand), 'docs-total-grand'),
      ].join('');
    };

    el.addEventListener('input', (e) => {
      const t = e.target;
      if (t.dataset.c) state.customer[t.dataset.c] = t.value;
      else if (t.dataset.f) state[t.dataset.f] = t.value;
      else if (t.dataset.k) {
        const i = Number(t.closest('.docs-item').dataset.i);
        state.items[i][t.dataset.k] = ['name', 'hsn_code', 'unit_label'].includes(t.dataset.k) ? t.value : t.value;
      } else return;
      renderTotals();
    });
    el.addEventListener('change', (e) => {
      const t = e.target;
      if (t.dataset.el === 'supply') { state.supplyType = t.value; renderTotals(); }
      if (t.dataset.k === 'gst_rate') {
        state.items[Number(t.closest('.docs-item').dataset.i)].gst_rate = Number(t.value);
        renderTotals();
      }
      if (t.dataset.el === 'addProduct' && t.value) {
        const p = draft.products.find((x) => String(x.id) === t.value);
        if (p) {
          const blank = state.items.length === 1 && !state.items[0].name;
          const line = { product_id: p.id, name: p.name, hsn_code: p.hsn_code || '', quantity: 1, unit_label: p.unit_label || 'Unit', unit_price: Number(p.unit_price), discount_pct: 0, gst_rate: Number(p.gst_rate) };
          if (blank) state.items[0] = line; else state.items.push(line);
          renderItems();
        }
        t.value = '';
      }
    });

    const showError = (msg) => {
      const box = $('[data-el="error"]');
      box.textContent = msg;
      box.classList.toggle('hidden', !msg);
      if (msg) box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    };

    const submit = async (send, channel = 'whatsapp') => {
      showError('');
      const buttons = el.querySelectorAll('.docs-foot button');
      buttons.forEach((b) => { b.disabled = true; });
      const clicked = $(`[data-act="${send ? (channel === 'email' ? 'sendEmail' : 'send') : 'save'}"]`);
      const label = clicked.textContent;
      clicked.textContent = send ? 'Sending\u2026' : 'Saving\u2026';
      try {
        const body = {
          type,
          ...(fromId ? { fromId } : { enquiryId }),
          customer: state.customer,
          items: state.items.map(({ _amount, ...rest }) => rest),
          supplyType: state.supplyType,
          validUntil: state.validUntil,
          notes: state.notes,
          terms: state.terms,
          send,
          channel,
        };
        const { data } = await api('/api/documents', { method: 'POST', body });
        const doc = data.document;
        close();
        if (send && data.send && !data.send.sent) {
          cfg.toast(`${doc.number} saved, but not sent: ${data.send.error}`, true);
        } else if (send) {
          cfg.toast(`${doc.number} sent ${channel === 'email' ? 'by email' : 'on WhatsApp'}`);
        } else {
          cfg.toast(`${doc.number} saved`);
          openPdf(doc.id, true);
        }
        if (onDone) onDone(doc);
      } catch (err) {
        showError(err.message);
        buttons.forEach((b) => { b.disabled = false; });
        if (!draft.canSendWhatsApp) $('[data-act="send"]').disabled = true;
        if (!draft.canSendEmail && !state.customer.email) $('[data-act="sendEmail"]').disabled = true;
        clicked.textContent = label;
      }
    };

    el.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      const remove = e.target.closest('[data-remove]');
      if (remove && !remove.disabled) {
        state.items.splice(Number(remove.dataset.remove), 1);
        renderItems();
        return;
      }
      if (act === 'close') close();
      if (act === 'settings') { close(); cfg.openSettings(); }
      if (act === 'addCustom') {
        state.items.push({ product_id: null, name: '', hsn_code: '', quantity: 1, unit_label: 'Unit', unit_price: 0, discount_pct: 0, gst_rate: 18 });
        renderItems();
        el.querySelector(`.docs-item[data-i="${state.items.length - 1}"] [data-k="name"]`)?.focus();
      }
      if (act === 'save') submit(false);
      if (act === 'send') submit(true, 'whatsapp');
      if (act === 'sendEmail') {
        if (!state.customer.email) { showError('Add the customer email address first'); return; }
        submit(true, 'email');
      }
    });
    el.addEventListener('click', (e) => { if (e.target === el) close(); });

    renderItems();
    $('[data-c="company"]').focus();
  }

  // ---------------------------------------------------------------------------
  // Actions shared by every list
  // ---------------------------------------------------------------------------

  async function send(doc, after, channel = 'whatsapp') {
    try {
      const { data } = await api(`/api/documents/${doc.id}/send`, { method: 'POST', body: { channel }, allowError: true });
      if (data.send && data.send.sent) cfg.toast(`${doc.number} sent ${channel === 'email' ? 'by email' : 'on WhatsApp'}`);
      else cfg.toast(data.error || 'Could not send', true);
    } catch (err) {
      cfg.toast(err.message, true);
    }
    if (after) after();
  }

  function rowActions(doc) {
    return `
      <button type="button" class="docs-btn docs-btn-ghost docs-btn-sm" data-doc-act="pdf" data-id="${doc.id}">PDF</button>
      <button type="button" class="docs-btn docs-btn-ghost docs-btn-sm" data-doc-act="send" data-id="${doc.id}" title="Send on WhatsApp">${doc.status === 'created' ? 'WhatsApp' : 'WhatsApp again'}</button>
      ${doc.customer && doc.customer.email ? `<button type="button" class="docs-btn docs-btn-ghost docs-btn-sm" data-doc-act="email" data-id="${doc.id}" title="Send by email to ${esc(doc.customer.email)}">Email</button>` : ''}
      ${doc.type === 'quotation' ? `<button type="button" class="docs-btn docs-btn-ghost docs-btn-sm" data-doc-act="proforma" data-id="${doc.id}">Make proforma</button>` : ''}`;
  }

  function bindActions(container, docsById, refresh) {
    container.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-doc-act]');
      if (!btn) return;
      const doc = docsById.get(Number(btn.dataset.id));
      if (!doc) return;
      if (btn.dataset.docAct === 'pdf') openPdf(doc.id, false);
      if (btn.dataset.docAct === 'send' || btn.dataset.docAct === 'email') {
        btn.disabled = true;
        btn.textContent = 'Sending\u2026';
        await send(doc, refresh, btn.dataset.docAct === 'email' ? 'email' : 'whatsapp');
      }
      if (btn.dataset.docAct === 'proforma') openComposer({ type: 'proforma', fromId: doc.id, onDone: refresh });
    });
  }

  // Documents of one visitor, with buttons to make new ones. Used in the enquiry details.
  async function renderEnquiryPanel(container, enquiryId) {
    const docsById = new Map();
    const draw = async () => {
      let list = [];
      try {
        list = (await api(`/api/documents?enquiryId=${enquiryId}`)).data.documents || [];
      } catch (err) {
        container.innerHTML = `<div class="docs-empty">${esc(err.message)}</div>`;
        return;
      }
      docsById.clear();
      list.forEach((d) => docsById.set(d.id, d));
      container.innerHTML = `
        <div class="docs-panel">
          <div class="docs-panel-actions">
            <button type="button" class="docs-btn docs-btn-primary docs-btn-sm" data-new="quotation">+ Quotation</button>
            <button type="button" class="docs-btn docs-btn-ghost docs-btn-sm" data-new="proforma">+ Proforma invoice</button>
          </div>
          ${list.length ? list.map((d) => `
            <div class="docs-card">
              <div class="docs-card-top">
                <div><b>${esc(d.number)}</b><span class="docs-muted"> &middot; ${esc(d.typeLabel)}</span></div>
                ${statusBadge(d)}
              </div>
              <div class="docs-card-meta"><b>${inr(d.totals.grand)}</b><span class="docs-muted">${esc(fmtDate(d.createdAt))}${d.sentAt ? ` &middot; sent ${esc(fmtDate(d.sentAt))}` : ''}</span></div>
              ${d.error ? `<div class="docs-card-error">${esc(d.error)}</div>` : ''}
              <div class="docs-card-actions">${rowActions(d)}</div>
            </div>`).join('') : '<div class="docs-empty">No quotations or proforma invoices yet.</div>'}
        </div>`;
      container.querySelectorAll('[data-new]').forEach((b) => b.addEventListener('click', () => openComposer({ type: b.dataset.new, enquiryId, onDone: draw })));
    };
    bindActions(container, docsById, draw);
    await draw();
  }

  const STATE_CODES = {
    '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand', '06': 'Haryana',
    '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh', '13': 'Nagaland',
    '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand',
    '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat', '26': 'Dadra and Nagar Haveli and Daman and Diu',
    '27': 'Maharashtra', '29': 'Karnataka', '30': 'Goa', '31': 'Lakshadweep', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry',
    '35': 'Andaman and Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh', '97': 'Other Territory',
  };

  window.LiscoDocs = {
    init(options) { Object.assign(cfg, options || {}); },
    openComposer,
    renderEnquiryPanel,
    openPdf,
    send,
    statusBadge,
    rowActions,
    bindActions,
    inr,
    fmtDate,
    esc,
  };
})();
