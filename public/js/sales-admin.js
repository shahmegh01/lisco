// Admin sales screens: Customers, Payments, GST rates, Currencies, document templates and CSV import.
// Call LiscoSalesAdmin.init({ token, toast, openEnquiry }) once; admin.js calls a page function
// (customers(), payments() ...) each time that page is shown.
(() => {
  const cfg = { token: () => '', toast: () => {}, openEnquiry: null };
  const D = () => window.LiscoDocs;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const mount = (name) => document.querySelector(`[data-mount="${name}"]`);
  // Today in India (LiscoTime once it is loaded on the page).
  const today = () => (window.LiscoTime ? window.LiscoTime.today() : new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10));
  const PAY_MODES = { bank: 'Bank transfer', upi: 'UPI', cheque: 'Cheque', cash: 'Cash', card: 'Card', other: 'Other' };

  async function api(path, opts = {}) {
    const isForm = opts.body instanceof FormData;
    const res = await fetch(path, {
      method: opts.method || 'GET',
      headers: { Authorization: `Bearer ${cfg.token()}`, ...(opts.body && !isForm ? { 'Content-Type': 'application/json' } : {}) },
      body: opts.body ? (isForm ? opts.body : JSON.stringify(opts.body)) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      if (data.field) err.field = data.field; // the field the message is about
      throw err;
    }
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

  // A negative amount reads "−₹500" / "−USD 5.00", as on the documents.
  const money = (n, code = 'INR') => D().money(n, code || 'INR');
  const inrShort = (n) => `${Math.round(Number(n || 0)) < 0 ? '\u2212' : ''}\u20b9${Math.abs(Number(n || 0)).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
  const TRUNCATED = 'Showing the first 500. Search or filter to see the rest.';

  // A list's tab, search and filters are kept in the address (?tab=due&q=apex), so a refresh or
  // Back shows the same list. Panel keys (?doc=, ?customer=) and anything else are left alone.
  //   spec: { path, tab (default tab, if the list has tabs), tabs (the tabs there are), otherTab (shown
  //   for a tab the list doesn't have), filters: { filterKey: param } }
  const onPage = (path) => window.location.pathname.replace(/\/+$/, '') === path;
  function listFromUrl(list, root, spec) {
    if (!onPage(spec.path)) return false;
    const p = new URLSearchParams(window.location.search);
    const names = ['q', ...(spec.tab ? ['tab'] : []), ...Object.values(spec.filters)];
    if (!names.some((n) => p.has(n))) return false; // a plain address keeps the list as it was
    const st = list.state;
    let changed = false;
    let tab = spec.tab ? (p.get('tab') || spec.tab) : st.tab;
    if (spec.tabs && !spec.tabs.includes(tab)) tab = spec.otherTab || spec.tab;
    if (tab !== st.tab) { st.tab = tab; st.sort = null; changed = true; }
    const search = (p.get('q') || '').trim();
    if (search !== st.search) { st.search = search; changed = true; }
    const input = root.querySelector('.fl-search input');
    if (input && input.value.trim() !== st.search) input.value = st.search;
    for (const [key, param] of Object.entries(spec.filters)) {
      const v = typeof st.filters[key] === 'boolean' ? p.get(param) === '1' : (p.get(param) || '');
      if (v !== st.filters[key]) { st.filters[key] = v; changed = true; }
    }
    if (changed) st.page = 1;
    return changed;
  }
  function listToUrl(st, spec) {
    if (!onPage(spec.path)) return;
    const p = new URLSearchParams(window.location.search);
    if (spec.tab) { if (st.tab && st.tab !== spec.tab) p.set('tab', st.tab); else p.delete('tab'); }
    if (st.search) p.set('q', st.search); else p.delete('q');
    const active = st.active();
    for (const [key, param] of Object.entries(spec.filters)) {
      const v = active[key];
      if (v === true) p.set(param, '1');
      else if (v) p.set(param, String(v));
      else p.delete(param);
    }
    const q = p.toString();
    const url = `${window.location.pathname}${q ? `?${q}` : ''}${window.location.hash}`;
    if (url !== window.location.pathname + window.location.search + window.location.hash) window.history.replaceState(window.history.state, '', url);
  }
  // Shows the list as the address says, then loads it.
  async function reloadFromUrl(list, root, spec) {
    const fromUrl = listFromUrl(list, root, spec);
    await list.reload();
    if (fromUrl) list.redraw(); // tab, chips and headings for what the address asked for
  }

  // Under a GSTIN field: a soft warning when it looks mistyped, and the State filled in from it.
  // `stateInput` is filled only while it is empty or still holds what was filled in before.
  function gstinHelper(s, gstinSel, stateSel) {
    const gst = s.$(gstinSel);
    const stateIn = s.$(stateSel);
    if (!gst || !stateIn) return;
    const note = document.createElement('small');
    note.className = 'docs-field-note hidden';
    note.dataset.el = 'gstinNote';
    note.setAttribute('aria-live', 'polite');
    gst.insertAdjacentElement('afterend', note);
    let filled = '';
    const check = (done, fill) => {
      if (fill) {
        const from = D().gstinNote(gst.value, '', { done }).state;
        const typed = stateIn.value.trim();
        if (from && (!typed || typed === filled)) { filled = from; stateIn.value = from; }
      }
      D().showFieldNote(note, D().gstinNote(gst.value, stateIn.value, { done }).note);
    };
    gst.addEventListener('input', () => check(false, true));
    gst.addEventListener('change', () => check(true, true));
    stateIn.addEventListener('input', () => check(false, false));
    if (gst.value) check(true, false);
  }

  // Whether the cursor is in a box (or list) inside `el`.
  const typingIn = (el) => {
    const a = document.activeElement;
    return Boolean(a && a !== el && el.contains(a) && a.matches('input, textarea, select, [contenteditable=""], [contenteditable="true"]'));
  };

  // A centred pop-up (form) or a right-hand panel (details), both on the documents overlay.
  // `panel` ({ key, id }) gives a details panel its own address and Back step (see LiscoPanels).
  function sheet(html, { size = '', side = false, guard = true, panel = null } = {}) {
    const opener = document.activeElement;
    const el = document.createElement('div');
    el.className = `docs-overlay${side ? ' docs-overlay-side' : ''}`;
    el.innerHTML = `<div class="docs-sheet ${size ? `docs-sheet-${size}` : ''}" role="dialog" aria-modal="true" tabindex="-1" ${guard ? '' : 'data-no-guard'}>${html}</div>`;
    document.body.appendChild(el);
    document.body.classList.add('docs-open');
    // The unsaved-changes guard (unsaved.js) asks first when a [data-act="close"] click, a backdrop
    // click or Esc would throw away typing in this pop-up. Esc works wherever the focus is.
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if ([...document.querySelectorAll('.docs-overlay')].pop() !== el) return;
      e.stopPropagation();
      close();
    };
    const remove = () => {
      document.removeEventListener('keydown', onKey);
      el.remove();
      if (!document.querySelector('.docs-overlay')) document.body.classList.remove('docs-open');
      if (opener && opener.isConnected && typeof opener.focus === 'function' && !document.querySelector('.docs-overlay')) opener.focus({ preventScroll: true });
    };
    const close = () => {
      remove();
      if (panel && window.LiscoPanels) window.LiscoPanels.closed(panel.key);
      return true;
    };
    if (panel && window.LiscoPanels) window.LiscoPanels.opened(panel.key, panel.id, remove, el);
    document.addEventListener('keydown', onKey);
    el.addEventListener('mousedown', (e) => { if (e.target === el) el.dataset.downOnBackdrop = '1'; else delete el.dataset.downOnBackdrop; });
    el.addEventListener('click', (e) => {
      if (e.target === el && el.dataset.downOnBackdrop) close();
      if (e.target.closest('[data-act="close"]')) close();
    });
    // The first box gets the cursor, unless the person is already in a box of this pop-up: typing
    // that has started must not jump to another box.
    setTimeout(() => {
      if (typingIn(el)) return;
      (el.querySelector('[autofocus]') || el.querySelector('input, select, textarea, button'))?.focus();
    }, 30);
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

  // A message about one field (the server names it) goes under that field, which gets the focus.
  // Returns false when the pop-up has no such field.
  function fieldError(s, field, msg) {
    s.el.querySelectorAll('[data-el="fieldError"]').forEach((n) => n.remove());
    s.el.querySelectorAll('[data-k][aria-invalid]').forEach((f) => { f.removeAttribute('aria-invalid'); f.removeAttribute('aria-describedby'); });
    const input = field && msg ? s.el.querySelector(`[data-k="${CSS.escape(field)}"]`) : null;
    if (!input) return false;
    const note = document.createElement('small');
    note.className = 'docs-field-note sa-field-error';
    note.dataset.el = 'fieldError';
    note.id = `saFieldError-${field}`;
    note.setAttribute('role', 'alert');
    note.textContent = msg;
    (input.closest('label') || input.parentElement).appendChild(note);
    input.setAttribute('aria-invalid', 'true');
    input.setAttribute('aria-describedby', note.id);
    input.focus();
    input.addEventListener('input', () => fieldError(s, null, ''), { once: true });
    return true;
  }

  // Runs a save from a pop-up: disables its button, shows the error inside the pop-up.
  async function saving(s, btn, fn) {
    formError(s, '');
    fieldError(s, null, '');
    btn.disabled = true;
    const label = btn.textContent;
    btn.textContent = 'Saving\u2026';
    try {
      await fn();
    } catch (err) {
      if (!fieldError(s, err.field, err.message)) formError(s, err.message);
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
  const cust = { list: null, owners: null, ownersReady: null };
  const CUST_URL = { path: '/admin/customers', filters: { due: 'due', owner: 'owner' } };

  async function customers() {
    if (!cust.list) {
      const name = (c) => c.companyName || c.contactName || '';
      cust.list = window.LiscoList.create(mount('customers'), {
        searchPlaceholder: 'Search company, contact, GSTIN, phone, email',
        filters: [
          { key: 'due', label: 'Money due only', type: 'check' },
          { key: 'owner', label: 'Salesperson', type: 'select', options: () => [['', 'All salespeople'], ...(cust.owners || []).map((u) => [String(u.id), u.name])] },
        ],
        exportName: 'customers',
        actions: [
          { label: 'Import CSV', icon: 'upload', onClick: () => importWizard('customers', () => cust.list.reload()) },
          { label: '+ New customer', primary: true, onClick: () => editCustomer(null, () => cust.list.reload()) },
        ],
        columns: [
          { label: 'Company', cls: 'fl-wide', html: (c) => `<b>${esc(name(c))}</b>${c.isActive ? '' : ' <span class="badge badge-gray">Inactive</span>'}<div class="cell-sub">${esc(c.companyName ? c.contactName : '')}${c.phone ? ` &middot; ${esc(c.phone)}` : ''}</div>`,
            text: name, sort: name },
          { label: 'Contact', exportOnly: true, text: (c) => (c.companyName ? c.contactName : '') },
          { label: 'Phone', exportOnly: true, text: (c) => c.phone || '' },
          { label: 'Email', exportOnly: true, text: (c) => c.email || '' },
          { label: 'GSTIN', cls: 'mono', html: (c) => esc(c.gstin) || '<span class="cell-sub">&mdash;</span>', text: (c) => c.gstin || '', sort: (c) => c.gstin || '' },
          { label: 'State', html: (c) => esc(c.billingState || (c.country !== 'India' ? c.country : '')), text: (c) => c.billingState || c.country || '', sort: (c) => c.billingState || '' },
          { label: 'Salesperson', html: (c) => esc(c.ownerName), text: (c) => c.ownerName || '', sort: (c) => c.ownerName || '' },
          { label: 'Quoted', cls: 'num tabular', html: (c) => `${inrShort(c.stats.quoted)}<div class="cell-sub">${c.stats.quotations} quote${c.stats.quotations === 1 ? '' : 's'}</div>`, text: (c) => c.stats.quoted, sort: (c) => Number(c.stats.quoted) },
          { label: 'Invoiced', cls: 'num tabular', html: (c) => inrShort(c.stats.invoiced), text: (c) => c.stats.invoiced, sort: (c) => Number(c.stats.invoiced) },
          { label: 'Received', cls: 'num tabular', html: (c) => inrShort(c.stats.received), text: (c) => c.stats.received, sort: (c) => Number(c.stats.received) },
          { label: 'Due', cls: 'num tabular', html: (c) => {
            const due = c.stats.due > 0 ? `<b class="sa-due">${inrShort(c.stats.due)}</b>` : '';
            const refund = c.stats.refundDue > 0 ? `<div class="cell-sub sa-refund">refund due ${inrShort(c.stats.refundDue)}</div>` : '';
            return due || refund ? due + refund : '<span class="cell-sub">&mdash;</span>';
          }, text: (c) => c.stats.due, sort: (c) => Number(c.stats.due) },
        ],
        rowAttrs: (c) => `class="row-click" data-id="${c.id}" tabindex="0"`,
        load: async (st) => {
          listToUrl(st, CUST_URL);
          const f = st.active();
          const params = new URLSearchParams();
          if (st.search) params.set('search', st.search);
          if (f.due) params.set('due', '1');
          if (f.owner) params.set('ownerId', f.owner);
          const data = await api(`/api/customers?${params}`);
          cust.truncated = Boolean(data.truncated);
          return data.customers;
        },
        summary: () => (cust.truncated ? `&middot; ${TRUNCATED}` : ''),
        empty: (st) => (st.search || st.filters.due || st.filters.owner ? 'No customers match.'
          : 'No customers yet. A customer is made automatically with the first quotation for a visitor, or add or import them.'),
      });
      const tbody = cust.list.tbody;
      const open = (e) => { const tr = e.target.closest('tr[data-id]'); if (tr && !e.target.closest('button, a')) openCustomer(Number(tr.dataset.id)); };
      tbody.addEventListener('click', open);
      tbody.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('tr[data-id]')) { e.preventDefault(); open(e); } });
      // The salesperson filter's names; a filter chip from the address shows the name once they arrive.
      cust.ownersReady = api('/api/salespeople').then((d) => { cust.owners = d.salespeople || []; }).catch(() => { cust.owners = []; })
        .then(() => { if (cust.list.state.filters.owner) cust.list.redraw(); });
    }
    return reloadFromUrl(cust.list, mount('customers'), CUST_URL);
  }

  function customerForm(c = {}) {
    const v = (k) => esc(c[k] || '');
    return `
      <div class="docs-grid">
        <label class="docs-span2">Company<input data-k="company_name" maxlength="200" value="${v('companyName')}" autofocus></label>
        <label>Contact name<input data-k="contact_name" maxlength="160" value="${v('contactName')}"></label>
        <label><span class="docs-lbl">GSTIN <span class="docs-hint">optional</span></span><input data-k="gstin" maxlength="15" class="upper" value="${v('gstin')}" placeholder="e.g. ${D().GSTIN_EXAMPLE}" autocomplete="off"></label>
        <label>Phone<input data-k="phone" maxlength="40" value="${v('phone')}"></label>
        <label>Email<input data-k="email" type="email" maxlength="160" value="${v('email')}"></label>
        <label class="docs-span2">Billing address<textarea data-k="billing_address" rows="2" maxlength="400">${v('billingAddress')}</textarea></label>
        <label><span class="docs-lbl">Billing state <span class="docs-hint">filled from the GSTIN</span></span><input data-k="billing_state" list="saStates" maxlength="60" value="${v('billingState')}"></label>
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
    gstinHelper(s, '[data-k="gstin"]', '[data-k="billing_state"]');
    s.$('[data-act="save"]').addEventListener('click', (e) => saving(s, e.target, async () => {
      const body = readForm(s);
      const data = c ? await api(`/api/customers/${c.id}`, { method: 'PUT', body }) : await api('/api/customers', { method: 'POST', body });
      s.close(true);
      cfg.toast(c ? 'Customer saved' : 'Customer added');
      if (after) after(data.customer);
    }));
  }

  // What the customer owes, and what is owed back to them (paid or credited beyond a total).
  function dueStat(st) {
    const refund = Number(st.refundDue || 0);
    if (st.due > 0) return `<div class="sa-stat-due"><span>Due</span><b>${inrShort(st.due)}</b>${refund > 0 ? `<small>Refund due ${inrShort(refund)}</small>` : ''}</div>`;
    if (refund > 0) return `<div class="sa-stat-refund"><span>Refund due</span><b>${inrShort(refund)}</b></div>`;
    return `<div><span>Due</span><b>${inrShort(st.due)}</b></div>`;
  }

  // A newer openCustomer(), or Back/Forward to another address while this one was loading, wins.
  let custSeq = 0;
  async function openCustomer(id) {
    const my = ++custSeq;
    if (window.LiscoPanels) window.LiscoPanels.opening('customer', id);
    let data;
    try {
      data = await api(`/api/customers/${id}`);
    } catch (err) {
      if (my !== custSeq) return;
      if (window.LiscoPanels) window.LiscoPanels.closed('customer');
      cfg.toast(err.message, true);
      return;
    }
    if (my !== custSeq) return;
    if (window.LiscoPanels && new URLSearchParams(window.location.search).get('customer') !== String(id)) return;
    const c = data.customer;
    const st = c.stats;
    const s = sheet(`
      ${head(esc(c.companyName || c.contactName), [c.contactName && c.companyName ? esc(c.contactName) : '', c.gstin ? `GSTIN ${esc(c.gstin)}` : '', esc(c.ownerName)].filter(Boolean).join(' &middot; '))}
      <div class="docs-body">
        <div class="sa-stats">
          <div><span>Quoted</span><b>${inrShort(st.quoted)}</b></div>
          <div><span>Invoiced</span><b>${inrShort(st.invoiced)}</b></div>
          <div><span>Received</span><b>${inrShort(st.received)}</b></div>
          ${dueStat(st)}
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
  const pay = { list: null, totalInr: 0, dueInr: 0, dueCount: 0, foreign: 0, truncated: false, rates: null, exhibitions: null };
  // An address with a tab the page doesn't have (an old or mistyped link) shows the Due tab.
  // ?exhibition=<id> keeps one exhibition's payments or dues (both tabs), as on the document lists.
  const PAY_URL = { path: '/admin/payments', tab: 'received', tabs: ['received', 'due'], otherTab: 'due', filters: { mode: 'mode', from: 'from', to: 'to', exhibition: 'exhibition' } };
  // The Exhibition filter's choices: the exhibitions, then the archived ones marked "(archived)",
  // as the document lists have them. Asked again each time the page is shown (one may have been
  // added); a chosen one that no longer exists is let go.
  async function loadPayExhibitions() {
    try {
      const all = (await api('/api/exhibitions?includeArchived=1')).exhibitions || [];
      pay.exhibitions = [...all.filter((x) => !x.archived), ...all.filter((x) => x.archived)];
    } catch { return; } // offline: the filter keeps its last choices
    const st = pay.list.state;
    if (st.filters.exhibition && !pay.exhibitions.some((x) => String(x.id) === String(st.filters.exhibition))) {
      st.filters.exhibition = '';
      st.page = 1;
      pay.list.redrawBar();
      pay.list.reload();
      return;
    }
    pay.list.redrawBar();
  }
  const payExhibitionName = (id) => {
    const x = (pay.exhibitions || []).find((e) => String(e.id) === String(id));
    return x ? `${x.name}${x.archived ? ' (archived)' : ''}` : '';
  };
  // A due amount in rupees, so sorting never compares dollars with rupees: the document's own rate
  // when the server gives it, else today's rate from Settings > Currencies.
  const dueInr = (d, n) => {
    if (!d.currency || d.currency === 'INR') return Number(n || 0);
    return Number(n || 0) * (Number(d.exchangeRate) || (pay.rates && pay.rates[d.currency]) || 1);
  };
  // From 1439 px down (sales.css), Against folds into a line under the customer and Mode under the
  // date (Received), and Paid under the total (Due), so Amount and Due stay in view beside the
  // pinned buttons instead of sliding under them. The columns are still there for sorting and export.
  const againstLink = (p) => `<button type="button" class="link-btn nowrap" data-pact="doc" data-id="${p.documentId}">${esc(p.documentNumber)}</button>`;
  const modeText = (p) => `${p.modeLabel}${p.reference ? ` \u00b7 ${p.reference}` : ''}`;
  const RECEIVED_COLS = [
    { label: 'Receipt', cls: 'nowrap', html: (p) => `<b>${esc(p.receiptNumber)}</b><div class="cell-sub">by ${esc(p.recordedBy)}</div>`, text: (p) => p.receiptNumber, sort: (p) => p.receiptNumber },
    { label: 'Against', cls: 'sa-col-fold', html: (p) => `${againstLink(p)}<div class="cell-sub">${esc(p.documentTypeLabel)}</div>`,
      text: (p) => p.documentNumber, sort: (p) => p.documentNumber },
    { label: 'Customer', cls: 'fl-wide', html: (p) => `${esc(p.customer)}<div class="cell-sub sa-fold">${againstLink(p)} &middot; ${esc(p.documentTypeLabel)}</div>`, text: (p) => p.customer || '', sort: (p) => p.customer || '' },
    { label: 'Mode', cls: 'sa-col-fold', html: (p) => `${esc(p.modeLabel)}${p.reference ? `<div class="cell-sub">${esc(p.reference)}</div>` : ''}`, text: (p) => p.modeLabel, sort: (p) => p.modeLabel },
    { label: 'Reference', exportOnly: true, text: (p) => p.reference || '' },
    { label: 'Paid on', cls: 'nowrap', html: (p) => `${esc(D().fmtDate(p.paidOn))}<div class="cell-sub sa-fold" title="${esc(modeText(p))}">${esc(modeText(p))}</div>`, text: (p) => p.paidOn, sort: (p) => p.paidOn },
    { label: 'Amount', cls: 'num tabular nowrap', html: (p) => `<b>${money(p.amount, p.currency)}</b>${p.currency !== 'INR' ? `<div class="cell-sub">${inrShort(p.amountInr)}</div>` : ''}`,
      text: (p) => p.amount, sort: (p) => Number(p.amountInr ?? p.amount) },
    { label: 'Currency', exportOnly: true, text: (p) => p.currency },
    { label: '', cls: 'num sa-row-actions', html: (p) => `
      <button type="button" class="btn btn-sm btn-ghost" data-pact="receipt" data-id="${p.id}">Receipt</button>
      <button type="button" class="btn btn-sm btn-ghost sa-danger-text" data-pact="delete" data-id="${p.id}" data-number="${esc(p.receiptNumber)}">Delete</button>` },
  ];
  const DUE_COLS = [
    { label: 'Document', html: (d) => `<button type="button" class="link-btn nowrap" data-pact="doc" data-id="${d.id}">${esc(d.number)}</button><div class="cell-sub">${esc(d.typeLabel)}</div>`, text: (d) => d.number, sort: (d) => d.number },
    { label: 'Type', exportOnly: true, text: (d) => d.typeLabel },
    { label: 'Customer', cls: 'fl-wide', html: (d) => esc(d.customer), text: (d) => d.customer || '', sort: (d) => d.customer || '' },
    { label: 'Total', cls: 'num tabular nowrap', html: (d) => `${money(d.total, d.currency)}${d.currency && d.currency !== 'INR' ? `<div class="cell-sub">${inrShort(d.totalInr ?? dueInr(d, d.total))}</div>` : ''}`
        + `<div class="cell-sub sa-fold">paid ${money(d.paid, d.currency)}</div>${Number(d.credited) > 0 ? `<div class="cell-sub sa-fold">credited ${money(d.credited, d.currency)}</div>` : ''}`,
      text: (d) => d.total, sort: (d) => Number(d.totalInr ?? dueInr(d, d.total)) },
    { label: 'Paid', cls: 'num tabular nowrap sa-col-fold', html: (d) => `${money(d.paid, d.currency)}${Number(d.credited) > 0 ? `<div class="cell-sub">credited ${money(d.credited, d.currency)}</div>` : ''}`,
      text: (d) => d.paid, sort: (d) => dueInr(d, d.paid) },
    { label: 'Due', cls: 'num tabular nowrap', html: (d) => `<b class="sa-due">${money(d.balance, d.currency)}</b>`, text: (d) => d.balance, sort: (d) => dueInr(d, d.balance) },
    { label: 'Currency', exportOnly: true, text: (d) => d.currency },
    { label: '', cls: 'num', html: (d) => `<button type="button" class="btn btn-sm btn-secondary" data-pact="pay" data-id="${d.id}">Record payment</button>` },
  ];

  async function payments() {
    if (!pay.list) {
      const received = (st) => st.tab === 'received';
      const reload = () => pay.list.reload();
      pay.list = window.LiscoList.create(mount('payments'), {
        tabs: [{ value: 'received', label: 'Received' }, { value: 'due', label: 'Due' }],
        searchPlaceholder: 'Search receipt, invoice number, company, reference',
        filters: [
          { key: 'mode', label: 'Mode', type: 'select', visible: received, options: [['', 'Any mode'], ...Object.entries(PAY_MODES)] },
          { key: 'from', label: 'Paid on or after', type: 'date', visible: received },
          { key: 'to', label: 'Paid on or before', type: 'date', visible: received },
          // Both tabs: the payments for, or the money due on, that exhibition's enquiries.
          { key: 'exhibition', label: 'Exhibition', type: 'select',
            options: () => {
              const list = pay.exhibitions || [];
              const chosen = pay.list && pay.list.state.filters.exhibition;
              // Until the choices have come, the one in the address is still shown as chosen.
              const waiting = chosen && !list.some((x) => String(x.id) === String(chosen)) ? [[chosen, 'Loading…']] : [];
              return [['', 'All exhibitions'], ...list.map((x) => [String(x.id), `${x.name}${x.archived ? ' (archived)' : ''}`]), ...waiting];
            },
            chip: (v) => `Exhibition: ${payExhibitionName(v) || '…'}` },
        ],
        exportName: (st) => (received(st) ? 'payments' : 'money-due'),
        actions: [{ label: '+ Record payment', primary: true, onClick: () => recordPayment(null, reload) }],
        columns: (st) => (received(st) ? RECEIVED_COLS : DUE_COLS),
        load: async (st) => {
          listToUrl(st, PAY_URL);
          if (!received(st)) {
            if (!pay.rates) {
              pay.rates = await api('/api/sales-setup/currencies')
                .then((d) => Object.fromEntries((d.currencies || []).map((c) => [c.code, Number(c.rate)])))
                .catch(() => ({}));
            }
            const dueParams = new URLSearchParams();
            if (st.search) dueParams.set('search', st.search);
            if (st.active().exhibition) dueParams.set('exhibitionId', st.active().exhibition);
            const data = await api(`/api/payments/due${dueParams.toString() ? `?${dueParams}` : ''}`);
            const list = data.documents;
            pay.truncated = Boolean(data.truncated);
            // One rupee figure: a document in another currency counts at its own rate (balanceInr).
            pay.dueInr = list.reduce((sum, d) => sum + (d.currency === 'INR' ? Number(d.balance || 0) : Number(d.balanceInr ?? dueInr(d, d.balance))), 0);
            pay.foreign = list.filter((d) => d.currency !== 'INR').length;
            return list;
          }
          const f = st.active();
          const params = new URLSearchParams();
          if (st.search) params.set('search', st.search);
          for (const k of ['mode', 'from', 'to']) if (f[k]) params.set(k, f[k]);
          if (f.exhibition) params.set('exhibitionId', f.exhibition);
          const data = await api(`/api/payments?${params}`);
          pay.totalInr = data.totalInr;
          pay.truncated = Boolean(data.truncated);
          return data.payments;
        },
        summary: (st) => {
          const more = pay.truncated ? ` &middot; ${TRUNCATED}` : '';
          if (!st.rows.length) return '';
          if (received(st)) return `&middot; <b>${inrShort(pay.totalInr)}</b> received${more}`;
          const foreign = pay.foreign === 1 ? ' (incl. 1 in another currency, at its rate)'
            : pay.foreign ? ` (incl. ${pay.foreign} in other currencies, at their rates)` : '';
          return `&middot; <b class="sa-due">${inrShort(pay.dueInr)}</b> still due${foreign}${more}`;
        },
        empty: (st) => (received(st)
          ? (st.search || Object.values(st.active()).some(Boolean) ? 'No payments match.' : 'No payments recorded yet. Use <b>+ Record payment</b> when money arrives against a proforma or tax invoice.')
          : (st.search || st.active().exhibition ? 'Nothing due matches.' : 'Nothing is due. Every proforma and tax invoice is paid.')),
      });
      pay.list.tbody.addEventListener('click', async (e) => {
        const b = e.target.closest('[data-pact]');
        if (!b) return;
        const id = Number(b.dataset.id);
        if (b.dataset.pact === 'receipt') openPdfBlob(`/api/payments/${id}/receipt`);
        if (b.dataset.pact === 'doc') D().openDocument(id, { onChange: reload });
        if (b.dataset.pact === 'pay') recordPayment(id, reload);
        if (b.dataset.pact === 'delete' && await confirmBox('Delete this payment?', `Receipt ${b.dataset.number} is removed and the invoice shows that amount as due again.`, 'Delete payment', true)) {
          try {
            await api(`/api/payments/${id}`, { method: 'DELETE' });
            cfg.toast('Payment deleted');
            reload();
          } catch (err) { cfg.toast(err.message, true); }
        }
      });
    }
    loadPayExhibitions();
    return reloadFromUrl(pay.list, mount('payments'), PAY_URL);
  }

  // Record a payment: against a given document (its own balance decides what is due, wherever it
  // stands in the due list), or pick one of the documents with money due.
  async function recordPayment(documentId, after) {
    let due = [];
    if (documentId) {
      let data;
      try { data = await api(`/api/documents/${documentId}`); } catch (err) { cfg.toast(err.message, true); return; }
      const d = data.document;
      const b = data.balance;
      if (!b || !(b.balance > 0) || !(data.actions || []).includes('recordPayment')) {
        const inv = (data.derived || []).find((x) => x.type === 'invoice' && x.stage !== 'cancelled');
        let msg = `Nothing is due on ${d.number}.`;
        if (d.stage === 'cancelled') msg = `${d.number} is cancelled, so nothing is due on it.`;
        else if (d.stage === 'revised') msg = `${d.number} was revised. Record the payment against its latest revision.`;
        else if (d.stage === 'invoiced' || inv) msg = `Record the payment against the tax invoice${inv ? ` ${inv.number}` : ''} made from ${d.number}.`;
        cfg.toast(msg, true);
        return;
      }
      due = [{ id: d.id, number: d.number, customer: d.customer.company || d.customer.name, currency: d.currency, total: b.total, paid: b.paid, credited: b.credited, balance: b.balance }];
    } else {
      try { due = (await api('/api/payments/due')).documents; } catch (err) { cfg.toast(err.message, true); return; }
      if (!due.length) { cfg.toast('Nothing is due. Every proforma and tax invoice is paid.'); return; }
    }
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
    s.$('.docs-sheet').setAttribute('data-save-ready', '');
    const pick = s.$('[data-k="documentId"]');
    if (documentId) pick.value = String(documentId);
    const sync = () => {
      const d = due.find((x) => String(x.id) === pick.value);
      s.$('[data-el="cur"]').textContent = d.currency;
      s.$('[data-k="amount"]').value = d.balance;
      s.$('[data-k="amount"]').max = d.balance;
      s.$('[data-el="balanceNote"]').textContent = `Total ${money(d.total, d.currency)}, paid so far ${money(d.paid, d.currency)}${Number(d.credited) > 0 ? `, credited ${money(d.credited, d.currency)}` : ''}, due ${money(d.balance, d.currency)}.`;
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
        <div class="card"><div class="card-bar"><span class="card-bar-note" data-el="count"></span><button type="button" class="btn btn-primary" data-act="new">+ Add GST rate</button></div><div class="table-wrap"><table class="table sa-tax-table"><thead><tr><th>Name</th><th class="num">Rate</th><th>Description</th><th class="num">Products</th><th>Actions</th></tr></thead><tbody data-el="rows"></tbody></table></div></div>`;
      root.querySelector('[data-act="new"]').addEventListener('click', () => editTax(null));
      root.querySelector('[data-el="rows"]').addEventListener('click', async (e) => {
        const b = e.target.closest('[data-tact]');
        if (!b) return;
        const t = root._taxes.find((x) => x.id === Number(b.dataset.id));
        try {
          if (b.dataset.tact === 'edit') editTax(t);
          if (b.dataset.tact === 'default') { await api(`/api/sales-setup/taxes/${t.id}`, { method: 'PUT', body: { isDefault: true } }); cfg.toast(`${t.name} is now the default`); taxes(); }
          if (b.dataset.tact === 'delete' && await confirmBox(`Delete ${t.name}?`, 'This can\'t be undone. A rate already used on a product or document can\'t be deleted.', 'Delete', true)) {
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
      root.querySelector('[data-el="count"]').textContent = `${list.length} GST rate${list.length === 1 ? '' : 's'}`;
      const ic = (n) => (window.LeadProIcon ? window.LeadProIcon(n) : '');
      tbody.innerHTML = list.map((t) => `
        <tr>
          <td><span class="sa-name-cell"><b>${esc(t.name)}</b>${t.isDefault ? '<span class="badge badge-blue">Default</span>' : `<button type="button" class="sa-default-btn" data-tact="default" data-id="${t.id}" title="Pick this rate first for new products">Set as default</button>`}</span></td>
          <td class="num tabular">${t.rate}%</td>
          <td>${esc(t.description) || '<span class="cell-sub">&mdash;</span>'}</td>
          <td class="num tabular">${t.products}</td>
          <td class="num"><span class="sa-icon-actions">
            <button type="button" class="sa-icon-btn" data-tact="edit" data-id="${t.id}" title="Edit" aria-label="Edit ${esc(t.name)}">${ic('edit')}</button>
            ${t.isDefault ? '' : `<button type="button" class="sa-icon-btn is-danger" data-tact="delete" data-id="${t.id}" title="Delete" aria-label="Delete ${esc(t.name)}">${ic('trash')}</button>`}
          </span></td>
        </tr>`).join('');
    } catch (err) {
      tbody.innerHTML = empty(esc(err.message), 5);
    }
  }

  function editTax(t) {
    const s = sheet(`${head(t ? `Edit ${esc(t.name)}` : 'Add GST rate')}
      <div class="docs-body"><div class="docs-error hidden" data-el="error" role="alert"></div>
        <div class="docs-grid">
          <label>Name<input data-k="name" maxlength="80" value="${esc(t ? t.name : '')}" placeholder="e.g. GST 18%" autofocus></label>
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
          if (what === 'delete') {
            if (!(await confirmBox(`Delete ${item.name || item.label}?`, 'This can\'t be undone. One already used on a quotation or invoice can\'t be deleted.', 'Delete', true))) return;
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
      const count = (el, n, one, many) => { const e = view.querySelector(`[data-el="${el}"]`); if (e) e.textContent = `${n} ${n === 1 ? one : many}`; };
      count('branchCount', branches.length, 'branch', 'branches');
      count('bankCount', banks.length, 'account', 'accounts');
      const ic = (n) => (window.LeadProIcon ? window.LeadProIcon(n) : '');
      const actions = (kind, x, name) => `
        <div class="sa-tile-actions">
          <button type="button" class="sa-icon-btn" data-bact="${kind}:edit" data-id="${x.id}" title="Edit" aria-label="Edit ${esc(name)}">${ic('edit')}</button>
          ${x.isDefault ? '' : `<button type="button" class="sa-icon-btn is-danger" data-bact="${kind}:delete" data-id="${x.id}" title="Delete" aria-label="Delete ${esc(name)}">${ic('trash')}</button>`}
        </div>`;
      const head = (kind, x, name, sub, iconName) => `
        <div class="sa-tile-head">
          <span class="sa-tile-icon">${ic(iconName)}</span>
          <div class="sa-tile-name">
            <div class="sa-tile-title"><b>${esc(name)}</b>${x.isDefault ? '<span class="badge badge-blue">Default</span>' : `<button type="button" class="sa-default-btn" data-bact="${kind}:default" data-id="${x.id}" title="Use this ${kind === 'bank' ? 'account' : 'branch'} by default on new documents">Set as default</button>`}</div>
            ${sub ? `<div class="sa-tile-sub" title="${esc(sub)}">${esc(sub)}</div>` : ''}
          </div>
          ${actions(kind, x, name)}
        </div>`;
      // One label + value cell. `value` is plain text; `opt.html` is already-escaped markup.
      const kv = (label, value, opt = {}) => {
        const has = opt.html != null ? Boolean(opt.html) : Boolean(value);
        const body = opt.html != null ? opt.html : esc(value);
        const cls = [opt.mono && has ? 'mono' : '', opt.wrap ? 'wrap' : '', has ? '' : 'is-empty'].filter(Boolean).join(' ');
        return `<div${opt.wide ? ' class="wide"' : ''}><dt>${label}</dt><dd${cls ? ` class="${cls}"` : ''}${has && !opt.wrap ? ` title="${esc(value || '')}"` : ''}>${has ? body : (opt.missing ? '<span class="sa-due">Missing</span>' : '&mdash;')}</dd></div>`;
      };
      const none = (text) => `<div class="sa-tiles-empty">${text}</div>`;
      bt.innerHTML = branches.length ? branches.map((b) => `
        <article class="sa-tile${b.isDefault ? ' is-default' : ''}">
          ${head('branch', b, b.name, b.legalName, 'building')}
          <dl class="sa-kv">
            ${kv('GSTIN', b.gstin, { mono: true, missing: true })}
            ${kv('State', b.state, { missing: true })}
            ${kv('Address', (b.address || '').replace(/\n/g, ', '), { wide: true, wrap: true })}
            ${kv('Contact', '', { wide: true, wrap: true, html: [b.phone, b.email].filter(Boolean).map((t) => `<span class="nowrap">${esc(t)}</span>`).join(' <span class="sa-sep">&middot;</span> ') })}
          </dl>
        </article>`).join('') : none('No company details yet. Add your company: the first one becomes the default.');
      const branchName = (id) => (branches.find((b) => b.id === id) || {}).name || '';
      kt.innerHTML = banks.length ? banks.map((k) => `
        <article class="sa-tile${k.isDefault ? ' is-default' : ''}">
          ${head('bank', k, k.label, k.accountName, 'wallet')}
          <dl class="sa-kv">
            ${kv('Bank', k.bankName)}
            ${kv('Bank branch', k.bankBranch)}
            ${kv('Account no.', k.last4 ? `•••• ${k.last4}` : '', { mono: true })}
            ${kv('IFSC', k.ifsc, { mono: true })}
            ${kv('UPI ID', k.upiId)}
            ${kv('Used for', k.branchId ? branchName(k.branchId) : (k.isDefault ? 'Every branch without its own account' : 'When chosen on a document'), { wrap: true })}
          </dl>
        </article>`).join('') : none('No bank account yet. Add one so customers can pay against proforma and tax invoices.');
    } catch (err) {
      bt.innerHTML = `<div class="sa-tiles-empty">${esc(err.message)}</div>`;
    }
  }

  function editBranch(b) {
    const v = (k) => esc(b ? b[k] : '');
    const s = sheet(`${head(b ? `Edit ${esc(b.name)}` : 'Add branch', 'A branch with its own GSTIN, or your only company')}
      <div class="docs-body"><div class="docs-error hidden" data-el="error" role="alert"></div>
        <div class="docs-grid">
          <label><span class="docs-lbl">Branch name <span class="docs-hint">for you, e.g. Head office, Pune</span></span><input data-k="name" maxlength="80" value="${v('name') || (cb.branches.length ? '' : 'Head office')}" autofocus></label>
          <label><span class="docs-lbl">Legal name <span class="docs-hint">printed on documents</span></span><input data-k="legalName" maxlength="160" value="${v('legalName')}"></label>
          <label>GSTIN<input data-k="gstin" maxlength="15" class="upper" value="${v('gstin')}" placeholder="e.g. ${D().GSTIN_EXAMPLE_GJ}" autocomplete="off"></label>
          <label><span class="docs-lbl">State <span class="docs-hint">filled from the GSTIN</span></span><input data-k="state" list="saBranchStates" maxlength="60" value="${v('state')}"></label>
          <label class="docs-span2">Address<textarea data-k="address" rows="3" maxlength="400">${v('address')}</textarea></label>
          <label>Phone<input data-k="phone" maxlength="40" value="${v('phone')}"></label>
          <label>Email<input data-k="email" type="email" maxlength="160" value="${v('email')}"></label>
          <label class="docs-span2">Website<input data-k="website" maxlength="200" value="${v('website')}"></label>
        </div>
        <datalist id="saBranchStates">${cb.states.map((st) => `<option value="${esc(st)}">`).join('')}</datalist>
      </div>
      <div class="docs-foot"><button type="button" class="docs-btn docs-btn-ghost" data-act="close">Cancel</button><button type="button" class="docs-btn docs-btn-primary" data-act="save">${b ? 'Save' : 'Add branch'}</button></div>`, { size: 'md' });
    gstinHelper(s, '[data-k="gstin"]', '[data-k="state"]');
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
          <label>Bank<input data-k="bankName" maxlength="120" value="${v('bankName')}" placeholder="e.g. HDFC Bank" autofocus></label>
          <label>Bank branch<input data-k="bankBranch" maxlength="120" value="${v('bankBranch')}"></label>
          <label class="docs-span2">Account name<input data-k="accountName" maxlength="160" value="${v('accountName')}"></label>
          <label>Account number<input data-k="accountNumber" maxlength="34" inputmode="numeric" value="${v('accountNumber')}"></label>
          <label>IFSC<input data-k="ifsc" maxlength="11" class="upper" value="${v('ifsc')}" placeholder="e.g. HDFC0001234"></label>
          <label><span class="docs-lbl">UPI ID <span class="docs-hint">optional</span></span><input data-k="upiId" maxlength="80" value="${v('upiId')}"></label>
          <label><span class="docs-lbl">Short name <span class="docs-hint">shown when choosing</span></span><input data-k="label" maxlength="80" value="${v('label')}" placeholder="e.g. HDFC current a/c"></label>
          <label class="docs-span2">Use for branch<select data-k="branchId"><option value="">Any branch (choose on the document)</option>${cb.branches.map((b) => `<option value="${b.id}" ${k && k.branchId === b.id ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select></label>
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
        <div class="card"><div class="card-bar"><span class="card-bar-note" data-el="count"></span><button type="button" class="btn btn-primary" data-act="new">+ Add currency</button></div><div class="table-wrap"><table class="table sa-cur-table"><thead><tr><th>Currency</th><th>Symbol</th><th class="num">1 unit in rupees</th><th>In words</th><th>Actions</th></tr></thead><tbody data-el="rows"></tbody></table></div></div>`;
      root.querySelector('[data-act="new"]').addEventListener('click', () => editCurrency(null));
      root.querySelector('[data-el="rows"]').addEventListener('click', async (e) => {
        const b = e.target.closest('[data-cact]');
        if (!b) return;
        const c = root._cur.find((x) => x.id === Number(b.dataset.id));
        try {
          if (b.dataset.cact === 'edit') editCurrency(c);
          if (b.dataset.cact === 'delete' && await confirmBox(`Delete ${c.code}?`, 'This can\'t be undone. A currency already used on a quotation or invoice can\'t be deleted.', 'Delete', true)) {
            await api(`/api/sales-setup/currencies/${c.id}`, { method: 'DELETE' });
            cfg.toast(`${c.code} deleted`);
            currencies();
          }
        } catch (err) { cfg.toast(err.message, true); }
      });
    }
    const tbody = root.querySelector('[data-el="rows"]');
    try {
      const { currencies: list } = await api('/api/sales-setup/currencies');
      root._cur = list;
      root.querySelector('[data-el="count"]').textContent = `${list.length} currenc${list.length === 1 ? 'y' : 'ies'}`;
      const ic = (n) => (window.LeadProIcon ? window.LeadProIcon(n) : '');
      tbody.innerHTML = list.map((c) => {
        const base = c.code === 'INR';
        return `
        <tr>
          <td><span class="sa-name-cell"><b>${esc(c.code)}</b>${base ? '<span class="badge badge-blue">Base</span>' : ''}</span><div class="cell-sub">${esc(c.name)}</div></td>
          <td>${esc(c.symbol)}</td>
          <td class="num tabular">${base ? '1' : `\u20b9${c.rate.toLocaleString('en-IN', { maximumFractionDigits: 4 })}`}<div class="cell-sub">${base ? 'all rates are against it' : `updated ${esc(D().fmtDate(c.updatedAt))}`}</div></td>
          <td>${esc(c.unitName)}${c.fractionName ? ` / ${esc(c.fractionName)}` : ''}</td>
          <td class="num">${base ? '' : `<span class="sa-icon-actions">
            <button type="button" class="sa-icon-btn" data-cact="edit" data-id="${c.id}" title="Edit rate" aria-label="Edit ${esc(c.code)} rate">${ic('edit')}</button>
            <button type="button" class="sa-icon-btn is-danger" data-cact="delete" data-id="${c.id}" title="Delete" aria-label="Delete ${esc(c.code)}">${ic('trash')}</button>
          </span>`}</td>
        </tr>`;
      }).join('');
    } catch (err) {
      tbody.innerHTML = empty(esc(err.message), 5);
    }
  }

  function editCurrency(c) {
    const s = sheet(`${head(c ? `Edit ${esc(c.code)}` : 'Add currency')}
      <div class="docs-body"><div class="docs-error hidden" data-el="error" role="alert"></div>
        <div class="docs-grid">
          <label>Code<input data-k="code" maxlength="3" class="upper" value="${esc(c ? c.code : '')}" ${c ? 'disabled' : 'autofocus'} placeholder="e.g. SGD"></label>
          <label>Name<input data-k="name" maxlength="60" value="${esc(c ? c.name : '')}" placeholder="e.g. Singapore dollar"></label>
          <label>Symbol<input data-k="symbol" maxlength="6" value="${esc(c ? c.symbol : '')}" placeholder="e.g. S$"></label>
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
  // DOCUMENT TEMPLATES: Templates > Quotation, Sales order, Proforma invoice, Tax invoice, Credit note.
  // Each page lists that document's PDF designs and holds what every new one starts with.
  // ===========================================================================
  const DOC_WORDS = {
    quotation: ['Quotation', 'quotation', 'quotations'],
    sales_order: ['Sales order', 'sales order', 'sales orders'],
    proforma: ['Proforma invoice', 'proforma invoice', 'proforma invoices'],
    invoice: ['Tax invoice', 'tax invoice', 'tax invoices'],
    credit_note: ['Credit note', 'credit note', 'credit notes'],
  };
  const DOC_DEFAULTS = {
    quotation: { days: ['quotation_validity_days', 'Valid for (days)', 'Sets the "valid until" date of a new quotation.'], terms: 'quotation_terms' },
    // No default delivery date: it is typed on each order.
    sales_order: { terms: 'sales_order_terms' },
    proforma: { days: ['proforma_validity_days', 'Pay within (days)', 'Sets the "pay by" date of a new proforma invoice.'], terms: 'proforma_terms' },
    invoice: {
      days: ['invoice_due_days', 'Due in (days)', 'Sets the due date of a new tax invoice.'], terms: 'invoice_terms',
      // Exports without IGST need a letter of undertaking (LUT) or bond; its number prints on the invoice.
      lut: ['doc_lut_number', 'LUT / bond number (for export invoices)', 'Printed on export tax invoices with "Supply meant for export under LUT/bond without payment of IGST". Leave empty if you do not export.'],
    },
    credit_note: {},
  };

  // Templates > Quotation / Proforma invoice / Tax invoice / Credit note: the PDF designs of one document type.
  async function docTemplates(type) {
    const root = mount(`tpl-${type.replace('_', '-')}`);
    if (!root || !DOC_WORDS[type]) return;
    const [Label, one, many] = DOC_WORDS[type];
    const reload = () => docTemplates(type);
    if (!root.dataset.built) {
      root.dataset.built = '1';
      root.innerHTML = `
        <div class="card">
          <div class="card-bar"><div class="card-bar-head"><h3 class="card-title">Designs</h3><span class="card-bar-note" data-el="count"></span></div>
            <button type="button" class="btn btn-primary" data-act="new">+ New design</button></div>
          <div class="docs-warn hidden" data-el="engine">Google Chrome was not found on the server, so PDFs use the built-in design and these designs are not used yet. Install Chrome (or set CHROME_PATH) to print with them.</div>
          <div class="table-wrap"><table class="table sa-tpl-table"><thead><tr><th>Name</th><th>Used for</th><th>Last changed</th><th>Actions</th></tr></thead><tbody data-el="rows"><tr><td colspan="4" class="empty-state">Loading&hellip;</td></tr></tbody></table></div>
        </div>`;
      const findT = (id) => (root._list || []).find((x) => x.id === Number(id));
      root.querySelector('[data-act="new"]').addEventListener('click', () => {
        const base = (root._list || []).find((x) => x.isDefault) || (root._list || [])[0];
        templateEditor(null, { type, baseId: base && base.id, name: `New ${one} design`, after: reload });
      });
      root.querySelector('[data-el="rows"]').addEventListener('click', async (e) => {
        const b = e.target.closest('[data-pact]');
        const tr = e.target.closest('tr[data-id]');
        if (!b) { if (tr) templateEditor(Number(tr.dataset.id), { after: reload }); return; }
        const t = findT(b.dataset.id);
        if (!t) return;
        try {
          if (b.dataset.pact === 'edit') templateEditor(t.id, { after: reload });
          if (b.dataset.pact === 'copy') templateEditor(null, { type, baseId: t.id, name: `${t.name} (copy)`, after: reload });
          if (b.dataset.pact === 'default') {
            await api(`/api/sales-setup/print-templates/${t.id}`, { method: 'PUT', body: { isDefault: true } });
            cfg.toast(`New ${many} now use "${t.name}"`);
            reload();
          }
          if (b.dataset.pact === 'delete' && await confirmBox(`Delete "${t.name}"?`, `This can't be undone. ${Label}s made with it will print with the default design.`, 'Delete', true)) {
            await api(`/api/sales-setup/print-templates/${t.id}`, { method: 'DELETE' });
            cfg.toast('Design deleted');
            reload();
          }
        } catch (err) { cfg.toast(err.message, true); }
      });
    }
    const rows = root.querySelector('[data-el="rows"]');
    try {
      const data = await api('/api/sales-setup/print-templates');
      const list = data.templates.filter((t) => t.docType === type);
      root._list = list;
      root.querySelector('[data-el="engine"]').classList.toggle('hidden', data.engine !== 'builtin');
      root.querySelector('[data-el="count"]').textContent = `${list.length} design${list.length === 1 ? '' : 's'}`;
      const ic = (n) => (window.LeadProIcon ? window.LeadProIcon(n) : '');
      rows.innerHTML = list.map((t) => `
        <tr data-id="${t.id}" class="sa-click-row" title="Open the design">
          <td><span class="sa-name-cell"><b>${esc(t.name)}</b>${t.isDefault ? '<span class="badge badge-blue">Default</span>' : `<button type="button" class="sa-default-btn" data-pact="default" data-id="${t.id}" title="Use this design for new ${many}">Set as default</button>`}${t.isSystem ? '<span class="badge badge-gray">Built in</span>' : ''}</span></td>
          <td class="cell-sub">${t.isDefault ? `Every new ${one}` : 'When chosen on a document'}</td>
          <td class="nowrap">${esc(D().fmtDate(t.updatedAt))}</td>
          <td class="num"><span class="sa-icon-actions">
            <button type="button" class="sa-icon-btn" data-pact="edit" data-id="${t.id}" title="Edit" aria-label="Edit ${esc(t.name)}">${ic('edit')}</button>
            <button type="button" class="sa-icon-btn" data-pact="copy" data-id="${t.id}" title="Make a copy" aria-label="Copy ${esc(t.name)}">${ic('copy')}</button>
            ${t.isDefault || t.isSystem ? '' : `<button type="button" class="sa-icon-btn is-danger" data-pact="delete" data-id="${t.id}" title="Delete" aria-label="Delete ${esc(t.name)}">${ic('trash')}</button>`}
          </span></td>
        </tr>`).join('') || empty('No designs yet. Click "+ New design".', 4);
    } catch (err) {
      rows.innerHTML = empty(esc(err.message), 4);
    }
  }

  // Settings > Documents: what every new quotation / proforma / tax invoice starts with (days, terms),
  // and the Meta template that carries each document's PDF on WhatsApp. One form, one Save.
  const DOC_ICONS = { quotation: 'file', sales_order: 'order', proforma: 'note', invoice: 'receipt', credit_note: 'reply' };
  const DOC_INTRO = {
    quotation: 'The offer you send a visitor after the exhibition.',
    sales_order: 'Confirms what the customer ordered, before the invoices.',
    proforma: 'Asks for payment before the goods are dispatched.',
    invoice: 'The GST bill. Locked once it is issued.',
    credit_note: 'Reduces or cancels a tax invoice that was already issued.',
  };
  const LANG_NAMES = {
    en: 'English', en_US: 'English (US)', en_GB: 'English (UK)', hi: 'Hindi', gu: 'Gujarati', mr: 'Marathi', ta: 'Tamil',
    te: 'Telugu', kn: 'Kannada', ml: 'Malayalam', bn: 'Bengali', pa: 'Punjabi', ur: 'Urdu', ar: 'Arabic',
  };
  const langName = (c) => LANG_NAMES[c] || LANG_NAMES[String(c || '').split('_')[0]] || c || 'English';
  const dd = { settings: {}, templates: [], loaded: false };

  // The template list of one document: its saved choice first, then every template with a document header.
  function waOptions(name, lang) {
    const docTpls = dd.templates.filter((t) => t.headerFormat === 'DOCUMENT');
    const key = name ? `${name}|${lang}` : '';
    const opt = (value, label) => `<option value="${esc(value)}"${value === key ? ' selected' : ''}>${esc(label)}</option>`;
    const status = (t) => (t.status === 'APPROVED' ? '' : ` (${String(t.status || 'not approved').toLowerCase()} at Meta)`);
    let html = opt('', 'None: send only inside an open chat');
    if (key && !docTpls.some((t) => `${t.name}|${t.language}` === key)) {
      const other = dd.templates.find((t) => t.name === name && String(t.language).toLowerCase() === String(lang).toLowerCase());
      html += opt(key, `${name} · ${langName(lang)} (${other ? 'no document header' : 'not found at Meta'})`);
    }
    html += docTpls.map((t) => opt(`${t.name}|${t.language}`, `${t.name} · ${langName(t.language)}${status(t)}`)).join('');
    return html;
  }

  function waStatus(sel) {
    const box = sel.closest('.dd-wa').querySelector('[data-el="waStatus"]');
    const [name, lang] = sel.value.split('|');
    const t = name ? dd.templates.find((x) => x.name === name && String(x.language).toLowerCase() === String(lang).toLowerCase()) : null;
    let cls = 'is-muted';
    let text = 'Sent only in a chat the visitor started in the last 24 hours.';
    if (name && !t) { cls = 'is-warn'; text = 'Not in the templates loaded from Meta. Refresh them, or choose another.'; }
    else if (t && t.headerFormat !== 'DOCUMENT') { cls = 'is-bad'; text = 'This template has no document header, so it cannot carry the PDF.'; }
    else if (t && t.status === 'APPROVED') { cls = 'is-ok'; text = 'Approved at Meta. Sends the PDF at any time.'; }
    else if (t && t.status === 'REJECTED') { cls = 'is-bad'; text = 'Rejected by Meta. Choose another template.'; }
    else if (t) { cls = 'is-warn'; text = 'Waiting for Meta to approve it. Until then it cannot be sent.'; }
    box.className = `dd-wa-status ${cls}`;
    box.textContent = text;
  }

  async function docDefaults() {
    const root = mount('doc-defaults');
    if (!root) return;
    const ic = (n) => (window.LeadProIcon ? window.LeadProIcon(n) : '');
    if (!root.dataset.built) {
      root.dataset.built = '1';
      const card = (type) => {
        const [Label, one] = DOC_WORDS[type];
        const d = DOC_DEFAULTS[type];
        const fid = (k) => `dd_${type}_${k}`;
        const body = d.days || d.terms || d.lut ? `
          <div class="dd-card-body">
            ${d.days ? `<div class="form-group dd-days-group"><label class="form-label" for="${fid('days')}">${d.days[1].replace(' (days)', '')}</label>
              <div class="dd-days"><input id="${fid('days')}" type="number" min="0" max="365" step="1" inputmode="numeric" class="form-control" data-k="${d.days[0]}"><span>days</span></div>
              <p class="field-hint">${d.days[2]}</p></div>` : ''}
            ${d.terms ? `<div class="form-group dd-terms-group"><label class="form-label" for="${fid('terms')}">Terms and conditions <span class="dd-label-hint">Printed at the bottom of the PDF. Can be changed on each ${one}.</span></label><textarea id="${fid('terms')}" class="form-control" rows="4" maxlength="4000" data-k="${d.terms}"></textarea></div>` : ''}
            ${d.lut ? `<div class="form-group dd-lut-group"><label class="form-label" for="${fid('lut')}">${d.lut[1]}</label>
              <input id="${fid('lut')}" class="form-control" maxlength="50" autocomplete="off" placeholder="e.g. AD240326012345A" data-k="${d.lut[0]}">
              <p class="field-hint">${esc(d.lut[2])}</p></div>` : ''}
          </div>` : '';
        return `<section class="card dd-card">
          <div class="dd-card-head">
            <span class="dd-icon">${ic(DOC_ICONS[type])}</span>
            <div class="dd-card-titles"><h3 class="card-title">${Label}</h3><p class="dd-card-sub">${DOC_INTRO[type]}</p></div>
            <div class="dd-wa">
              <label class="form-label" for="${fid('wa')}">WhatsApp template</label>
              <select id="${fid('wa')}" class="form-control" data-wa="${type}"></select>
              <p class="dd-wa-status is-muted" data-el="waStatus"></p>
            </div>
          </div>
          ${body}
        </section>`;
      };
      root.innerHTML = `
        <form data-el="form" class="dd-form" novalidate>
          <div class="dd-note" data-el="note">
            <span class="dd-note-icon">${ic('whatsapp')}</span>
            <p class="dd-note-text" data-el="noteText"></p>
            <button type="button" class="btn btn-secondary btn-sm" data-act="sync">${ic('refresh')}Refresh templates from Meta</button>
          </div>
          ${Object.keys(DOC_WORDS).map(card).join('')}
          <div class="dd-bar">
            <span class="dd-bar-status" data-save-status aria-live="polite"></span>
            <span class="form-error hidden" data-el="error" role="alert"></span>
            <button type="button" class="btn btn-secondary" data-act="discard" data-save-btn>Discard</button>
            <button type="submit" class="btn btn-primary" data-el="save">Save changes</button>
          </div>
        </form>`;
      const form = root.querySelector('[data-el="form"]');
      const showErr = (msg) => {
        const err = form.querySelector('[data-el="error"]');
        err.textContent = msg || '';
        err.classList.toggle('hidden', !msg);
      };
      form.addEventListener('change', (e) => { if (e.target.matches('[data-wa]')) waStatus(e.target); });
      form.querySelector('[data-act="discard"]').addEventListener('click', () => { showErr(''); fillDocDefaults(form); });
      form.querySelector('[data-act="sync"]').addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        try {
          const res = await api('/api/channels/whatsapp/templates/sync', { method: 'POST' });
          dd.templates = res.templates || [];
          window.LiscoInbox?.invalidateTemplates?.();
          form.querySelectorAll('[data-wa]').forEach((sel) => {
            const [name, lang] = sel.value.split('|');
            sel.innerHTML = waOptions(name || '', lang || '');
            waStatus(sel);
          });
          cfg.toast(`${res.count} template${res.count === 1 ? '' : 's'} loaded from Meta`);
        } catch (err) { cfg.toast(err.message, true); } finally { btn.disabled = false; }
      });
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const btn = form.querySelector('[data-el="save"]');
        showErr('');
        btn.disabled = true;
        try {
          const body = {};
          form.querySelectorAll('[data-k]').forEach((f) => { body[f.dataset.k] = f.value.trim(); });
          form.querySelectorAll('[data-wa]').forEach((sel) => {
            const [name, lang] = sel.value.split('|');
            body[`doc_${sel.dataset.wa}_template`] = name || '';
            body[`doc_${sel.dataset.wa}_template_language`] = name ? (lang || '') : '';
          });
          const res = await api('/api/documents/settings', { method: 'PUT', body });
          dd.settings = res.settings || { ...dd.settings, ...body };
          window.LiscoSaveState?.reset(form);
          window.LiscoUnsaved?.clear?.(form);
          cfg.toast('Document settings saved');
        } catch (ex) {
          showErr(ex.message);
        } finally { btn.disabled = false; }
      });
    }
    const form = root.querySelector('[data-el="form"]');
    // Typing still being edited stays when the page is drawn again. Typing the person chose to leave
    // is gone: the saved values come back at once, then the server's.
    const editing = () => Boolean(window.LiscoUnsaved?.isDirty?.(form));
    if (dd.loaded && !editing()) fillDocDefaults(form);
    try {
      const [st, tpl, ch] = await Promise.all([
        api('/api/documents/settings'),
        api('/api/inbox/templates?all=1').catch(() => ({ templates: [] })),
        api('/api/channels/status').catch(() => ({})),
      ]);
      dd.templates = tpl.templates || [];
      const noteText = root.querySelector('[data-el="noteText"]');
      root.querySelector('[data-el="note"]').classList.toggle('is-warn', !st.publicBaseUrl);
      noteText.innerHTML = st.publicBaseUrl
        ? '<b>How the PDF reaches WhatsApp.</b> In a chat the visitor started in the last 24 hours, it is sent directly. At other times it needs an approved Meta template with a document header, chosen below.'
        : '<b>PUBLIC_BASE_URL is not set</b>, so Meta templates cannot carry the PDF. Documents can still be downloaded, emailed, and sent in a chat the visitor started in the last 24 hours.';
      const sync = root.querySelector('[data-act="sync"]');
      const canSync = Boolean(ch.whatsapp && ch.whatsapp.templatesEnabled);
      sync.classList.toggle('hidden', !canSync);
      if (!editing()) {
        dd.settings = st.settings || {};
        dd.loaded = true;
        fillDocDefaults(form);
      }
    } catch (err) {
      const box = form.querySelector('[data-el="error"]');
      box.textContent = err.message;
      box.classList.remove('hidden');
    }
  }

  function fillDocDefaults(form) {
    const s = dd.settings;
    form.querySelectorAll('[data-k]').forEach((f) => { f.value = s[f.dataset.k] ?? ''; });
    form.querySelectorAll('[data-wa]').forEach((sel) => {
      const t = sel.dataset.wa;
      const name = s[`doc_${t}_template`] || '';
      sel.innerHTML = waOptions(name, s[`doc_${t}_template_language`] || s.doc_template_language || 'en');
      waStatus(sel);
    });
    window.LiscoSaveState?.reset(form);
  }

  let guideCache = null;
  // opts: { after } runs after a save. A new design (id null) needs { type, baseId, name }: it starts as a
  // copy of the base design and is only created when it is saved.
  async function templateEditor(id, opts = {}) {
    let t;
    try {
      if (id) {
        t = (await api(`/api/sales-setup/print-templates/${id}`)).template;
      } else {
        const base = opts.baseId ? (await api(`/api/sales-setup/print-templates/${opts.baseId}`)).template : null;
        t = { id: null, name: opts.name || 'New design', docType: opts.type, docTypeLabel: DOC_WORDS[opts.type][0], html: base ? base.html : '', css: base ? base.css : '', isDefault: false, isSystem: false };
      }
      if (!guideCache) guideCache = (await api('/api/sales-setup/print-templates/guide')).guide;
    } catch (err) { cfg.toast(err.message, true); return; }
    const subLabel = () => `${esc(t.docTypeLabel)}${t.isDefault ? ' &middot; default design' : ''}${t.id ? '' : ' &middot; new, not saved yet'}`;
    const ic = (n) => (window.LeadProIcon ? window.LeadProIcon(n) : '');
    const s = sheet(`
      <div class="docs-head sa-ed-head">
        <div class="sa-ed-id">
          <span class="sa-ed-icon">${ic(DOC_ICONS[t.docType] || 'file')}</span>
          <div class="sa-ed-title"><input data-el="name" maxlength="120" value="${esc(t.name)}" aria-label="Design name" title="Click to rename"><span class="docs-sub" data-el="sub">${subLabel()}</span></div>
        </div>
        <div class="sa-ed-actions">
          ${t.isSystem ? '<button type="button" class="docs-btn docs-btn-ghost docs-btn-sm" data-act="restore">Restore original</button>' : ''}
          <button type="button" class="docs-btn docs-btn-ghost docs-btn-sm" data-act="pdf">Preview PDF</button>
          <button type="button" class="docs-x" data-act="close" aria-label="Close">&times;</button>
        </div>
      </div>
      <div class="sa-ed">
        <div class="sa-ed-left">
          <div class="sa-ed-bar">
            <div class="sa-seg" role="tablist"><button type="button" class="active" data-etab="html">HTML</button><button type="button" data-etab="css">CSS</button><button type="button" data-etab="vars">Fields</button></div>
            <span class="sa-ed-tip">Tab adds spaces &middot; Ctrl/&#8984; + S saves</span>
          </div>
          <textarea class="sa-code" data-code="html" spellcheck="false" autocapitalize="off" autocomplete="off" autofocus aria-label="HTML">${esc(t.html)}</textarea>
          <textarea class="sa-code hidden" data-code="css" spellcheck="false" autocapitalize="off" autocomplete="off" aria-label="CSS">${esc(t.css)}</textarea>
          <div class="sa-vars hidden" data-el="vars">
            <p class="sa-vars-intro">Click a field to put it in the HTML where the cursor is. Text is made safe automatically. <code>{{#if x}}...{{/if}}</code> shows a part only when x is set; <code>{{#each items}}...{{/each}}</code> repeats for every line.</p>
            ${guideCache.map((g) => `<div class="sa-var-group"><h5>${esc(g.group)}</h5>${g.vars.map(([k, d]) => `<button type="button" class="sa-var" data-var="${esc(k)}"><code>${esc(k)}</code><span>${esc(d)}</span></button>`).join('')}</div>`).join('')}
          </div>
          <div class="sa-ed-warn hidden" data-el="warnings" role="status" aria-live="polite"></div>
        </div>
        <div class="sa-ed-right">
          <div class="sa-ed-bar">
            <span class="sa-ed-label">Live preview</span>
            <span class="sa-ed-note">Sample data &middot; A4</span>
            <span class="sa-ed-status" data-el="status"></span>
            <div class="sa-seg sa-zoom" role="group" aria-label="Preview size"><button type="button" data-zoom="width" data-save-ignore>Fit width</button><button type="button" data-zoom="page" data-save-ignore>Whole page</button></div>
          </div>
          <div class="docs-error hidden" data-el="error" role="alert"></div>
          <div class="sa-preview-wrap" data-el="frameWrap"><div class="sa-page" data-el="page"><iframe class="sa-preview" sandbox="allow-same-origin" scrolling="no" tabindex="-1" title="Preview" data-el="frame"></iframe></div></div>
        </div>
      </div>
      <div class="docs-foot sa-ed-foot">
        <span class="form-actions-status" data-save-status aria-live="polite"></span>
        <button type="button" class="docs-btn docs-btn-ghost" data-act="close">Cancel</button>
        <button type="button" class="docs-btn docs-btn-primary" data-act="save">Save design</button>
      </div>`, { size: 'editor' });
    const sheetEl = s.el.querySelector('.docs-sheet');
    sheetEl.setAttribute('data-guard', '');
    if (!t.id) sheetEl.setAttribute('data-save-ready', '');
    const codeOf = (k) => s.$(`[data-code="${k}"]`).value;
    // The page is laid out at A4 size (794 x 1123px) and shrunk to fit the pane's width. The frame is as tall as
    // its content, so the pane scrolls like a page in a PDF viewer and the frame never shows its own scrollbar.
    // 'Fit width' fills the pane's width; 'Whole page' shows the whole first A4 page at once.
    const PAGE_W = 794;
    const PAGE_H = 1123;
    let pageH = PAGE_H;
    let zoom = localStorage.getItem('lisco_tpl_zoom') === 'page' ? 'page' : 'width';
    const fitFrame = () => {
      const wrap = s.$('[data-el="frameWrap"]'); const page = s.$('[data-el="page"]'); const frame = s.$('[data-el="frame"]');
      if (!wrap || !page || !frame) return;
      const cs = getComputedStyle(wrap);
      const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
      const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
      const byWidth = (wrap.clientWidth - padX) / PAGE_W;
      const byHeight = (wrap.clientHeight - padY) / PAGE_H;
      const scale = Math.max(0.2, Math.min(1, zoom === 'page' ? Math.min(byWidth, byHeight) : byWidth)) || 1;
      frame.style.width = PAGE_W + 'px';
      frame.style.height = pageH + 'px';
      frame.style.transform = `scale(${scale})`;
      page.style.width = Math.floor(PAGE_W * scale) + 'px';
      page.style.height = Math.ceil(pageH * scale) + 'px';
    };
    s.$('[data-el="frame"]').addEventListener('load', () => {
      const frame = s.$('[data-el="frame"]');
      try {
        frame.style.height = PAGE_H + 'px';
        const doc = frame.contentDocument;
        pageH = Math.max(PAGE_H, doc ? doc.documentElement.scrollHeight : 0);
      } catch { pageH = PAGE_H; }
      fitFrame();
    });
    const setZoom = (z) => {
      zoom = z;
      localStorage.setItem('lisco_tpl_zoom', z);
      s.el.querySelectorAll('[data-zoom]').forEach((b) => { b.classList.toggle('active', b.dataset.zoom === z); b.setAttribute('aria-pressed', String(b.dataset.zoom === z)); });
      fitFrame();
    };
    setZoom(zoom);
    if (window.ResizeObserver) new ResizeObserver(fitFrame).observe(s.$('[data-el="frameWrap"]'));
    fitFrame();
    let timer = null;
    let seq = 0;
    // Fields the design uses that LISCO does not know print as blanks: said under the editor,
    // without stopping the save.
    const showWarnings = (list) => {
      const box = s.$('[data-el="warnings"]');
      const items = (Array.isArray(list) ? list : []).filter(Boolean);
      box.innerHTML = items.length ? `<b>Check ${items.length === 1 ? 'this' : 'these'}:</b><ul>${items.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : '';
      box.classList.toggle('hidden', !items.length);
    };
    const preview = async () => {
      const my = ++seq;
      s.$('[data-el="status"]').textContent = 'Updating\u2026';
      try {
        const { html, warnings } = await api('/api/sales-setup/print-templates/preview', { method: 'POST', body: { docType: t.docType, html: codeOf('html'), css: codeOf('css') } });
        if (my !== seq) return;
        formError(s, '');
        showWarnings(warnings);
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
      const z = e.target.closest('[data-zoom]');
      if (z) { setZoom(z.dataset.zoom); return; }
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
          window.LiscoSaveState?.reset(sheetEl);
          preview();
          cfg.toast('Original design restored');
        } catch (err) { formError(s, err.message); }
      }
      if (act === 'save') {
        saving(s, e.target.closest('[data-act]'), async () => {
          const body = { name: s.$('[data-el="name"]').value.trim(), html: codeOf('html'), css: codeOf('css') };
          let res;
          if (t.id) res = await api(`/api/sales-setup/print-templates/${t.id}`, { method: 'PUT', body });
          else {
            res = await api('/api/sales-setup/print-templates', { method: 'POST', body: { ...body, docType: t.docType } });
            t = { ...t, ...res.template };
            s.$('[data-el="sub"]').innerHTML = subLabel();
          }
          if (res && Array.isArray(res.warnings)) showWarnings(res.warnings);
          const btn = s.$('[data-act="save"]');
          btn.textContent = 'Save design';
          sheetEl.removeAttribute('data-save-ready');
          window.LiscoSaveState?.reset(sheetEl);
          window.LiscoUnsaved?.clear?.(sheetEl);
          cfg.toast('Design saved');
          if (opts.after) opts.after();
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
    docTemplates,
    docDefaults,
    importWizard,
  };
})();
