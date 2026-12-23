// Admin sales screens: Customers, Payments, GST rates, Currencies, Print templates and CSV import.
// Call LiscoSalesAdmin.init({ token, toast, openEnquiry }) once; admin.js calls a page function
// (customers(), payments() ...) each time that page is shown.
(() => {
  const cfg = { token: () => '', toast: () => {}, openEnquiry: null };
  const D = () => window.LiscoDocs;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const mount = (name) => document.querySelector(`[data-mount="${name}"]`);
  const today = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  const PAY_MODES = { bank: 'Bank transfer', upi: 'UPI', cheque: 'Cheque', cash: 'Cash', card: 'Card', other: 'Other' };

  async function api(path, opts = {}) {
    const isForm = opts.body instanceof FormData;
    const res = await fetch(path, {
      method: opts.method || 'GET',
      headers: { Authorization: `Bearer ${cfg.token()}`, ...(opts.body && !isForm ? { 'Content-Type': 'application/json' } : {}) },
      body: opts.body ? (isForm ? opts.body : JSON.stringify(opts.body)) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  async function download(path, name) {
    const res = await fetch(path, { headers: { Authorization: `Bearer ${cfg.token()}` } });
    if (!res.ok) { cfg.toast((await res.json().catch(() => ({}))).error || 'Could not download', true); return; }
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement('a');
    a.href = url;
    a.download = (res.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/)?.[1] || name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  async function openPdfBlob(path) {
    const win = window.open('', '_blank');
    try {
      const res = await fetch(path, { headers: { Authorization: `Bearer ${cfg.token()}` } });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Could not open the PDF');
      win.location.href = URL.createObjectURL(await res.blob());
    } catch (err) {
      if (win) win.close();
      cfg.toast(err.message, true);
    }
  }

  const money = (n, code = 'INR') => {
    if (code === 'INR') return D().inr(n);
    return `${code} ${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  };
  const inrShort = (n) => `\u20b9${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;

  // A centred pop-up (form) or a right-hand panel (details), both on the documents overlay.
  // `panel` ({ key, id }) gives a details panel its own address and Back step (see LiscoPanels).
  function sheet(html, { size = '', side = false, guard = true, panel = null } = {}) {
    const el = document.createElement('div');
    el.className = `docs-overlay${side ? ' docs-overlay-side' : ''}`;
    el.innerHTML = `<div class="docs-sheet ${size ? `docs-sheet-${size}` : ''}" role="dialog" aria-modal="true" ${guard ? '' : 'data-no-guard'}>${html}</div>`;
    document.body.appendChild(el);
    document.body.classList.add('docs-open');
    // The unsaved-changes guard (unsaved.js) asks first when a [data-act="close"] click, a backdrop
    // click or Esc would throw away typing in this pop-up.
    const remove = () => {
      el.remove();
      if (!document.querySelector('.docs-overlay')) document.body.classList.remove('docs-open');
    };
    const close = () => {
      remove();
      if (panel && window.LiscoPanels) window.LiscoPanels.closed(panel.key);
      return true;
    };
    if (panel && window.LiscoPanels) window.LiscoPanels.opened(panel.key, panel.id, remove, el);
    el.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } });
    el.addEventListener('mousedown', (e) => { if (e.target === el) el.dataset.downOnBackdrop = '1'; else delete el.dataset.downOnBackdrop; });
    el.addEventListener('click', (e) => {
      if (e.target === el && el.dataset.downOnBackdrop) close();
      if (e.target.closest('[data-act="close"]')) close();
    });
    setTimeout(() => (el.querySelector('[autofocus]') || el.querySelector('input, select, textarea, button'))?.focus(), 30);
    return { el, close, $: (sel) => el.querySelector(sel) };
  }

  const head = (title, sub = '') => `
    <div class="docs-head"><div><div class="docs-title">${title}</div>${sub ? `<div class="docs-sub">${sub}</div>` : ''}</div>
    <button type="button" class="docs-x" data-act="close" aria-label="Close">&times;</button></div>`;

  function formError(s, msg) {
    const box = s.$('[data-el="error"]');
    box.textContent = msg || '';
    box.classList.toggle('hidden', !msg);
  }

  // Runs a save from a pop-up: disables its button, shows the error inside the pop-up.
  async function saving(s, btn, fn) {
    formError(s, '');
    btn.disabled = true;
    const label = btn.textContent;
    btn.textContent = 'Saving\u2026';
    try {
      await fn();
    } catch (err) {
      formError(s, err.message);
      btn.disabled = false;
      btn.textContent = label;
    }
  }

  function confirmBox(title, message, label = 'Confirm', danger = false) {
    return new Promise((resolve) => {
      const s = sheet(`${head(esc(title))}<div class="docs-body"><p class="sa-confirm-text">${esc(message)}</p></div>
        <div class="docs-foot"><button type="button" class="docs-btn docs-btn-ghost" data-act="no">Cancel</button>
        <button type="button" class="docs-btn ${danger ? 'docs-btn-danger' : 'docs-btn-primary'}" data-act="yes">${esc(label)}</button></div>`, { size: 'sm', guard: false });
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } s.close(true); };
      s.el.addEventListener('click', (e) => {
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (act) finish(act === 'yes');
      });
      new MutationObserver((_, obs) => { if (!s.el.isConnected) { obs.disconnect(); if (!done) { done = true; resolve(false); } } }).observe(document.body, { childList: true });
    });
  }

  const empty = (text, cols) => `<tr><td colspan="${cols}" class="empty-state">${text}</td></tr>`;

  // ===========================================================================
  // CUSTOMERS
  // ===========================================================================
  const cust = { search: '', due: false, timer: null, built: false };

  async function customers() {
    const root = mount('customers');
    if (!cust.built) {
      cust.built = true;
      root.innerHTML = `
        <div class="view-toolbar">
          <div class="sa-toolbar-left">
            <input type="search" class="form-control" data-el="search" placeholder="Search company, contact, GSTIN, phone, email" />
            <label class="sa-check"><input type="checkbox" data-el="due"> Money due only</label>
          </div>
          <div class="sa-toolbar-right">
            <button type="button" class="btn btn-secondary sa-icon-btn" data-act="import">${window.LeadProIcon ? window.LeadProIcon('upload') : ''}Import CSV</button>
            <button type="button" class="btn btn-primary" data-act="new">+ New customer</button>
          </div>
        </div>
        <div class="card"><div class="table-wrap"><table class="table">
          <thead><tr><th>Company</th><th>GSTIN</th><th>State</th><th>Salesperson</th><th class="num">Quoted</th><th class="num">Invoiced</th><th class="num">Received</th><th class="num">Due</th></tr></thead>
          <tbody data-el="rows"></tbody></table></div></div>
        <p class="view-hint sa-foot-hint">A customer record is made automatically the first time you make a quotation for a visitor, and filled in again on the next one.</p>`;
      root.querySelector('[data-el="search"]').addEventListener('input', (e) => {
        clearTimeout(cust.timer);
        cust.timer = setTimeout(() => { cust.search = e.target.value.trim(); customers(); }, 300);
      });
      root.querySelector('[data-el="due"]').addEventListener('change', (e) => { cust.due = e.target.checked; customers(); });
      root.querySelector('[data-act="new"]').addEventListener('click', () => editCustomer(null, customers));
      root.querySelector('[data-act="import"]').addEventListener('click', () => importWizard('customers', customers));
      root.querySelector('[data-el="rows"]').addEventListener('click', (e) => {
        const tr = e.target.closest('[data-id]');
        if (tr) openCustomer(Number(tr.dataset.id));
      });
    }
    const params = new URLSearchParams();
    if (cust.search) params.set('search', cust.search);
    if (cust.due) params.set('due', '1');
    const tbody = root.querySelector('[data-el="rows"]');
    try {
      const { customers: list } = await api(`/api/customers?${params}`);
      tbody.innerHTML = list.length ? list.map((c) => `
        <tr class="row-click" data-id="${c.id}" tabindex="0">
          <td><b>${esc(c.companyName || c.contactName)}</b>${c.isActive ? '' : ' <span class="badge badge-gray">Inactive</span>'}<div class="cell-sub">${esc(c.companyName ? c.contactName : '')}${c.phone ? ` &middot; ${esc(c.phone)}` : ''}</div></td>
          <td class="mono">${esc(c.gstin) || '<span class="cell-sub">&mdash;</span>'}</td>
          <td>${esc(c.billingState || (c.country !== 'India' ? c.country : ''))}</td>
          <td>${esc(c.ownerName)}</td>
          <td class="num tabular">${inrShort(c.stats.quoted)}<div class="cell-sub">${c.stats.quotations} quote${c.stats.quotations === 1 ? '' : 's'}</div></td>
          <td class="num tabular">${inrShort(c.stats.invoiced)}</td>
          <td class="num tabular">${inrShort(c.stats.received)}</td>
          <td class="num tabular">${c.stats.due > 0 ? `<b class="sa-due">${inrShort(c.stats.due)}</b>` : '<span class="cell-sub">&mdash;</span>'}</td>
        </tr>`).join('') : empty(cust.search || cust.due ? 'No customers match.' : 'No customers yet. They appear here when you make the first quotation for a visitor, or add or import them.', 8);
    } catch (err) {
      tbody.innerHTML = empty(esc(err.message), 8);
    }
  }

  function customerForm(c = {}) {
    const v = (k) => esc(c[k] || '');
    return `
      <div class="docs-grid">
        <label class="docs-span2">Company<input data-k="company_name" maxlength="200" value="${v('companyName')}" autofocus></label>
        <label>Contact name<input data-k="contact_name" maxlength="160" value="${v('contactName')}"></label>
        <label><span class="docs-lbl">GSTIN <span class="docs-hint">optional</span></span><input data-k="gstin" maxlength="15" class="upper" value="${v('gstin')}"></label>
        <label>Phone<input data-k="phone" maxlength="40" value="${v('phone')}"></label>
        <label>Email<input data-k="email" type="email" maxlength="160" value="${v('email')}"></label>
        <label class="docs-span2">Billing address<textarea data-k="billing_address" rows="2" maxlength="400">${v('billingAddress')}</textarea></label>
        <label>Billing state<input data-k="billing_state" list="saStates" maxlength="60" value="${v('billingState')}"></label>
        <label>Country<input data-k="country" maxlength="80" value="${esc(c.country || 'India')}"></label>
        <label class="docs-span2"><span class="docs-lbl">Delivery address <span class="docs-hint">only if different</span></span><textarea data-k="shipping_address" rows="2" maxlength="400">${v('shippingAddress')}</textarea></label>
        <label>Delivery state<input data-k="shipping_state" list="saStates" maxlength="60" value="${v('shippingState')}"></label>
        <label>Quote in<select data-k="currency_code" data-currency-select>${'<option value="INR">INR</option>'}</select></label>
        <label class="docs-span2">Notes<textarea data-k="notes" rows="2" maxlength="2000">${v('notes')}</textarea></label>
      </div>
      <datalist id="saStates"></datalist>`;
  }

  async function fillFormLists(s, c = {}) {
    try {
      const [{ currencies: cur }, settings] = await Promise.all([api('/api/sales-setup/currencies'), api('/api/documents/settings')]);
      const sel = s.$('[data-currency-select]');
      sel.innerHTML = cur.filter((x) => x.isActive || x.code === c.currency).map((x) => `<option value="${x.code}">${esc(x.code)} &middot; ${esc(x.name)}</option>`).join('');
      sel.value = c.currency || 'INR';
      s.$('#saStates').innerHTML = (settings.states || []).map((st) => `<option value="${esc(st)}">`).join('');
    } catch { /* lists are a convenience */ }
  }

  function readForm(s) {
    const out = {};
    s.el.querySelectorAll('[data-k]').forEach((f) => { out[f.dataset.k] = f.value.trim(); });
    return out;
  }

  function editCustomer(c, after) {
    const s = sheet(`${head(c ? `Edit ${esc(c.companyName || c.contactName)}` : 'New customer')}
      <div class="docs-body"><div class="docs-error hidden" data-el="error" role="alert"></div>${customerForm(c || {})}</div>
      <div class="docs-foot"><button type="button" class="docs-btn docs-btn-ghost" data-act="close">Cancel</button>
      <button type="button" class="docs-btn docs-btn-primary" data-act="save">${c ? 'Save changes' : 'Add customer'}</button></div>`, { size: 'md' });
    fillFormLists(s, c || {});
    s.$('[data-act="save"]').addEventListener('click', (e) => saving(s, e.target, async () => {
      const body = readForm(s);
      const data = c ? await api(`/api/customers/${c.id}`, { method: 'PUT', body }) : await api('/api/customers', { method: 'POST', body });
      s.close(true);
      cfg.toast(c ? 'Customer saved' : 'Customer added');
      if (after) after(data.customer);
    }));
  }

  async function openCustomer(id) {
    if (window.LiscoPanels) window.LiscoPanels.opening('customer', id);
    let data;
    try {
      data = await api(`/api/customers/${id}`);
    } catch (err) {
      if (window.LiscoPanels) window.LiscoPanels.closed('customer');
      cfg.toast(err.message, true);
      return;
    }
    const c = data.customer;
    const st = c.stats;
    const s = sheet(`
      ${head(esc(c.companyName || c.contactName), [c.contactName && c.companyName ? esc(c.contactName) : '', c.gstin ? `GSTIN ${esc(c.gstin)}` : '', esc(c.ownerName)].filter(Boolean).join(' &middot; '))}
      <div class="docs-body">
        <div class="sa-stats">
          <div><span>Quoted</span><b>${inrShort(st.quoted)}</b></div>
          <div><span>Invoiced</span><b>${inrShort(st.invoiced)}</b></div>
          <div><span>Received</span><b>${inrShort(st.received)}</b></div>
          <div class="${st.due > 0 ? 'sa-stat-due' : ''}"><span>Due</span><b>${inrShort(st.due)}</b></div>
        </div>
        <div class="sa-tabs" role="tablist">
          <button type="button" class="active" data-tab="docs">Documents (${data.documents.length})</button>
          <button type="button" data-tab="enq">Enquiries (${data.enquiries.length})</button>
          <button type="button" data-tab="pay">Payments (${data.payments.length})</button>
          <button type="button" data-tab="info">Details</button>
        </div>
        <div data-pane="docs">${data.documents.length ? `<div class="sa-list">${data.documents.map((d) => `
          <button type="button" class="sa-list-row" data-doc="${d.id}">
            <span><b>${esc(d.number)}</b><small>${esc(d.typeLabel)} &middot; ${esc(D().fmtDate(d.createdAt))}</small></span>
            <span class="sa-list-right">${money(d.grand, d.currency)}${D().stageBadge({ type: d.type, stage: d.stage, stageLabel: d.stageLabel, paymentStatus: d.paymentStatus })}</span>
          </button>`).join('')}</div>` : '<div class="docs-empty">No quotations or invoices yet.</div>'}</div>
        <div data-pane="enq" class="hidden">${data.enquiries.length ? `<div class="sa-list">${data.enquiries.map((e) => `
          <button type="button" class="sa-list-row" data-enq="${e.id}">
            <span><b>${esc(e.code)}</b><small>${esc(e.exhibitionName)} &middot; ${esc(e.salespersonName)}</small></span>
            <span class="sa-list-right"><span class="cell-sub">${esc(D().fmtDate(e.createdAt))}</span></span>
          </button>`).join('')}</div>` : '<div class="docs-empty">Not linked to any enquiry.</div>'}</div>
        <div data-pane="pay" class="hidden">${data.payments.length ? `<div class="sa-list">${data.payments.map((p) => `
          <div class="sa-list-row sa-list-static">
            <span><b>${esc(p.receiptNumber)}</b><small>${esc(p.modeLabel)} &middot; against ${esc(p.against)} &middot; ${esc(D().fmtDate(p.paidOn))}</small></span>
            <span class="sa-list-right"><b>${money(p.amount, p.currency)}</b></span>
          </div>`).join('')}</div>` : '<div class="docs-empty">No payments recorded.</div>'}</div>
        <div data-pane="info" class="hidden">
          <dl class="sa-dl">
            <dt>Phone</dt><dd>${esc(c.phone) || '&mdash;'}</dd>
            <dt>Email</dt><dd>${esc(c.email) || '&mdash;'}</dd>
            <dt>Billing address</dt><dd>${esc([c.billingAddress, c.billingState, c.country !== 'India' ? c.country : ''].filter(Boolean).join(', ')) || '&mdash;'}</dd>
            <dt>Delivery address</dt><dd>${esc([c.shippingAddress, c.shippingState].filter(Boolean).join(', ')) || 'Same as billing'}</dd>
            <dt>Quote in</dt><dd>${esc(c.currency)}</dd>
            <dt>Notes</dt><dd>${esc(c.notes) || '&mdash;'}</dd>
          </dl>
        </div>
      </div>
      <div class="docs-foot">
        <button type="button" class="docs-btn docs-btn-ghost docs-btn-danger-text" data-act="delete" ${data.documents.length ? 'disabled title="Customers with documents cannot be deleted. Mark them inactive instead."' : ''}>Delete</button>
        <button type="button" class="docs-btn docs-btn-ghost" data-act="active">${c.isActive ? 'Mark inactive' : 'Mark active'}</button>
        <button type="button" class="docs-btn docs-btn-primary" data-act="edit">Edit details</button>
      </div>`, { side: true, guard: false, panel: { key: 'customer', id: Number(c.id) } });
    s.el.addEventListener('click', async (e) => {
      const tab = e.target.closest('[data-tab]');
      if (tab) {
        s.el.querySelectorAll('[data-tab]').forEach((t) => t.classList.toggle('active', t === tab));
        s.el.querySelectorAll('[data-pane]').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== tab.dataset.tab));
        return;
      }
      const doc = e.target.closest('[data-doc]');
      if (doc) { D().openDocument(Number(doc.dataset.doc), { onChange: () => customers() }); return; }
      const enq = e.target.closest('[data-enq]');
      if (enq && cfg.openEnquiry) { s.close(true); cfg.openEnquiry(Number(enq.dataset.enq)); return; }
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'edit') { s.close(true); editCustomer(c, () => { customers(); openCustomer(c.id); }); }
      if (act === 'active') {
        try {
          await api(`/api/customers/${c.id}`, { method: 'PUT', body: { isActive: !c.isActive } });
          s.close(true);
          customers();
          openCustomer(c.id);
        } catch (err) { cfg.toast(err.message, true); }
      }
      if (act === 'delete' && await confirmBox('Delete this customer?', `${c.companyName || c.contactName} will be removed. Enquiries stay as they are.`, 'Delete', true)) {
        try {
          await api(`/api/customers/${c.id}`, { method: 'DELETE' });
          s.close(true);
          cfg.toast('Customer deleted');
          customers();
        } catch (err) { cfg.toast(err.message, true); }
      }
    });
  }

  // ===========================================================================
  // PAYMENTS
  // ===========================================================================
  const pay = { tab: 'received', search: '', mode: '', from: '', to: '', timer: null, built: false };

  async function payments() {
    const root = mount('payments');
    if (!pay.built) {
      pay.built = true;
      root.innerHTML = `
        <div class="sa-kpis">
          <div class="sa-kpi"><span>Received</span><b data-el="kReceived">&ndash;</b><small data-el="kReceivedSub">in the dates shown</small></div>
          <div class="sa-kpi sa-kpi-due"><span>Still due</span><b data-el="kDue">&ndash;</b><small data-el="kDueSub"></small></div>
        </div>
        <div class="card filter-card">
          <div class="card-header">
            <div class="chip-row">
              <button type="button" class="filter-chip active" data-ptab="received">Received</button>
              <button type="button" class="filter-chip" data-ptab="due">Due</button>
            </div>
            <button type="button" class="btn btn-primary btn-sm" data-act="record">+ Record payment</button>
          </div>
          <div class="card-body">
            <div class="filter-bar">
              <input type="search" class="form-control" data-el="search" placeholder="Search receipt, invoice number, company, reference" />
              <select class="form-control" data-el="mode" data-only="received" aria-label="Payment mode"><option value="">Any mode</option>${Object.entries(PAY_MODES).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select>
              <input type="date" class="form-control" data-el="from" data-only="received" aria-label="From date" />
              <input type="date" class="form-control" data-el="to" data-only="received" aria-label="To date" />
            </div>
          </div>
        </div>
        <div class="card"><div class="table-wrap"><table class="table"><thead data-el="head"></thead><tbody data-el="rows"></tbody></table></div></div>`;
      const q = (sel) => root.querySelector(sel);
      root.querySelectorAll('[data-ptab]').forEach((b) => b.addEventListener('click', () => {
        root.querySelectorAll('[data-ptab]').forEach((x) => x.classList.toggle('active', x === b));
        pay.tab = b.dataset.ptab;
        payments();
      }));
      q('[data-el="search"]').addEventListener('input', (e) => { clearTimeout(pay.timer); pay.timer = setTimeout(() => { pay.search = e.target.value.trim(); payments(); }, 300); });
      for (const k of ['mode', 'from', 'to']) q(`[data-el="${k}"]`).addEventListener('change', (e) => { pay[k] = e.target.value; payments(); });
      q('[data-act="record"]').addEventListener('click', () => recordPayment(null, payments));
      q('[data-el="rows"]').addEventListener('click', async (e) => {
        const b = e.target.closest('[data-pact]');
        if (!b) return;
        const id = Number(b.dataset.id);
        if (b.dataset.pact === 'receipt') openPdfBlob(`/api/payments/${id}/receipt`);
        if (b.dataset.pact === 'doc') D().openDocument(id, { onChange: payments });
        if (b.dataset.pact === 'pay') recordPayment(id, payments);
        if (b.dataset.pact === 'delete' && await confirmBox('Delete this payment?', `Receipt ${b.dataset.number} is removed and the invoice shows that amount as due again.`, 'Delete payment', true)) {
          try {
            await api(`/api/payments/${id}`, { method: 'DELETE' });
            cfg.toast('Payment deleted');
            payments();
          } catch (err) { cfg.toast(err.message, true); }
        }
      });
    }
    root.querySelectorAll('[data-only="received"]').forEach((f) => f.classList.toggle('hidden', pay.tab !== 'received'));
    const thead = root.querySelector('[data-el="head"]');
    const tbody = root.querySelector('[data-el="rows"]');
    try {
      const dueData = await api(`/api/payments/due${pay.tab === 'due' && pay.search ? `?search=${encodeURIComponent(pay.search)}` : ''}`);
      const dueInr = dueData.documents.reduce((s, d) => s + d.balance * (d.currency === 'INR' ? 1 : 0), 0);
      const foreign = dueData.documents.filter((d) => d.currency !== 'INR').length;
      root.querySelector('[data-el="kDue"]').textContent = inrShort(dueInr);
      root.querySelector('[data-el="kDueSub"]').textContent = `${dueData.documents.length} invoice${dueData.documents.length === 1 ? '' : 's'}${foreign ? `, ${foreign} in other currencies not added` : ''}`;
      if (pay.tab === 'due') {
        thead.innerHTML = '<tr><th>Document</th><th>Customer</th><th class="num">Total</th><th class="num">Paid</th><th class="num">Due</th><th></th></tr>';
        tbody.innerHTML = dueData.documents.length ? dueData.documents.map((d) => `
          <tr>
            <td><button type="button" class="link-btn nowrap" data-pact="doc" data-id="${d.id}">${esc(d.number)}</button><div class="cell-sub">${esc(d.typeLabel)}</div></td>
            <td>${esc(d.customer)}</td>
            <td class="num tabular">${money(d.total, d.currency)}</td>
            <td class="num tabular">${money(d.paid, d.currency)}</td>
            <td class="num tabular"><b class="sa-due">${money(d.balance, d.currency)}</b></td>
            <td class="num"><button type="button" class="btn btn-sm btn-secondary" data-pact="pay" data-id="${d.id}">Record payment</button></td>
          </tr>`).join('') : empty('Nothing is due. Every proforma and tax invoice is paid.', 6);
        return;
      }
      const params = new URLSearchParams();
      for (const k of ['search', 'mode', 'from', 'to']) if (pay[k]) params.set(k, pay[k]);
      const data = await api(`/api/payments?${params}`);
      root.querySelector('[data-el="kReceived"]').textContent = inrShort(data.totalInr);
      root.querySelector('[data-el="kReceivedSub"]').textContent = pay.from || pay.to ? `${pay.from || 'start'} to ${pay.to || 'today'}` : 'all time';
      thead.innerHTML = '<tr><th>Receipt</th><th>Against</th><th>Customer</th><th>Mode</th><th>Paid on</th><th class="num">Amount</th><th></th></tr>';
      tbody.innerHTML = data.payments.length ? data.payments.map((p) => `
        <tr>
          <td><b>${esc(p.receiptNumber)}</b><div class="cell-sub">by ${esc(p.recordedBy)}</div></td>
          <td><button type="button" class="link-btn nowrap" data-pact="doc" data-id="${p.documentId}">${esc(p.documentNumber)}</button><div class="cell-sub">${esc(p.documentTypeLabel)}</div></td>
          <td>${esc(p.customer)}</td>
          <td>${esc(p.modeLabel)}${p.reference ? `<div class="cell-sub">${esc(p.reference)}</div>` : ''}</td>
          <td>${esc(D().fmtDate(p.paidOn))}</td>
          <td class="num tabular"><b>${money(p.amount, p.currency)}</b>${p.currency !== 'INR' ? `<div class="cell-sub">${inrShort(p.amountInr)}</div>` : ''}</td>
          <td class="num sa-row-actions">
            <button type="button" class="btn btn-sm btn-ghost" data-pact="receipt" data-id="${p.id}">Receipt</button>
            <button type="button" class="btn btn-sm btn-ghost sa-danger-text" data-pact="delete" data-id="${p.id}" data-number="${esc(p.receiptNumber)}">Delete</button>
          </td>
        </tr>`).join('') : empty(pay.search || pay.mode || pay.from || pay.to ? 'No payments match.' : 'No payments recorded yet. Use <b>Record payment</b> when money arrives against a proforma or tax invoice.', 7);
    } catch (err) {
      tbody.innerHTML = empty(esc(err.message), 7);
    }
  }

  // Record a payment: against a given document, or pick one of the documents with money due.
  async function recordPayment(documentId, after) {
    let due = [];
    try { due = (await api('/api/payments/due')).documents; } catch (err) { cfg.toast(err.message, true); return; }
    if (documentId && !due.some((d) => d.id === documentId)) { cfg.toast('Nothing is due on this document', true); return; }
    if (!due.length) { cfg.toast('Nothing is due. Every proforma and tax invoice is paid.'); return; }
    const s = sheet(`${head('Record payment', 'Money received against a proforma or tax invoice')}
      <div class="docs-body">
        <div class="docs-error hidden" data-el="error" role="alert"></div>
        <div class="docs-grid">
          <label class="docs-span2">Against<select data-k="documentId">${due.map((d) => `<option value="${d.id}">${esc(d.number)} &middot; ${esc(d.customer)} &middot; ${money(d.balance, d.currency)} due</option>`).join('')}</select></label>
          <label>Amount<div class="sa-amount"><span data-el="cur"></span><input data-k="amount" type="number" min="0.01" step="0.01" inputmode="decimal"></div></label>
          <label>Paid on<input data-k="paidOn" type="date" max="${today()}" value="${today()}"></label>
          <label>Mode<select data-k="mode">${Object.entries(PAY_MODES).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></label>
          <label><span class="docs-lbl">Reference <span class="docs-hint" data-el="refHint">UTR / transaction ID</span></span><input data-k="reference" maxlength="120"></label>
          <label class="docs-span2">Notes<textarea data-k="notes" rows="2" maxlength="1000"></textarea></label>
        </div>
        <div class="docs-supply-note" data-el="balanceNote"></div>
      </div>
      <div class="docs-foot"><button type="button" class="docs-btn docs-btn-ghost" data-act="close">Cancel</button>
      <button type="button" class="docs-btn docs-btn-primary" data-act="save">Record payment</button></div>`, { size: 'md' });
    const pick = s.$('[data-k="documentId"]');
    if (documentId) pick.value = String(documentId);
    const sync = () => {
      const d = due.find((x) => String(x.id) === pick.value);
      s.$('[data-el="cur"]').textContent = d.currency;
      s.$('[data-k="amount"]').value = d.balance;
      s.$('[data-k="amount"]').max = d.balance;
      s.$('[data-el="balanceNote"]').textContent = `Total ${money(d.total, d.currency)}, paid so far ${money(d.paid, d.currency)}, due ${money(d.balance, d.currency)}.`;
    };
    const syncMode = () => {
      const m = s.$('[data-k="mode"]').value;
      s.$('[data-el="refHint"]').textContent = { bank: 'UTR / transaction ID', upi: 'UPI transaction ID', cheque: 'Cheque number', card: 'optional', cash: 'optional', other: 'optional' }[m];
    };
    pick.addEventListener('change', sync);
    s.$('[data-k="mode"]').addEventListener('change', syncMode);
    sync();
    syncMode();
    s.$('[data-act="save"]').addEventListener('click', (e) => saving(s, e.target, async () => {
      const b = readForm(s);
      const data = await api('/api/payments', { method: 'POST', body: { ...b, documentId: Number(b.documentId), amount: Number(b.amount) } });
      s.close(true);
      cfg.toast(`${data.payment.receiptNumber} recorded${data.balance.balance > 0 ? `, ${money(data.balance.balance, data.payment.currency)} still due` : ', fully paid'}`);
      if (after) after(data);
    }));
  }

  // ===========================================================================
  // GST RATES
  // ===========================================================================
  async function taxes() {
    const root = mount('taxes');
    if (!root.dataset.built) {
      root.dataset.built = '1';
      root.innerHTML = `
        <div class="view-toolbar"><p class="view-hint">Products and document lines pick one of these rates. The default is used for new products and custom lines.</p>
          <button type="button" class="btn btn-primary" data-act="new">+ Add GST rate</button></div>
        <div class="card"><div class="table-wrap"><table class="table"><thead><tr><th>Name</th><th class="num">Rate</th><th>Description</th><th class="num">Products</th><th>Status</th><th></th></tr></thead><tbody data-el="rows"></tbody></table></div></div>`;
      root.querySelector('[data-act="new"]').addEventListener('click', () => editTax(null));
      root.querySelector('[data-el="rows"]').addEventListener('click', async (e) => {
        const b = e.target.closest('[data-tact]');
        if (!b) return;
        const t = root._taxes.find((x) => x.id === Number(b.dataset.id));
        try {
          if (b.dataset.tact === 'edit') editTax(t);
          if (b.dataset.tact === 'default') { await api(`/api/sales-setup/taxes/${t.id}`, { method: 'PUT', body: { isDefault: true } }); cfg.toast(`${t.name} is now the default`); taxes(); }
          if (b.dataset.tact === 'toggle') { await api(`/api/sales-setup/taxes/${t.id}`, { method: 'PUT', body: { isActive: !t.isActive } }); taxes(); }
          if (b.dataset.tact === 'delete' && await confirmBox(`Delete ${t.name}?`, 'Only rates never used on a product or document can be deleted.', 'Delete', true)) {
            await api(`/api/sales-setup/taxes/${t.id}`, { method: 'DELETE' });
            cfg.toast('GST rate deleted');
            taxes();
          }
        } catch (err) { cfg.toast(err.message, true); }
      });
    }
    const tbody = root.querySelector('[data-el="rows"]');
    try {
      const { taxes: list } = await api('/api/sales-setup/taxes');
      root._taxes = list;
      tbody.innerHTML = list.map((t) => `
        <tr class="${t.isActive ? '' : 'row-muted'}">
          <td><b>${esc(t.name)}</b>${t.isDefault ? ' <span class="badge badge-blue">Default</span>' : ''}</td>
          <td class="num tabular">${t.rate}%</td>
          <td>${esc(t.description) || '<span class="cell-sub">&mdash;</span>'}</td>
          <td class="num tabular">${t.products}</td>
          <td>${t.isActive ? '<span class="badge badge-green">Active</span>' : '<span class="badge badge-gray">Hidden</span>'}</td>
          <td class="num sa-row-actions">
            <button type="button" class="btn btn-sm btn-ghost" data-tact="edit" data-id="${t.id}">Edit</button>
            ${t.isDefault ? '' : `<button type="button" class="btn btn-sm btn-ghost" data-tact="default" data-id="${t.id}" ${t.isActive ? '' : 'disabled'}>Make default</button>
            <button type="button" class="btn btn-sm btn-ghost" data-tact="toggle" data-id="${t.id}">${t.isActive ? 'Hide' : 'Show'}</button>
            <button type="button" class="btn btn-sm btn-ghost sa-danger-text" data-tact="delete" data-id="${t.id}">Delete</button>`}
          </td>
        </tr>`).join('');
    } catch (err) {
      tbody.innerHTML = empty(esc(err.message), 6);
    }
  }

  function editTax(t) {
    const s = sheet(`${head(t ? `Edit ${esc(t.name)}` : 'Add GST rate')}
      <div class="docs-body"><div class="docs-error hidden" data-el="error" role="alert"></div>
        <div class="docs-grid">
          <label>Name<input data-k="name" maxlength="80" value="${esc(t ? t.name : '')}" placeholder="GST 18%" autofocus></label>
          <label>Rate (%)<input data-k="rate" type="number" min="0" max="40" step="0.01" value="${t ? t.rate : ''}"></label>
          <label class="docs-span2"><span class="docs-lbl">Description <span class="docs-hint">optional</span></span><input data-k="description" maxlength="200" value="${esc(t ? t.description : '')}"></label>
        </div>
        ${t && t.products ? `<p class="docs-supply-note">${t.products} product${t.products === 1 ? '' : 's'} use this rate. Changing the rate changes them too; documents already made keep their rate.</p>` : ''}
      </div>
      <div class="docs-foot"><button type="button" class="docs-btn docs-btn-ghost" data-act="close">Cancel</button><button type="button" class="docs-btn docs-btn-primary" data-act="save">${t ? 'Save' : 'Add rate'}</button></div>`, { size: 'sm' });
    s.$('[data-act="save"]').addEventListener('click', (e) => saving(s, e.target, async () => {
      const b = readForm(s);
      if (t) await api(`/api/sales-setup/taxes/${t.id}`, { method: 'PUT', body: b });
      else await api('/api/sales-setup/taxes', { method: 'POST', body: b });
      s.close(true);
      cfg.toast('GST rate saved');
      taxes();
    }));
  }

  // ===========================================================================
  // COMPANY BRANCHES AND BANK ACCOUNTS (Settings > Company & bank)
  // ===========================================================================
  const cb = { states: [], branches: [], banks: [], bound: false };

  async function branchesAndBanks(states) {
    if (states) cb.states = states;
    const view = document.getElementById('view-billing');
    if (!cb.bound) {
      cb.bound = true;
      view.querySelector('[data-act="addBranch"]').addEventListener('click', () => editBranch(null));
      view.querySelector('[data-act="addBank"]').addEventListener('click', () => editBank(null));
      view.addEventListener('click', async (e) => {
        const b = e.target.closest('[data-bact]');
        if (!b) return;
        const [kind, what] = b.dataset.bact.split(':');
        const id = Number(b.dataset.id);
        const item = (kind === 'branch' ? cb.branches : cb.banks).find((x) => x.id === id);
        const base = kind === 'branch' ? `/api/sales-setup/branches/${id}` : `/api/sales-setup/banks/${id}`;
        try {
          if (what === 'edit') return kind === 'branch' ? editBranch(item) : editBank(item);
          if (what === 'default') { await api(base, { method: 'PUT', body: { isDefault: true } }); cfg.toast(`${item.name || item.label} is now the default`); }
          if (what === 'toggle') await api(base, { method: 'PUT', body: { isActive: !item.isActive } });
          if (what === 'delete') {
            if (!(await confirmBox(`Delete ${item.name || item.label}?`, 'Only one never used on a document can be deleted; otherwise hide it.', 'Delete', true))) return;
            await api(base, { method: 'DELETE' });
            cfg.toast('Deleted');
          }
          branchesAndBanks();
        } catch (err) { cfg.toast(err.message, true); }
      });
    }
    const bt = view.querySelector('[data-mount="branches"]');
    const kt = view.querySelector('[data-mount="banks"]');
    try {
      const [{ branches }, { banks }] = await Promise.all([api('/api/sales-setup/branches'), api('/api/sales-setup/banks')]);
      cb.branches = branches;
      cb.banks = banks;
      const rowActions = (kind, x) => `
        <button type="button" class="btn btn-sm btn-ghost" data-bact="${kind}:edit" data-id="${x.id}">Edit</button>
        ${x.isDefault ? '' : `<button type="button" class="btn btn-sm btn-ghost" data-bact="${kind}:default" data-id="${x.id}" ${x.isActive ? '' : 'disabled'}>Make default</button>
        <button type="button" class="btn btn-sm btn-ghost" data-bact="${kind}:toggle" data-id="${x.id}">${x.isActive ? 'Hide' : 'Show'}</button>
        <button type="button" class="btn btn-sm btn-ghost sa-danger-text" data-bact="${kind}:delete" data-id="${x.id}">Delete</button>`}`;
      bt.innerHTML = branches.length ? branches.map((b) => `
        <tr class="${b.isActive ? '' : 'row-muted'}">
          <td><b>${esc(b.name)}</b>${b.isDefault ? ' <span class="badge badge-blue">Default</span>' : ''}${b.isActive ? '' : ' <span class="badge badge-gray">Hidden</span>'}<div class="cell-sub">${esc(b.legalName)}</div></td>
          <td class="mono">${esc(b.gstin) || '<span class="sa-due">Missing</span>'}</td>
          <td>${esc(b.state) || '<span class="sa-due">Missing</span>'}<div class="cell-sub">${esc(b.address.split('\n')[0] || '')}</div></td>
          <td>${esc(b.phone)}<div class="cell-sub">${esc(b.email)}</div></td>
          <td class="num sa-row-actions">${rowActions('branch', b)}</td>
        </tr>`).join('') : empty('No company details yet. Add your company: the first one becomes the default.', 5);
      const branchName = (id) => (branches.find((b) => b.id === id) || {}).name || '';
      kt.innerHTML = banks.length ? banks.map((k) => `
        <tr class="${k.isActive ? '' : 'row-muted'}">
          <td><b>${esc(k.label)}</b>${k.isDefault ? ' <span class="badge badge-blue">Default</span>' : ''}${k.isActive ? '' : ' <span class="badge badge-gray">Hidden</span>'}<div class="cell-sub">${esc(k.accountName)} &middot; &bull;&bull;&bull;&bull;${esc(k.last4)}</div></td>
          <td>${esc(k.bankName)}<div class="cell-sub">${esc(k.ifsc)}${k.bankBranch ? ` &middot; ${esc(k.bankBranch)}` : ''}</div></td>
          <td>${esc(k.upiId) || '<span class="cell-sub">&mdash;</span>'}</td>
          <td>${k.branchId ? esc(branchName(k.branchId)) : (k.isDefault ? 'Every branch without its own account' : '<span class="cell-sub">When chosen</span>')}</td>
          <td class="num sa-row-actions">${rowActions('bank', k)}</td>
        </tr>`).join('') : empty('No bank account yet. Add one so customers can pay against proforma and tax invoices.', 5);
    } catch (err) {
      bt.innerHTML = empty(esc(err.message), 5);
    }
  }

  function editBranch(b) {
    const v = (k) => esc(b ? b[k] : '');
    const s = sheet(`${head(b ? `Edit ${esc(b.name)}` : 'Add branch', 'A branch with its own GSTIN, or your only company')}
      <div class="docs-body"><div class="docs-error hidden" data-el="error" role="alert"></div>
        <div class="docs-grid">
          <label><span class="docs-lbl">Branch name <span class="docs-hint">for you, e.g. Head office, Pune</span></span><input data-k="name" maxlength="80" value="${v('name') || (cb.branches.length ? '' : 'Head office')}" autofocus></label>
          <label><span class="docs-lbl">Legal name <span class="docs-hint">printed on documents</span></span><input data-k="legalName" maxlength="160" value="${v('legalName')}"></label>
          <label>GSTIN<input data-k="gstin" maxlength="15" class="upper" value="${v('gstin')}" placeholder="24ABCDE1234F1Z5"></label>
          <label><span class="docs-lbl">State <span class="docs-hint">filled from the GSTIN</span></span><input data-k="state" list="saBranchStates" maxlength="60" value="${v('state')}"></label>
          <label class="docs-span2">Address<textarea data-k="address" rows="3" maxlength="400">${v('address')}</textarea></label>
          <label>Phone<input data-k="phone" maxlength="40" value="${v('phone')}"></label>
          <label>Email<input data-k="email" type="email" maxlength="160" value="${v('email')}"></label>
          <label class="docs-span2">Website<input data-k="website" maxlength="200" value="${v('website')}"></label>
        </div>
        <datalist id="saBranchStates">${cb.states.map((st) => `<option value="${esc(st)}">`).join('')}</datalist>
      </div>
      <div class="docs-foot"><button type="button" class="docs-btn docs-btn-ghost" data-act="close">Cancel</button><button type="button" class="docs-btn docs-btn-primary" data-act="save">${b ? 'Save' : 'Add branch'}</button></div>`, { size: 'md' });
    s.$('[data-act="save"]').addEventListener('click', (e) => saving(s, e.target, async () => {
      const body = readForm(s);
      if (b) await api(`/api/sales-setup/branches/${b.id}`, { method: 'PUT', body });
      else await api('/api/sales-setup/branches', { method: 'POST', body });
      s.close(true);
      cfg.toast('Branch saved');
      branchesAndBanks();
    }));
  }

  function editBank(k) {
    const v = (x) => esc(k ? k[x] : '');
    const s = sheet(`${head(k ? `Edit ${esc(k.label)}` : 'Add bank account')}
      <div class="docs-body"><div class="docs-error hidden" data-el="error" role="alert"></div>
        <div class="docs-grid">
          <label>Bank<input data-k="bankName" maxlength="120" value="${v('bankName')}" placeholder="HDFC Bank" autofocus></label>
          <label>Bank branch<input data-k="bankBranch" maxlength="120" value="${v('bankBranch')}"></label>
          <label class="docs-span2">Account name<input data-k="accountName" maxlength="160" value="${v('accountName')}"></label>
          <label>Account number<input data-k="accountNumber" maxlength="34" inputmode="numeric" value="${v('accountNumber')}"></label>
          <label>IFSC<input data-k="ifsc" maxlength="11" class="upper" value="${v('ifsc')}" placeholder="HDFC0001234"></label>
          <label><span class="docs-lbl">UPI ID <span class="docs-hint">optional</span></span><input data-k="upiId" maxlength="80" value="${v('upiId')}"></label>
          <label><span class="docs-lbl">Short name <span class="docs-hint">shown when choosing</span></span><input data-k="label" maxlength="80" value="${v('label')}" placeholder="HDFC current a/c"></label>
          <label class="docs-span2">Use for branch<select data-k="branchId"><option value="">Any branch (choose on the document)</option>${cb.branches.filter((b) => b.isActive || (k && k.branchId === b.id)).map((b) => `<option value="${b.id}" ${k && k.branchId === b.id ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select></label>
        </div>
      </div>
      <div class="docs-foot"><button type="button" class="docs-btn docs-btn-ghost" data-act="close">Cancel</button><button type="button" class="docs-btn docs-btn-primary" data-act="save">${k ? 'Save' : 'Add account'}</button></div>`, { size: 'md' });
    s.$('[data-act="save"]').addEventListener('click', (e) => saving(s, e.target, async () => {
      const body = readForm(s);
      body.branchId = body.branchId ? Number(body.branchId) : null;
      if (k) await api(`/api/sales-setup/banks/${k.id}`, { method: 'PUT', body });
      else await api('/api/sales-setup/banks', { method: 'POST', body });
      s.close(true);
      cfg.toast('Bank account saved');
      branchesAndBanks();
    }));
  }

  // ===========================================================================
  // CURRENCIES
  // ===========================================================================
  async function currencies() {
    const root = mount('currencies');
    if (!root.dataset.built) {
      root.dataset.built = '1';
      root.innerHTML = `
        <div class="view-toolbar"><p class="view-hint">Quotations and invoices can be made in any active currency. The rate is saved on each document, so changing it later does not change documents already made.</p>
          <button type="button" class="btn btn-primary" data-act="new">+ Add currency</button></div>
        <div class="card"><div class="table-wrap"><table class="table"><thead><tr><th>Currency</th><th>Symbol</th><th class="num">1 unit in rupees</th><th>In words</th><th>Status</th><th></th></tr></thead><tbody data-el="rows"></tbody></table></div></div>`;
      root.querySelector('[data-act="new"]').addEventListener('click', () => editCurrency(null));
      root.querySelector('[data-el="rows"]').addEventListener('click', async (e) => {
        const b = e.target.closest('[data-cact]');
        if (!b) return;
        const c = root._cur.find((x) => x.id === Number(b.dataset.id));
        try {
          if (b.dataset.cact === 'edit') editCurrency(c);
          if (b.dataset.cact === 'toggle') { await api(`/api/sales-setup/currencies/${c.id}`, { method: 'PUT', body: { isActive: !c.isActive } }); currencies(); }
          if (b.dataset.cact === 'delete' && await confirmBox(`Delete ${c.code}?`, 'Only currencies never used on a document can be deleted.', 'Delete', true)) {
            await api(`/api/sales-setup/currencies/${c.id}`, { method: 'DELETE' });
            currencies();
          }
        } catch (err) { cfg.toast(err.message, true); }
      });
    }
    const tbody = root.querySelector('[data-el="rows"]');
    try {
      const { currencies: list } = await api('/api/sales-setup/currencies');
      root._cur = list;
      tbody.innerHTML = list.map((c) => `
        <tr class="${c.isActive ? '' : 'row-muted'}">
          <td><b>${esc(c.code)}</b><div class="cell-sub">${esc(c.name)}</div></td>
          <td>${esc(c.symbol)}</td>
          <td class="num tabular">${c.code === 'INR' ? '1 (base)' : `\u20b9${c.rate.toLocaleString('en-IN', { maximumFractionDigits: 4 })}`}<div class="cell-sub">${c.code === 'INR' ? '' : `updated ${esc(D().fmtDate(c.updatedAt))}`}</div></td>
          <td>${esc(c.unitName)}${c.fractionName ? ` / ${esc(c.fractionName)}` : ''}</td>
          <td>${c.isActive ? '<span class="badge badge-green">Active</span>' : '<span class="badge badge-gray">Hidden</span>'}</td>
          <td class="num sa-row-actions">${c.code === 'INR' ? '<span class="cell-sub">Base currency</span>' : `
            <button type="button" class="btn btn-sm btn-ghost" data-cact="edit" data-id="${c.id}">Edit rate</button>
            <button type="button" class="btn btn-sm btn-ghost" data-cact="toggle" data-id="${c.id}">${c.isActive ? 'Hide' : 'Show'}</button>
            <button type="button" class="btn btn-sm btn-ghost sa-danger-text" data-cact="delete" data-id="${c.id}">Delete</button>`}</td>
        </tr>`).join('');
    } catch (err) {
      tbody.innerHTML = empty(esc(err.message), 6);
    }
  }

  function editCurrency(c) {
    const s = sheet(`${head(c ? `Edit ${esc(c.code)}` : 'Add currency')}
      <div class="docs-body"><div class="docs-error hidden" data-el="error" role="alert"></div>
        <div class="docs-grid">
          <label>Code<input data-k="code" maxlength="3" class="upper" value="${esc(c ? c.code : '')}" ${c ? 'disabled' : 'autofocus'} placeholder="SGD"></label>
          <label>Name<input data-k="name" maxlength="60" value="${esc(c ? c.name : '')}" placeholder="Singapore dollar"></label>
          <label>Symbol<input data-k="symbol" maxlength="6" value="${esc(c ? c.symbol : '')}" placeholder="S$"></label>
          <label>1 unit = &#8377;<input data-k="rate" type="number" min="0.0001" step="0.0001" value="${c ? c.rate : ''}" ${c ? 'autofocus' : ''}></label>
          <label><span class="docs-lbl">In words <span class="docs-hint">e.g. Singapore Dollars</span></span><input data-k="unitName" maxlength="40" value="${esc(c ? c.unitName : '')}"></label>
          <label><span class="docs-lbl">Cents called <span class="docs-hint">e.g. Cents</span></span><input data-k="fractionName" maxlength="40" value="${esc(c ? c.fractionName : '')}"></label>
        </div>
      </div>
      <div class="docs-foot"><button type="button" class="docs-btn docs-btn-ghost" data-act="close">Cancel</button><button type="button" class="docs-btn docs-btn-primary" data-act="save">${c ? 'Save' : 'Add currency'}</button></div>`, { size: 'sm' });
    s.$('[data-act="save"]').addEventListener('click', (e) => saving(s, e.target, async () => {
      const b = readForm(s);
      if (c) { delete b.code; await api(`/api/sales-setup/currencies/${c.id}`, { method: 'PUT', body: b }); } else await api('/api/sales-setup/currencies', { method: 'POST', body: b });
      s.close(true);
      cfg.toast('Currency saved');
      currencies();
    }));
  }

  // ===========================================================================
  // PRINT TEMPLATES
  // ===========================================================================
  async function printTemplates() {
    const root = mount('print-templates');
    if (!root.dataset.built) {
      root.dataset.built = '1';
      root.addEventListener('click', async (e) => {
        const b = e.target.closest('[data-pact]');
        if (!b) return;
        const id = Number(b.dataset.id);
        try {
          if (b.dataset.pact === 'edit') templateEditor(id);
          if (b.dataset.pact === 'copy') {
            const { template } = await api('/api/sales-setup/print-templates', { method: 'POST', body: { copyFromId: id, name: `${b.dataset.name} (copy)` } });
            cfg.toast('Copy made. Edit it, then make it the default when it is ready.');
            await printTemplates();
            templateEditor(template.id);
          }
          if (b.dataset.pact === 'default') { await api(`/api/sales-setup/print-templates/${id}`, { method: 'PUT', body: { isDefault: true } }); cfg.toast('Default design changed'); printTemplates(); }
          if (b.dataset.pact === 'delete' && await confirmBox('Delete this design?', 'Documents that used it will print with the default design.', 'Delete', true)) {
            await api(`/api/sales-setup/print-templates/${id}`, { method: 'DELETE' });
            printTemplates();
          }
        } catch (err) { cfg.toast(err.message, true); }
      });
    }
    try {
      const data = await api('/api/sales-setup/print-templates');
      root.innerHTML = `
        <div class="view-toolbar"><p class="view-hint">Each document type prints with its default design. Make a copy to change the HTML and CSS; a salesperson can also pick another active design when making a document.</p></div>
        ${data.engine === 'builtin' ? '<div class="docs-warn">Google Chrome was not found on the server, so PDFs use the built-in design and these templates are not used yet. Install Chrome (or set CHROME_PATH) to print with them.</div>' : ''}
        <div class="sa-tpl-grid">${Object.entries(data.types).map(([type, label]) => {
          const list = data.templates.filter((t) => t.docType === type);
          return `<div class="card sa-tpl-card"><div class="card-header"><h3 class="card-title">${esc(label)}</h3><span class="badge badge-gray">${list.length}</span></div>
            <div class="sa-tpl-list">${list.map((t) => `
              <div class="sa-tpl-row">
                <div><b>${esc(t.name)}</b>${t.isDefault ? ' <span class="badge badge-blue">Default</span>' : ''}${t.isSystem ? ' <span class="badge badge-gray">Built in</span>' : ''}
                  <div class="cell-sub">Changed ${esc(D().fmtDate(t.updatedAt))}</div></div>
                <div class="sa-row-actions">
                  <button type="button" class="btn btn-sm btn-secondary" data-pact="edit" data-id="${t.id}">Edit</button>
                  <button type="button" class="btn btn-sm btn-ghost" data-pact="copy" data-id="${t.id}" data-name="${esc(t.name)}">Copy</button>
                  ${t.isDefault ? '' : `<button type="button" class="btn btn-sm btn-ghost" data-pact="default" data-id="${t.id}">Make default</button>`}
                  ${t.isDefault || t.isSystem ? '' : `<button type="button" class="btn btn-sm btn-ghost sa-danger-text" data-pact="delete" data-id="${t.id}">Delete</button>`}
                </div>
              </div>`).join('')}</div></div>`;
        }).join('')}</div>`;
    } catch (err) {
      root.innerHTML = `<div class="card"><div class="card-body empty-state">${esc(err.message)}</div></div>`;
    }
  }

  let guideCache = null;
  async function templateEditor(id) {
    let t;
    try {
      t = (await api(`/api/sales-setup/print-templates/${id}`)).template;
      if (!guideCache) guideCache = (await api('/api/sales-setup/print-templates/guide')).guide;
    } catch (err) { cfg.toast(err.message, true); return; }
    const s = sheet(`
      <div class="docs-head">
        <div class="sa-ed-title"><input data-el="name" maxlength="120" value="${esc(t.name)}" aria-label="Design name"><span class="docs-sub">${esc(t.docTypeLabel)}${t.isDefault ? ' &middot; default' : ''}</span></div>
        <div class="sa-ed-actions">
          ${t.isSystem ? '<button type="button" class="docs-btn docs-btn-ghost docs-btn-sm" data-act="restore">Restore original</button>' : ''}
          <button type="button" class="docs-btn docs-btn-ghost docs-btn-sm" data-act="pdf">Preview PDF</button>
          <button type="button" class="docs-btn docs-btn-primary docs-btn-sm" data-act="save">Save</button>
          <button type="button" class="docs-x" data-act="close" aria-label="Close">&times;</button>
        </div>
      </div>
      <div class="sa-ed">
        <div class="sa-ed-left">
          <div class="sa-tabs" role="tablist"><button type="button" class="active" data-etab="html">HTML</button><button type="button" data-etab="css">CSS</button><button type="button" data-etab="vars">Fields</button></div>
          <textarea class="sa-code" data-code="html" spellcheck="false" autocapitalize="off" autocomplete="off">${esc(t.html)}</textarea>
          <textarea class="sa-code hidden" data-code="css" spellcheck="false" autocapitalize="off" autocomplete="off">${esc(t.css)}</textarea>
          <div class="sa-vars hidden" data-el="vars">
            <p class="cell-sub">Click a field to put it in the HTML where the cursor is. Text is made safe automatically; <code>{{#if x}}...{{/if}}</code> shows a part only when x is set, <code>{{#each items}}...{{/each}}</code> repeats for every line.</p>
            ${guideCache.map((g) => `<div class="sa-var-group"><h5>${esc(g.group)}</h5>${g.vars.map(([k, d]) => `<button type="button" class="sa-var" data-var="${esc(k)}"><code>${esc(k)}</code><span>${esc(d)}</span></button>`).join('')}</div>`).join('')}
          </div>
        </div>
        <div class="sa-ed-right">
          <div class="sa-ed-preview-head"><span>Live preview with sample data</span><span class="sa-ed-status" data-el="status"></span></div>
          <div class="docs-error hidden" data-el="error" role="alert"></div>
          <div class="sa-preview-wrap" data-el="frameWrap"><iframe class="sa-preview" sandbox="" title="Preview" data-el="frame"></iframe></div>
        </div>
      </div>`, { size: 'full' });
    s.el.querySelector('.docs-sheet').setAttribute('data-guard', '');
    const codeOf = (k) => s.$(`[data-code="${k}"]`).value;
    // The page is laid out at A4 width (794px) and shrunk to fit the pane, so the preview shows the whole width.
    const PAGE_W = 794;
    const fitFrame = () => {
      const wrap = s.$('[data-el="frameWrap"]'); const frame = s.$('[data-el="frame"]');
      if (!wrap || !frame) return;
      const scale = Math.min(1, wrap.clientWidth / PAGE_W) || 1;
      frame.style.width = PAGE_W + 'px';
      frame.style.height = (wrap.clientHeight / scale) + 'px';
      frame.style.transform = `scale(${scale})`;
    };
    if (window.ResizeObserver) new ResizeObserver(fitFrame).observe(s.$('[data-el="frameWrap"]'));
    fitFrame();
    let timer = null;
    let seq = 0;
    const preview = async () => {
      const my = ++seq;
      s.$('[data-el="status"]').textContent = 'Updating\u2026';
      try {
        const { html } = await api('/api/sales-setup/print-templates/preview', { method: 'POST', body: { docType: t.docType, html: codeOf('html'), css: codeOf('css') } });
        if (my !== seq) return;
        formError(s, '');
        s.$('[data-el="frame"]').srcdoc = html;
        s.$('[data-el="status"]').textContent = '';
      } catch (err) {
        if (my !== seq) return;
        formError(s, err.message);
        s.$('[data-el="status"]').textContent = 'Not updated';
      }
    };
    s.el.addEventListener('input', (e) => {
      if (e.target.dataset.code) { clearTimeout(timer); timer = setTimeout(preview, 500); }
    });
    s.el.addEventListener('keydown', (e) => {
      const ta = e.target.closest('.sa-code');
      if (ta && e.key === 'Tab' && !e.shiftKey) {
        e.preventDefault();
        const { selectionStart: a, selectionEnd: b } = ta;
        ta.setRangeText('  ', a, b, 'end');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); s.$('[data-act="save"]').click(); }
    });
    let lastHtmlCursor = null;
    s.$('[data-code="html"]').addEventListener('blur', (e) => { lastHtmlCursor = [e.target.selectionStart, e.target.selectionEnd]; });
    s.el.addEventListener('click', async (e) => {
      const tab = e.target.closest('[data-etab]');
      if (tab) {
        s.el.querySelectorAll('[data-etab]').forEach((x) => x.classList.toggle('active', x === tab));
        s.$('[data-code="html"]').classList.toggle('hidden', tab.dataset.etab !== 'html');
        s.$('[data-code="css"]').classList.toggle('hidden', tab.dataset.etab !== 'css');
        s.$('[data-el="vars"]').classList.toggle('hidden', tab.dataset.etab !== 'vars');
        return;
      }
      const v = e.target.closest('[data-var]');
      if (v) {
        const ta = s.$('[data-code="html"]');
        const [a, b] = lastHtmlCursor || [ta.value.length, ta.value.length];
        ta.setRangeText(`{{${v.dataset.var}}}`, a, b, 'end');
        lastHtmlCursor = [ta.selectionStart, ta.selectionEnd];
        s.el.querySelector('[data-etab="html"]').click();
        ta.focus();
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        return;
      }
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'pdf') {
        const win = window.open('', '_blank');
        try {
          const res = await fetch('/api/sales-setup/print-templates/preview.pdf', {
            method: 'POST',
            headers: { Authorization: `Bearer ${cfg.token()}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ docType: t.docType, html: codeOf('html'), css: codeOf('css') }),
          });
          if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Could not make the PDF');
          win.location.href = URL.createObjectURL(await res.blob());
        } catch (err) { win.close(); formError(s, err.message); }
      }
      if (act === 'restore' && await confirmBox('Restore the original design?', 'Your changes to this design are replaced by the design LISCO came with.', 'Restore')) {
        try {
          const { template } = await api(`/api/sales-setup/print-templates/${t.id}`, { method: 'PUT', body: { restoreOriginal: true } });
          s.$('[data-code="html"]').value = template.html;
          s.$('[data-code="css"]').value = template.css;
          preview();
          cfg.toast('Original design restored');
        } catch (err) { formError(s, err.message); }
      }
      if (act === 'save') {
        saving(s, e.target.closest('[data-act]'), async () => {
          await api(`/api/sales-setup/print-templates/${t.id}`, { method: 'PUT', body: { name: s.$('[data-el="name"]').value.trim(), html: codeOf('html'), css: codeOf('css') } });
          const btn = s.$('[data-act="save"]');
          btn.disabled = false;
          btn.textContent = 'Save';
          window.LiscoUnsaved?.clear?.();
          cfg.toast('Design saved');
          printTemplates();
        });
      }
    });
    preview();
  }

  // ===========================================================================
  // CSV / EXCEL IMPORT
  // ===========================================================================
  function importWizard(entity, after) {
    const label = entity === 'products' ? 'products' : 'customers';
    const s = sheet(`${head(`Import ${label}`, 'From a CSV or Excel file')}
      <div class="docs-body">
        <div class="docs-error hidden" data-el="error" role="alert"></div>
        <ol class="sa-steps">
          <li><b>Get the sample file</b> and fill it in, one ${entity === 'products' ? 'product' : 'customer'} per row. Column names can be in any order.
            <div><button type="button" class="docs-btn docs-btn-ghost docs-btn-sm" data-act="sample">Download sample CSV</button></div></li>
          <li><b>Choose your file</b> (CSV or XLSX, up to 2,000 rows). Nothing is saved until you confirm.
            <div><label class="docs-btn docs-btn-ghost docs-btn-sm sa-file">Choose file<input type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" data-el="file" hidden></label> <span class="cell-sub" data-el="fileName"></span></div></li>
        </ol>
        <div data-el="result"></div>
      </div>
      <div class="docs-foot"><button type="button" class="docs-btn docs-btn-ghost" data-act="close">Close</button><button type="button" class="docs-btn docs-btn-primary" data-act="commit" disabled>Import</button></div>`, { size: 'lg', guard: false });
    let file = null;
    const form = () => { const fd = new FormData(); fd.append('file', file); return fd; };
    s.$('[data-act="sample"]').addEventListener('click', () => download(`/api/import/${entity}/sample.csv`, `${entity}-sample.csv`));
    s.$('[data-el="file"]').addEventListener('change', async (e) => {
      file = e.target.files[0];
      e.target.value = '';
      if (!file) return;
      s.$('[data-el="fileName"]').textContent = file.name;
      s.$('[data-el="result"]').innerHTML = '<div class="docs-empty">Checking the file\u2026</div>';
      s.$('[data-act="commit"]').disabled = true;
      formError(s, '');
      try {
        const p = await api(`/api/import/${entity}/preview`, { method: 'POST', body: form() });
        const ok = p.summary.add + p.summary.update;
        s.$('[data-el="result"]').innerHTML = `
          <div class="sa-import-sum">
            <span class="badge badge-green">${p.summary.add} new</span>
            <span class="badge badge-blue">${p.summary.update} to update</span>
            <span class="badge ${p.summary.error ? 'badge-red' : 'badge-gray'}">${p.summary.error} with errors</span>
          </div>
          <p class="cell-sub">Columns found: ${esc(p.columns.join(', '))}${p.ignored.length ? `. Not used: ${esc(p.ignored.join(', '))}` : ''}</p>
          ${p.notes.length ? `<ul class="sa-notes">${p.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
          <div class="table-wrap sa-import-table"><table class="table table-compact"><thead><tr><th>Row</th><th>${entity === 'products' ? 'Product' : 'Customer'}</th><th>Result</th></tr></thead><tbody>
          ${p.rows.map((r) => `<tr class="${r.action === 'error' ? 'sa-row-error' : ''}"><td>${r.line}</td><td>${esc(r.label)}</td><td>${r.action === 'error' ? `<span class="sa-err">${esc(r.errors.join('; '))}</span>` : r.action === 'add' ? 'New' : 'Update'}</td></tr>`).join('')}
          </tbody></table></div>`;
        const btn = s.$('[data-act="commit"]');
        btn.disabled = !ok;
        btn.textContent = ok ? `Import ${ok} row${ok === 1 ? '' : 's'}${p.summary.error ? `, skip ${p.summary.error}` : ''}` : 'Nothing to import';
      } catch (err) {
        s.$('[data-el="result"]').innerHTML = '';
        formError(s, err.message);
      }
    });
    s.$('[data-act="commit"]').addEventListener('click', (e) => saving(s, e.target, async () => {
      const r = await api(`/api/import/${entity}/commit`, { method: 'POST', body: form() });
      s.close(true);
      cfg.toast(`${r.imported} ${label} imported${r.skipped ? `, ${r.skipped} skipped` : ''}`);
      if (after) after();
    }));
  }

  window.LiscoSalesAdmin = {
    init(options) { Object.assign(cfg, options || {}); },
    customers,
    openCustomer,
    payments,
    recordPayment,
    taxes,
    currencies,
    branchesAndBanks,
    printTemplates,
    importWizard,
  };
})();
