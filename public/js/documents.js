// Quotations, sales orders, proforma invoices, tax invoices and credit notes: the form (live GST totals, currency,
// GST rate per line, customer record), the document panel (status, next steps, payments, history)
// and the documents list for one visitor. Shared by the admin and the salesperson app.
// Call LiscoDocs.init({ token, toast, isAdmin, openSettings, openEnquiry, openCustomer, onSessionEnded }) first.
(() => {
  const cfg = { token: () => '', toast: () => {}, isAdmin: false, openSettings: null, openEnquiry: null, openCustomer: null, onSessionEnded: null };
  // "GST 18%" reads as "18%" in the narrow GST column; other names keep their text after the rate.
  const taxShort = (t) => (/^\s*(i?gst\s*)?[\d.]+\s*%?\s*$/i.test(t.name) ? `${t.rate}%` : `${t.rate}% · ${t.name}`);
  const TYPE_LABEL = { quotation: 'Quotation', sales_order: 'Sales order', proforma: 'Proforma invoice', invoice: 'Tax invoice', credit_note: 'Credit note' };
  const STATUS = {
    created: ['Not sent', 'docs-badge-gray'],
    sent: ['Sent', 'docs-badge-blue'],
    delivered: ['Delivered', 'docs-badge-green'],
    read: ['Read', 'docs-badge-green'],
    failed: ['Not delivered', 'docs-badge-red'],
  };
  const STAGE = {
    open: ['Open', 'docs-badge-blue'],
    accepted: ['Accepted', 'docs-badge-green'],
    rejected: ['Rejected', 'docs-badge-red'],
    expired: ['Expired', 'docs-badge-amber'],
    revised: ['Revised', 'docs-badge-gray'],
    invoiced: ['Invoiced', 'docs-badge-green'],
    issued: ['Issued', 'docs-badge-blue'],
    cancelled: ['Cancelled', 'docs-badge-gray'],
  };
  const PAYMENT = {
    unpaid: ['Unpaid', 'docs-badge-amber'], partial: ['Part paid', 'docs-badge-amber'], paid: ['Paid', 'docs-badge-green'],
    credited: ['Credited', 'docs-badge-gray'],
  };

  // Today in India (2026-12-26), whatever the device's clock zone.
  const today = () => (window.LiscoTime ? window.LiscoTime.today() : new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10));
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // Half a paisa rounds away from zero (₹4.225 -> ₹4.23, -₹4.225 -> -₹4.23), exactly as the server does.
  const round2 = (n) => Math.sign(Number(n)) * Math.round(Number((Math.abs(Number(n)) * 100).toPrecision(12))) / 100;
  // A negative amount reads "−₹0.49": the minus sign goes before the currency.
  const minus = (n) => (round2(n || 0) < 0 ? '\u2212' : '');
  const inr = (n) => `${minus(n)}\u20b9${Math.abs(Number(n || 0)).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const money = (n, code = 'INR', symbol) => {
    if (!code || code === 'INR') return inr(n);
    const v = Math.abs(Number(n || 0)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return `${minus(n)}${symbol ? symbol : `${code} `}${v}`;
  };
  // '05 Dec 2026'. A stored time (UTC) shows its India day; a plain day is never moved.
  const fmtDate = (s) => {
    if (!s) return '';
    const T = window.LiscoTime;
    if (T) {
      const day = T.isDay(String(s)) ? String(s) : T.dayOf(s);
      return day ? T.day(day, { day: '2-digit' }) : String(s);
    }
    const stamp = String(s).length > 10;
    const d = new Date(String(s).replace(' ', 'T') + (stamp ? 'Z' : 'T00:00:00'));
    return Number.isNaN(d.getTime()) ? String(s) : d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', ...(stamp ? { timeZone: 'Asia/Kolkata' } : {}) });
  };

  // A 401 means this sign-in has ended (account turned off, or signed out elsewhere): the page is
  // told once, with the server's words, so it can sign out and say why; not for a sign-in made
  // since the request was sent.
  let endedToken = '';
  function sessionEnded(sent, message) {
    if (!sent || sent !== cfg.token() || sent === endedToken) return;
    endedToken = sent;
    if (typeof cfg.onSessionEnded !== 'function') return;
    try { cfg.onSessionEnded(typeof message === 'string' ? message : ''); } catch { /* the page's own handler */ }
  }

  async function api(path, opts = {}) {
    const sent = cfg.token();
    const res = await fetch(path, {
      method: opts.method || 'GET',
      headers: { Authorization: `Bearer ${sent}`, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) sessionEnded(sent, data.error);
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
      const sent = cfg.token();
      const res = await fetch(`/api/documents/${id}/pdf${download ? '?download=1' : ''}`, { headers: { Authorization: `Bearer ${sent}` } });
      if (!res.ok) {
        const message = (await res.json().catch(() => ({}))).error || '';
        if (res.status === 401) sessionEnded(sent, message);
        throw new Error(message || 'Could not open the PDF');
      }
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

  // Delivery on WhatsApp / email.
  function statusBadge(doc) {
    const [label, cls] = STATUS[doc.status] || [doc.status, 'docs-badge-gray'];
    return `<span class="docs-badge ${cls}" ${doc.error ? `title="${esc(doc.error)}"` : ''}>${esc(label)}</span>`;
  }

  // Where the sale stands: Open / Accepted / Rejected ... and, for proforma and tax invoices, Paid / Part paid.
  function stageBadge(doc) {
    const [label, cls] = STAGE[doc.stage] || [doc.stageLabel || doc.stage, 'docs-badge-gray'];
    let out = `<span class="docs-badge ${cls}">${esc(label)}</span>`;
    const live = (doc.type === 'invoice' && doc.stage === 'issued') || (doc.type === 'proforma' && doc.stage === 'open');
    if (live && PAYMENT[doc.paymentStatus]) {
      const [pl, pc] = PAYMENT[doc.paymentStatus];
      out += ` <span class="docs-badge ${pc}">${pl}</span>`;
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Pop-up shell
  // ---------------------------------------------------------------------------

  // `panel` ({ key, id }) gives a details panel its own address and Back step in the admin.
  function overlay(html, { side = false, size = '', panel = null } = {}) {
    const opener = document.activeElement;
    const el = document.createElement('div');
    el.className = `docs-overlay${side ? ' docs-overlay-side' : ''}`;
    el.innerHTML = `<div class="docs-sheet ${size ? `docs-sheet-${size}` : ''}" role="dialog" aria-modal="true" tabindex="-1">${html}</div>`;
    document.body.appendChild(el);
    document.body.classList.add('docs-open');
    // Esc closes the top pop-up wherever the focus is (the unsaved-changes guard asks first when
    // something was typed in it, and stops the key itself).
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if ([...document.querySelectorAll('.docs-overlay')].pop() !== el) return;
      e.stopPropagation();
      close();
    };
    const detach = () => {
      document.removeEventListener('keydown', onKey);
      el.remove();
      if (!document.querySelector('.docs-overlay')) document.body.classList.remove('docs-open');
      if (opener && opener.isConnected && typeof opener.focus === 'function' && !document.querySelector('.docs-overlay')) opener.focus({ preventScroll: true });
    };
    const close = () => {
      detach();
      if (panel && window.LiscoPanels) window.LiscoPanels.closed(panel.key);
    };
    if (panel && window.LiscoPanels) window.LiscoPanels.opened(panel.key, panel.id, detach, el);
    document.addEventListener('keydown', onKey);
    // Keyboard and screen-reader users start inside the pop-up, unless the caller focused a field.
    setTimeout(() => { if (el.isConnected && !el.contains(document.activeElement)) el.querySelector('.docs-sheet').focus({ preventScroll: true }); }, 40);
    el.addEventListener('mousedown', (e) => { el.dataset.downOnBackdrop = e.target === el ? '1' : ''; });
    el.addEventListener('click', (e) => { if (e.target === el && el.dataset.downOnBackdrop) close(); });
    return { el, close };
  }

  // A small pop-up asking for a reason (reject, cancel). Resolves with the text, or null.
  function askReason(title, message, label, { required = true, danger = false, placeholder = '' } = {}) {
    return new Promise((resolve) => {
      const { el, close } = overlay(`
        <div class="docs-head"><div><div class="docs-title">${esc(title)}</div></div><button type="button" class="docs-x" data-act="close" aria-label="Close">&times;</button></div>
        <div class="docs-body"><p class="sa-confirm-text">${esc(message)}</p>
          <label class="docs-block">Reason${required ? '' : ' <span class="docs-hint">optional</span>'}<textarea data-el="reason" rows="3" maxlength="500" placeholder="${esc(placeholder)}"></textarea></label>
          <div class="docs-error hidden" data-el="error" role="alert"></div></div>
        <div class="docs-foot"><button type="button" class="docs-btn docs-btn-ghost" data-act="close">Back</button>
          <button type="button" class="docs-btn ${danger ? 'docs-btn-danger' : 'docs-btn-primary'}" data-act="ok">${esc(label)}</button></div>`, { size: 'sm' });
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } close(); };
      el.addEventListener('click', (e) => {
        const act = e.target.closest('[data-act]')?.dataset.act;
        if (act === 'close') finish(null);
        if (act === 'ok') {
          const v = el.querySelector('[data-el="reason"]').value.trim();
          if (required && !v) {
            const box = el.querySelector('[data-el="error"]');
            box.textContent = 'Please give a reason';
            box.classList.remove('hidden');
            return;
          }
          finish(v);
        }
      });
      new MutationObserver((_, obs) => { if (!el.isConnected) { obs.disconnect(); if (!done) { done = true; resolve(null); } } }).observe(document.body, { childList: true });
      setTimeout(() => el.querySelector('textarea').focus(), 30);
    });
  }

  // ---------------------------------------------------------------------------
  // The form
  // ---------------------------------------------------------------------------

  function supplyFor(state, draft) {
    const chosen = state.supplyType;
    if (chosen !== 'auto') return chosen;
    const country = String(draft.enquiry.country || '').trim().toLowerCase();
    if (country && !['india', 'in', 'bharat'].includes(country)) return 'export';
    // As the server decides: the GSTIN's state first, else the state typed (other spellings allowed).
    const gst = String(state.customer.gstin || '').trim().toUpperCase();
    const custState = (GSTIN_SHAPE.test(gst) && STATE_CODES[gst.slice(0, 2)]) || normState(state.customer.state);
    const branch = (draft.branches || []).find((b) => b.id === state.branchId);
    const sellerState = normState((branch && branch.state) || draft.sellerState);
    if (!sellerState || !custState) return 'intra';
    return sellerState.toLowerCase() === String(custState).toLowerCase() ? 'intra' : 'inter';
  }

  // The same sums as the server, to the paisa: per line, IGST is rate% of the taxable value; within
  // the state, CGST and SGST are each half the rate of it, rounded once, so CGST always equals SGST.
  function totals(state, supply) {
    let subtotal = 0; let taxable = 0; let igst = 0; let half = 0;
    for (const it of state.items) {
      const gross = round2(Number(it.quantity || 0) * Number(it.unit_price || 0));
      const t = round2(gross * (1 - Number(it.discount_pct || 0) / 100));
      const rate = supply === 'export' ? 0 : Number(it.gst_rate || 0);
      let lineTax = 0;
      if (supply === 'intra') {
        const h = round2(t * rate / 200);
        half += h;
        lineTax = round2(2 * h);
      } else if (supply === 'inter') {
        lineTax = round2(t * rate / 100);
        igst += lineTax;
      }
      subtotal += gross; taxable += t;
      it._amount = round2(t + lineTax);
    }
    subtotal = round2(subtotal); taxable = round2(taxable); half = round2(half); igst = round2(igst);
    const cgst = supply === 'intra' ? half : 0;
    const exact = round2(taxable + cgst + cgst + igst);
    // Rupee totals are rounded to the rupee; other currencies keep their cents.
    const grand = state.currency === 'INR' ? Math.round(exact) : exact;
    return {
      subtotal, discount: round2(subtotal - taxable), taxable,
      cgst, sgst: cgst, igst: supply === 'inter' ? igst : 0,
      roundOff: round2(grand - exact), grand,
    };
  }

  const DOC_HELP = {
    quotation: 'A price offer. Mark it accepted or rejected later, or revise it.',
    sales_order: 'The customer\'s confirmed order: items, prices and delivery date. It is not a tax document and charges no GST; make the proforma or tax invoice from it.',
    proforma: 'A request for payment before dispatch. Payments recorded against it carry over to the tax invoice.',
    invoice: 'A GST tax invoice. Once issued it cannot be changed: mistakes are fixed with a credit note, or by cancelling it.',
    credit_note: 'Reduces what the customer owes on a tax invoice, for returns, discounts after billing or mistakes.',
  };

  async function openComposer({ type, enquiryId, fromId, mode, onDone }) {
    let draft;
    try {
      const q = new URLSearchParams({ type });
      if (fromId) q.set('fromId', fromId); else q.set('enquiryId', enquiryId);
      if (mode === 'revise') q.set('mode', 'revise');
      draft = (await api(`/api/documents/draft?${q}`)).data;
    } catch (err) {
      cfg.toast(err.message, true);
      return;
    }
    const isRevise = draft.mode === 'revise';
    const isCredit = type === 'credit_note';
    const taxes = draft.taxes || [];
    const defaultTax = taxes.find((t) => t.id === draft.defaultTaxId) || taxes.find((t) => t.isDefault) || null;
    const currencies = draft.currencies && draft.currencies.length ? draft.currencies : [{ code: 'INR', name: 'Indian rupee', symbol: '\u20b9', rate: 1 }];
    const curOf = (code) => currencies.find((c) => c.code === code) || currencies[0];
    const rateOf = (code) => Number(curOf(code).rate) || 1;
    // Each line keeps its price in rupees (_inr), so switching the currency away and back gives
    // the same prices again instead of drifting through the rounded foreign amounts.
    const blankLine = () => ({ product_id: null, name: '', hsn_code: '', quantity: 1, unit_label: 'Unit', unit_price: 0, discount_pct: 0, gst_rate: defaultTax ? defaultTax.rate : 18, tax_template_id: defaultTax ? defaultTax.id : null, _inr: 0 });
    const state = {
      customer: { shippingAddress: '', shippingState: '', ...draft.customer },
      items: draft.items.map((i) => ({ ...i })),
      supplyType: draft.supplyType || 'auto',
      currency: draft.currency || 'INR',
      templateId: draft.templateId || null,
      validUntil: draft.validUntil || '',
      notes: draft.notes || '',
      terms: draft.terms || '',
      reason: '',
      revisionNote: '',
      poNumber: draft.poNumber || '',
      poDate: draft.poDate || '',
      saveCustomer: true,
      branchId: draft.branchId || null,
      bankAccountId: draft.bankAccountId || null,
      shipDifferent: Boolean(draft.customer.shippingAddress),
    };
    for (const it of state.items) {
      it._inr = Number(it.unit_price || 0) * rateOf(state.currency);
      // A credit note keeps each line's GST from its invoice, whatever the rate is called now.
      if (isCredit) continue;
      if (!it.tax_template_id) {
        // Lines that came without a tax rate get the matching rate.
        const match = taxes.find((t) => t.rate === Number(it.gst_rate));
        it.tax_template_id = match ? match.id : null;
      } else {
        // A rate changed in Settings since: the document is saved with the rate as it is now.
        const t = taxes.find((x) => x.id === Number(it.tax_template_id));
        if (t) it.gst_rate = t.rate;
      }
    }
    // The invoice's own lines, which a credit note can add back after removing one.
    const invoiceLines = isCredit ? state.items.map((i) => ({ ...i })) : [];
    // On an invoice with one GST rate, a credit note can also have a line of its own (a rate
    // difference, a discount after billing), at that rate.
    const invoiceRates = [...new Set(invoiceLines.map((l) => Number(l.gst_rate)))];
    const creditCustom = isCredit && invoiceRates.length === 1;
    const customLine = () => (creditCustom
      ? { ...blankLine(), gst_rate: invoiceRates[0], tax_template_id: invoiceLines[0].tax_template_id || null }
      : blankLine());
    if (!state.items.length) state.items.push(blankLine());

    const title = isRevise ? `Revise ${draft.source.number}` : `New ${TYPE_LABEL[type].toLowerCase()}`;
    const sub = [
      esc(draft.enquiry.code),
      draft.source && !isRevise ? `from ${esc(draft.source.typeLabel.toLowerCase())} ${esc(draft.source.number)}` : '',
      draft.customerId ? 'customer record linked' : '',
    ].filter(Boolean).join(' &middot; ');
    const taxOptions = (it) => {
      if (isCredit) return `<option value="${esc(it.tax_template_id || '')}" data-rate="${Number(it.gst_rate)}" selected>${Number(it.gst_rate)}%</option>`;
      const list = taxes.slice();
      if (it.tax_template_id && !list.some((t) => t.id === it.tax_template_id)) list.push({ id: it.tax_template_id, name: `GST ${it.gst_rate}%`, rate: Number(it.gst_rate) });
      if (!list.length || (!it.tax_template_id && !list.some((t) => t.rate === Number(it.gst_rate)))) list.push({ id: '', name: `${it.gst_rate}%`, rate: Number(it.gst_rate) });
      return list.sort((a, b) => a.rate - b.rate).map((t) => `<option value="${t.id}" data-rate="${t.rate}" title="${esc(t.name)}" ${String(it.tax_template_id || '') === String(t.id) ? 'selected' : ''}>${esc(taxShort(t))}</option>`).join('');
    };
    const lockedTitle = `title="A credit note keeps the tax of ${esc(draft.source ? draft.source.number : 'its invoice')}"`;
    // Missing company details: an admin can fill them in. A salesperson can't, so only a tax
    // invoice that can't be issued without them is worth a word.
    const missing = draft.settingsMissing || [];
    const gstinMissing = type === 'invoice' && missing.includes('company GSTIN');
    let missingWarn = '';
    if (missing.length && cfg.isAdmin) {
      missingWarn = `<div class="docs-warn">Company details missing: ${esc(missing.join(', '))}.${gstinMissing ? ' A tax invoice needs your GSTIN.' : ' The PDF will show blanks there.'}
          ${cfg.openSettings ? '<button type="button" class="docs-link" data-act="settings">Open company settings</button>' : 'Fill them in under Settings.'}</div>`;
    } else if (gstinMissing) {
      missingWarn = '<div class="docs-warn">A tax invoice needs the company GSTIN. Ask an admin to add it in Settings.</div>';
    }

    const { el, close } = overlay(`
      <div class="docs-head">
        <div>
          <div class="docs-title">${esc(title)}</div>
          <div class="docs-sub">${sub}</div>
        </div>
        <button type="button" class="docs-x" data-act="close" aria-label="Close">&times;</button>
      </div>
      <div class="docs-body">
        <p class="docs-help">${esc(DOC_HELP[type])}</p>
        ${missingWarn}
        <div class="docs-error hidden" data-el="error" role="alert"></div>

        ${isCredit ? `<section class="docs-section">
          <h4>Why is this credit note issued?</h4>
          <textarea data-f="reason" rows="2" maxlength="500" placeholder="e.g. 2 pumps returned, damaged in transit"></textarea>
          <div class="docs-supply-note">Up to ${money(draft.creditable, draft.currency)} can still be credited on ${esc(draft.source.number)}. Change the lines below to what is being credited.
            The branch, customer state, tax and GST rates stay as on the invoice.</div>
        </section>` : ''}
        ${isRevise ? `<section class="docs-section"><h4>What changed? <span class="docs-hint">optional, kept in the history</span></h4>
          <input data-f="revisionNote" maxlength="500" placeholder="e.g. 5% extra discount on pumps"></section>` : ''}

        ${(draft.branches || []).length > 1 || ((draft.banks || []).length > 1 && (type === 'proforma' || type === 'invoice')) ? `<section class="docs-section">
          <div class="docs-grid">
            ${(draft.branches || []).length > 1 ? `<label>From branch<select data-el="branch" ${isCredit ? `disabled ${lockedTitle}` : ''}>${draft.branches.map((b) => `<option value="${b.id}" ${b.id === state.branchId ? 'selected' : ''}>${esc(b.name)}${b.gstin ? ` &middot; ${esc(b.gstin)}` : ''}</option>`).join('')}</select></label>` : ''}
            ${(draft.banks || []).length > 1 && (type === 'proforma' || type === 'invoice') ? `<label>Bank account on the PDF<select data-el="bank">${draft.banks.map((k) => `<option value="${k.id}" ${k.id === state.bankAccountId ? 'selected' : ''}>${esc(k.label)} &middot; &bull;&bull;${esc(k.last4)}</option>`).join('')}</select></label>` : ''}
          </div>
        </section>` : ''}

        <section class="docs-section">
          <div class="docs-row-between"><h4>Customer</h4>
            ${draft.customerId ? `<label class="docs-check"><input type="checkbox" data-el="saveCustomer" checked> Update the customer record with these details</label>` : '<span class="docs-hint">A customer record is made when you save</span>'}</div>
          <div class="docs-grid">
            <label>Company<input data-c="company" maxlength="200" value="${esc(state.customer.company)}" ${isCredit ? 'readonly' : ''}></label>
            <label>Contact name<input data-c="name" maxlength="160" value="${esc(state.customer.name)}"></label>
            <label><span class="docs-lbl">GSTIN <span class="docs-hint">optional</span></span><input data-c="gstin" maxlength="15" placeholder="e.g. ${GSTIN_EXAMPLE}" value="${esc(state.customer.gstin)}" class="upper" autocomplete="off" ${isCredit ? 'readonly' : ''}>
              <small class="docs-field-note hidden" data-el="gstinNote" aria-live="polite"></small></label>
            <label><span class="docs-lbl">State${isCredit ? ' <span class="docs-hint">place of supply, as on the invoice</span>' : ''}</span>
              <input data-c="state" list="docsStates" maxlength="60" value="${esc(state.customer.state)}" ${isCredit ? `readonly ${lockedTitle}` : ''}>
              <datalist id="docsStates">${draft.states.map((s) => `<option value="${esc(s)}">`).join('')}</datalist>
            </label>
            <label class="docs-span2">Billing address<textarea data-c="address" rows="2" maxlength="400">${esc(state.customer.address)}</textarea></label>
            <label>Phone<input data-c="phone" maxlength="40" value="${esc(state.customer.phone)}"></label>
            <label>Email<input data-c="email" type="email" maxlength="160" value="${esc(state.customer.email)}"></label>
            <label class="docs-check docs-span2"><input type="checkbox" data-el="shipDifferent" ${state.shipDifferent ? 'checked' : ''}> Deliver to a different address</label>
            <div class="docs-span2 docs-grid ${state.shipDifferent ? '' : 'hidden'}" data-el="shipBox">
              <label class="docs-span2">Delivery address<textarea data-c="shippingAddress" rows="2" maxlength="400">${esc(state.customer.shippingAddress)}</textarea></label>
              <label>Delivery state<input data-c="shippingState" list="docsStates" maxlength="60" value="${esc(state.customer.shippingState)}" ${isCredit ? `readonly ${lockedTitle}` : ''}></label>
            </div>
          </div>
        </section>

        <section class="docs-section">
          <div class="docs-row-between">
            <h4>Items</h4>
            <div class="docs-inline-group">
              <label class="docs-inline">Currency
                <select data-el="currency" ${isCredit ? `disabled ${lockedTitle}` : ''}>${currencies.map((c) => `<option value="${c.code}">${esc(c.code)}</option>`).join('')}</select>
              </label>
              <label class="docs-inline">Tax
                <select data-el="supply" ${isCredit ? `disabled ${lockedTitle}` : ''}>
                  <option value="auto">Automatic</option>
                  <option value="intra">Within state (CGST + SGST)</option>
                  <option value="inter">Other state (IGST)</option>
                  <option value="export">Export (no GST)</option>
                </select>
              </label>
            </div>
          </div>
          <div class="docs-supply-note" data-el="supplyNote"></div>
          <div class="docs-supply-note hidden" data-el="currencyNote"></div>
          <div data-el="items"></div>
          <div class="docs-add">
            ${isCredit
    ? `<select data-el="addLine"><option value="">+ Add a line from ${esc(draft.source.number)}&hellip;</option>${invoiceLines.map((l, i) => `<option value="${i}">${esc(l.name)} (${esc(l.quantity)} &times; ${money(l.unit_price, state.currency)})</option>`).join('')}</select>
            ${creditCustom ? `<button type="button" class="docs-btn docs-btn-ghost" data-act="addCustom" title="At ${invoiceRates[0]}% GST, as on ${esc(draft.source.number)}">+ Custom line</button>` : ''}`
    : `<select data-el="addProduct"><option value="">+ Add a product&hellip;</option>${draft.products.map((p) => `<option value="${p.id}">${esc(p.name)} (${inr(p.unit_price)})</option>`).join('')}</select>
            <button type="button" class="docs-btn docs-btn-ghost" data-act="addCustom">+ Custom line</button>`}
          </div>
        </section>

        <section class="docs-section docs-totals" data-el="totals"></section>

        <section class="docs-section">
          <div class="docs-grid">
            ${isCredit ? '' : `<label>${esc(draft.dueLabel || 'Valid until')}<input type="date" data-f="validUntil" value="${esc(state.validUntil)}"></label>`}
            ${draft.hasPo ? `<label><span class="docs-lbl">Customer PO number <span class="docs-hint">optional</span></span><input data-f="poNumber" maxlength="60" autocomplete="off" placeholder="e.g. PO/2026/0457" value="${esc(state.poNumber)}"></label>
            <label><span class="docs-lbl">PO date <span class="docs-hint">optional</span></span><input type="date" data-f="poDate" max="${esc(today())}" value="${esc(state.poDate)}"></label>` : ''}
            ${draft.templates && draft.templates.length > 1 ? `<label>Print design<select data-el="template">${draft.templates.map((t) => `<option value="${t.id}" ${t.id === state.templateId ? 'selected' : ''}>${esc(t.name)}${t.isDefault ? ' (default)' : ''}</option>`).join('')}</select></label>` : ''}
            <label class="docs-span2"><span class="docs-lbl">Notes <span class="docs-hint">shown on the PDF</span></span><textarea data-f="notes" rows="2" maxlength="4000">${esc(state.notes)}</textarea></label>
          </div>
          ${isCredit ? '' : `<details class="docs-terms"><summary>Terms and conditions</summary><textarea data-f="terms" rows="5" maxlength="4000">${esc(state.terms)}</textarea></details>`}
        </section>
        ${type === 'invoice' ? '<div class="docs-warn docs-warn-soft">Check everything before saving: a tax invoice cannot be edited once issued.</div>' : ''}
      </div>
      <div class="docs-foot docs-foot-save">
        <button type="button" class="docs-btn docs-btn-ghost" data-act="save" data-save-free><span class="docs-long">Save &amp; download PDF</span><span class="docs-short">Save PDF</span></button>
        <button type="button" class="docs-btn docs-btn-ghost" data-act="sendEmail" ${draft.canSendEmail || state.customer.email ? '' : 'disabled title="Add the customer\'s email address to send it by email"'}><span class="docs-long">Save &amp; email</span><span class="docs-short">Email</span></button>
        <button type="button" class="docs-btn docs-btn-primary" data-act="send" ${draft.canSendWhatsApp ? '' : 'disabled title="This visitor has no WhatsApp number or did not agree to WhatsApp messages"'}><span class="docs-long">Save &amp; send on WhatsApp</span><span class="docs-short">WhatsApp</span></button>
      </div>
    `, { size: 'xl' });

    const $ = (sel) => el.querySelector(sel);
    $('[data-el="supply"]').value = state.supplyType;
    $('[data-el="currency"]').value = state.currency;
    const cur = () => curOf(state.currency);

    const renderItems = () => {
      const sym = cur().code === 'INR' ? '\u20b9' : cur().code;
      $('[data-el="items"]').innerHTML = state.items.map((it, i) => `
        <div class="docs-item" data-i="${i}">
          <label class="docs-item-name">Item<input data-k="name" maxlength="200" value="${esc(it.name)}"></label>
          <label>HSN<input data-k="hsn_code" maxlength="20" inputmode="numeric" value="${esc(it.hsn_code)}"></label>
          <label>Qty<input data-k="quantity" type="number" min="0.01" step="any" inputmode="decimal" value="${esc(it.quantity)}"></label>
          <label>Unit<input data-k="unit_label" maxlength="40" value="${esc(it.unit_label)}"></label>
          <label>Rate (${esc(sym)})<input data-k="unit_price" type="number" min="0" step="any" inputmode="decimal" value="${esc(it.unit_price)}"></label>
          <label>Disc %<input data-k="discount_pct" type="number" min="0" max="100" step="any" inputmode="decimal" value="${esc(it.discount_pct)}"></label>
          <label>GST<select data-k="tax" ${isCredit ? `disabled ${lockedTitle}` : ''}>${taxOptions(it)}</select><span class="docs-tax-export" title="No GST is charged on an export">0% export</span></label>
          <div class="docs-item-amount"><span>Amount</span><b data-el="amt${i}"></b></div>
          <button type="button" class="docs-item-remove" data-remove="${i}" aria-label="Remove item" ${state.items.length === 1 ? 'disabled' : ''}>&times;</button>
        </div>`).join('');
      renderTotals();
    };

    const renderTotals = () => {
      const supply = supplyFor(state, draft);
      const t = totals(state, supply);
      const m = (n) => money(n, cur().code, cur().code === 'INR' ? null : cur().symbol);
      // An export has no GST: each line says so instead of showing its usual rate.
      $('[data-el="items"]').classList.toggle('docs-items-export', supply === 'export');
      state.items.forEach((it, i) => { const b = $(`[data-el="amt${i}"]`); if (b) b.textContent = m(it._amount); });
      const note = {
        intra: 'CGST + SGST: the customer is in your state',
        inter: 'IGST: the customer is in another state',
        export: 'No GST: export outside India',
      }[supply];
      const unknownState = supply === 'intra' && !String(state.customer.state || '').trim() && !String(state.customer.gstin || '').trim();
      $('[data-el="supplyNote"]').textContent = state.supplyType !== 'auto'
        ? note
        : (unknownState ? 'Automatic: the customer\'s state is not filled in, so CGST + SGST is assumed. Enter the state or GSTIN to be sure.' : `Automatic: ${note}`);
      const cn = $('[data-el="currencyNote"]');
      cn.classList.toggle('hidden', cur().code === 'INR');
      // A credit note uses its invoice's rate; other documents today's rate from Settings.
      const rateFrom = isCredit ? `the rate on ${draft.source.number}` : 'Settings \u203a Currencies';
      if (cur().code !== 'INR') cn.textContent = `1 ${cur().code} = \u20b9${cur().rate} (${rateFrom}). The total is about ${inr(t.grand * cur().rate)}.`;
      const row = (k, v, cls = '') => `<div class="docs-total-row ${cls}"><span>${k}</span><b>${v}</b></div>`;
      $('[data-el="totals"]').innerHTML = [
        row('Subtotal', m(t.subtotal)),
        t.discount ? row('Discount', `- ${m(t.discount)}`) : '',
        row('Taxable value', m(t.taxable)),
        supply === 'intra' ? row('CGST', m(t.cgst)) + row('SGST', m(t.sgst)) : '',
        supply === 'inter' ? row('IGST', m(t.igst)) : '',
        t.roundOff ? row('Round off', m(t.roundOff)) : '',
        row('Total', m(t.grand), 'docs-total-grand'),
      ].join('');
    };

    // A typed GSTIN fills in an empty State (or the one it filled in before), and the note under it
    // says when the GSTIN looks mistyped or is registered in another state than the one typed (the
    // tax follows the GSTIN). `fill`: the GSTIN itself changed.
    let filledState = '';
    const checkGstinField = (done, fill) => {
      if (isCredit) return;
      if (fill) {
        const typed = String(state.customer.state || '').trim();
        const { state: fromGstin } = gstinNote(state.customer.gstin, '', { done });
        if (fromGstin && (!typed || typed === filledState)) {
          filledState = fromGstin;
          state.customer.state = fromGstin;
          $('[data-c="state"]').value = fromGstin;
        }
      }
      const g = gstinNote(state.customer.gstin, state.customer.state, { done });
      showFieldNote($('[data-el="gstinNote"]'), g.mismatch ? `${g.note} The tax follows the GSTIN.` : g.note);
    };

    el.addEventListener('input', (e) => {
      const t = e.target;
      if (t.dataset.c) state.customer[t.dataset.c] = t.value;
      else if (t.dataset.f) state[t.dataset.f] = t.value;
      else if (t.dataset.k && t.dataset.k !== 'tax') {
        const it = state.items[Number(t.closest('.docs-item').dataset.i)];
        it[t.dataset.k] = t.value;
        if (t.dataset.k === 'unit_price') it._inr = Number(t.value || 0) * rateOf(state.currency);
      } else return;
      if (t.dataset.c === 'email' && t.value.trim()) $('[data-act="sendEmail"]').disabled = false;
      if (t.dataset.c === 'gstin' || t.dataset.c === 'state') checkGstinField(false, t.dataset.c === 'gstin');
      renderTotals();
    });
    el.addEventListener('change', (e) => {
      const t = e.target;
      if (t.dataset.c === 'gstin') { checkGstinField(true, true); renderTotals(); }
      if (t.dataset.el === 'supply') { state.supplyType = t.value; renderTotals(); }
      if (t.dataset.el === 'template') state.templateId = Number(t.value) || null;
      if (t.dataset.el === 'bank') state.bankAccountId = Number(t.value) || null;
      if (t.dataset.el === 'branch') {
        state.branchId = Number(t.value) || null;
        // A bank account kept for that branch is picked with it.
        const own = (draft.banks || []).find((k) => k.branchId === state.branchId);
        if (own && $('[data-el="bank"]')) { state.bankAccountId = own.id; $('[data-el="bank"]').value = String(own.id); }
        renderTotals();
      }
      if (t.dataset.el === 'saveCustomer') state.saveCustomer = t.checked;
      if (t.dataset.el === 'shipDifferent') {
        state.shipDifferent = t.checked;
        $('[data-el="shipBox"]').classList.toggle('hidden', !t.checked);
        if (!t.checked) { state.customer.shippingAddress = ''; state.customer.shippingState = ''; }
      }
      if (t.dataset.el === 'currency') {
        // Prices follow the currency at today's rate, always worked out from the rupee price.
        state.currency = t.value;
        for (const it of state.items) it.unit_price = round2(Number(it._inr || 0) / rateOf(state.currency));
        renderItems();
      }
      if (t.dataset.k === 'tax' && !isCredit) {
        const it = state.items[Number(t.closest('.docs-item').dataset.i)];
        const opt = t.selectedOptions[0];
        it.tax_template_id = t.value ? Number(t.value) : null;
        it.gst_rate = Number(opt.dataset.rate);
        renderTotals();
      }
      const blank = state.items.length === 1 && !state.items[0].name;
      if (t.dataset.el === 'addProduct' && t.value) {
        const p = draft.products.find((x) => String(x.id) === t.value);
        if (p) {
          const line = {
            product_id: p.id, name: p.name, hsn_code: p.hsn_code || '', quantity: 1, unit_label: p.unit_label || 'Unit',
            unit_price: round2(Number(p.unit_price) / rateOf(state.currency)), discount_pct: 0, gst_rate: Number(p.gst_rate),
            tax_template_id: p.tax_template_id || (taxes.find((x) => x.rate === Number(p.gst_rate)) || {}).id || null,
            _inr: Number(p.unit_price),
          };
          if (blank) state.items[0] = line; else state.items.push(line);
          renderItems();
        }
        t.value = '';
      }
      if (t.dataset.el === 'addLine' && t.value) {
        const l = invoiceLines[Number(t.value)];
        if (l) {
          if (blank) state.items[0] = { ...l }; else state.items.push({ ...l });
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
      if (isCredit && !String(state.reason).trim()) { showError('Write why the credit note is issued'); return; }
      const buttons = el.querySelectorAll('.docs-foot button');
      buttons.forEach((b) => { b.disabled = true; });
      const clicked = $(`[data-act="${send ? (channel === 'email' ? 'sendEmail' : 'send') : 'save'}"]`);
      const label = clicked.innerHTML; // the long and the short label
      clicked.textContent = send ? 'Sending\u2026' : 'Saving\u2026';
      try {
        const customer = { ...state.customer };
        if (!state.shipDifferent) { customer.shippingAddress = ''; customer.shippingState = ''; }
        const body = {
          type,
          ...(fromId ? { fromId } : { enquiryId }),
          ...(isRevise ? { mode: 'revise' } : {}),
          customerId: draft.customerId || null,
          saveCustomer: state.saveCustomer,
          customer,
          items: state.items.map(({ _amount, _inr, ...rest }) => rest),
          supplyType: state.supplyType,
          currency: state.currency,
          templateId: state.templateId,
          branchId: state.branchId,
          bankAccountId: (type === 'proforma' || type === 'invoice') ? state.bankAccountId : null,
          validUntil: state.validUntil,
          ...(draft.hasPo ? { poNumber: String(state.poNumber || '').trim(), poDate: state.poDate } : {}),
          notes: state.notes,
          terms: state.terms,
          // The reason prints on a credit note; a revision's note is only for the history.
          reason: isCredit ? state.reason : '',
          ...(isRevise ? { revisionNote: String(state.revisionNote || '').trim() } : {}),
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
        clicked.innerHTML = label;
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
        state.items.push(customLine());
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

    renderItems();
    if (state.customer.gstin) checkGstinField(true, false);
    // The pop-up itself takes the focus (overlay()), so a phone's keyboard doesn't open over it. On a
    // computer a credit note starts at its reason, the one thing always typed.
    if (isCredit && !window.matchMedia('(pointer: coarse)').matches) $('[data-f="reason"]').focus();
  }

  // ---------------------------------------------------------------------------
  // The document panel: where it stands, what to do next, linked documents, payments, history
  // ---------------------------------------------------------------------------

  const ACTION_LABEL = {
    makeOrder: 'Make sales order',
    makeProforma: 'Make proforma invoice',
    makeInvoice: 'Make tax invoice',
    recordPayment: 'Record payment',
    accept: 'Mark accepted',
    reject: 'Mark rejected',
    reopen: 'Reopen',
    revise: 'Revise',
    creditNote: 'Issue credit note',
    cancel: 'Cancel document',
  };
  // The usual next step comes first: a quotation becomes a proforma invoice before a tax invoice.
  const PRIMARY_ORDER = ['recordPayment', 'makeProforma', 'makeInvoice', 'accept'];
  const DUE_LABEL = { quotation: 'Valid until', sales_order: 'Delivery by', proforma: 'Pay by', invoice: 'Due date' };
  const HISTORY_LABEL = {
    document_created: 'Made', document_sent: 'Sent', document_send_failed: 'Sending failed', document_accepted: 'Marked accepted',
    document_rejected: 'Marked rejected', document_reopened: 'Reopened', document_cancelled: 'Cancelled', document_expired: 'Expired',
    payment_recorded: 'Payment recorded', payment_deleted: 'Payment deleted', document_revised: 'Revised', document_invoiced: 'Invoiced',
  };

  function historyDetail(h) {
    const x = h.details || {};
    const bits = [x.reason, x.revisionNote || x.note, x.channel ? `by ${x.channel === 'email' ? 'email' : 'WhatsApp'}` : '', x.receipt, x.error].filter(Boolean);
    return bits.length ? ` &middot; ${esc(bits.join(', '))}` : '';
  }

  // "a", "a and b", "a, b and c"
  const andList = (parts) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`);

  // The box beside the total on a proforma or tax invoice: what is still due, or why nothing is.
  function balanceBox(d, bal, derived, m) {
    const box = (label, value, small, cls = '') => `<div class="${cls}"><span>${label}</span><b>${value}</b><small>${small}</small></div>`;
    const paidLine = `Paid ${m(bal.paid)}${bal.credited ? `, credited ${m(bal.credited)}` : ''}`;
    if (d.stage === 'cancelled' || d.stage === 'revised') {
      const word = d.stage === 'cancelled' ? 'Cancelled' : 'Revised';
      return box('Balance', `${word}, nothing due`, bal.paid || bal.credited ? paidLine : '', 'docs-summary-none');
    }
    if (d.type === 'proforma' && d.stage === 'invoiced') {
      const inv = derived.find((x) => x.type === 'invoice');
      const on = inv ? `<span class="docs-nowrap">${esc(inv.number)}</span>` : 'the tax invoice';
      if (!(Number(bal.paid) > 0)) return box('Balance', 'Nothing paid on this proforma', `The amount is due on ${on}`, 'docs-summary-none');
      if (Number(bal.paid) >= Number(bal.total)) return box('Paid', m(bal.paid), `Paid in full, counted on ${on}`);
      return box('Paid', m(bal.paid), `The rest is due on ${on}`);
    }
    // Money received plus credit notes beyond the total is owed back to the customer.
    const refund = Number(bal.refundDue ?? Math.max(round2(Number(bal.paid || 0) + Number(bal.credited || 0) - Number(bal.total || 0)), 0)) || 0;
    if (refund > 0) return box('Refund due', m(refund), `Total ${m(bal.total)}: paid ${m(bal.paid)}, credited ${m(bal.credited)}`, 'docs-summary-refund');
    if (bal.balance > 0) return box('Due', m(bal.balance), paidLine, 'docs-summary-due');
    const credited = bal.status === 'credited' || (!bal.paid && bal.credited > 0 && bal.credited >= bal.total);
    if (credited) return box('Credited', m(bal.credited), 'Nothing paid, nothing due');
    return box('Paid', m(bal.paid), paidLine);
  }

  // The document open in the panel: a newer openDocument() call, or Back/Forward to another
  // address while this one was loading, means this one gives up.
  let openSeq = 0;

  async function openDocument(id, { onChange } = {}) {
    const my = ++openSeq;
    if (window.LiscoPanels) window.LiscoPanels.opening('doc', id);
    let data;
    try {
      data = (await api(`/api/documents/${id}`)).data;
    } catch (err) {
      if (my !== openSeq) return;
      if (window.LiscoPanels) window.LiscoPanels.closed('doc');
      cfg.toast(err.message, true);
      return;
    }
    if (my !== openSeq) return;
    // In the admin, the address names the open document (?doc=12); after Back it no longer does.
    if (window.LiscoPanels && new URLSearchParams(location.search).get('doc') !== String(id)) return;
    const d = data.document;
    const actions = data.actions || [];
    const m = (n) => money(n, d.currency);
    const changed = () => { if (onChange) onChange(); };
    const reopen = () => { close(); openDocument(id, { onChange }); };
    const primary = PRIMARY_ORDER.find((a) => actions.includes(a));
    const secondary = ['makeOrder', 'makeProforma', 'makeInvoice', 'accept', 'reject', 'reopen', 'revise', 'creditNote', 'recordPayment'].filter((a) => actions.includes(a) && a !== primary);
    const link = (doc) => `<button type="button" class="docs-chip" data-open-doc="${doc.id}"><b>${esc(doc.number)}</b> ${esc(doc.typeLabel || TYPE_LABEL[doc.type] || '')}${doc.stage ? ` &middot; ${esc((STAGE[doc.stage] || [doc.stage])[0])}` : ''}</button>`;
    const bal = data.balance;
    const derived = data.derived || [];
    const revisions = data.revisions || [];
    // A quotation, sales order or proforma that already has a document made from it says so, with a
    // link, since it cannot be made again (the server leaves those actions out).
    const liveDerived = derived.filter((x) => !['cancelled', 'revised'].includes(x.stage) && ['sales_order', 'proforma', 'invoice'].includes(x.type));
    // A quotation or sales order can't be revised once something stands on it, so on a version
    // replaced by a revision, that document was made from a later one.
    const own = (TYPE_LABEL[d.type] || '').toLowerCase();
    const madeFrom = d.type === 'proforma' ? 'this proforma invoice'
      : (d.stage === 'revised' ? `a later revision of this ${own}` : `this ${own}`);
    const madeNote = ['quotation', 'sales_order', 'proforma'].includes(d.type) && liveDerived.length
      ? `<div class="docs-made-note" data-el="madeFrom">${andList(liveDerived.map((x) => `<button type="button" class="docs-link" data-open-doc="${x.id}">${esc(x.number)}</button>`))}
          ${liveDerived.length > 1 ? 'were' : 'was'} made from ${madeFrom}.</div>`
      : '';
    const exportDoc = d.supplyType === 'export';

    const { el, close } = overlay(`
      <div class="docs-head">
        <div>
          <div class="docs-title">${esc(d.number)} ${stageBadge(d)}</div>
          <div class="docs-sub">${esc(d.typeLabel)} &middot; ${esc(fmtDate(d.createdAt))}${d.createdByName ? ` by ${esc(d.createdByName)}` : ''}</div>
        </div>
        <button type="button" class="docs-x" data-act="close" aria-label="Close">&times;</button>
      </div>
      <div class="docs-body">
        ${d.stageReason ? `<div class="docs-warn docs-warn-soft"><b>${esc((STAGE[d.stage] || [d.stage])[0])}:</b> ${esc(d.stageReason)}</div>` : ''}
        ${d.reason && d.type === 'credit_note' ? `<div class="docs-supply-note"><b>Reason:</b> ${esc(d.reason)}</div>` : ''}
        <div class="docs-summary">
          <div><span>Customer</span><b>${esc(d.customer.company || d.customer.name)}</b><small>${esc(d.customer.company ? d.customer.name : '')}${d.customer.gstin ? ` &middot; ${esc(d.customer.gstin)}` : ''}</small>
            ${d.customerId && cfg.openCustomer ? `<button type="button" class="docs-link" data-act="customer">Open customer</button>` : ''}</div>
          <div><span>Total</span><b>${m(d.totals.grand)}</b><small>${d.currency !== 'INR' ? `${inr(d.totals.grandInr)} at ${d.exchangeRate}` : `Taxable ${inr(d.totals.taxable)}`}</small></div>
          ${bal ? balanceBox(d, bal, derived, m) : ''}
          ${d.validUntil && d.type !== 'credit_note' ? `<div><span>${DUE_LABEL[d.type] || 'Due date'}</span><b>${esc(fmtDate(d.validUntil))}</b><small>${d.type === 'quotation' && d.stage === 'expired' ? 'Past this date' : ''}</small></div>` : ''}
          ${d.poNumber ? `<div><span>Customer PO</span><b>${esc(d.poNumber)}</b><small>${d.poDate ? esc(fmtDate(d.poDate)) : ''}</small></div>` : ''}
        </div>
        <div class="docs-meta-line">
          ${d.enquiryCode ? `<button type="button" class="docs-link" data-act="enquiry">${esc(d.enquiryCode)}</button>` : ''}
          ${d.exhibitionName ? `<span>${esc(d.exhibitionName)}</span>` : ''}${d.salespersonName ? `<span>${esc(d.salespersonName)}</span>` : ''}
          <span>Delivery: ${statusBadge(d)}${d.sentAt ? ` ${esc(fmtDate(d.sentAt))}` : ''}</span>
        </div>
        ${d.error ? `<div class="docs-card-error">${esc(d.error)}</div>` : ''}
        ${madeNote}

        <div class="docs-actions">
          ${primary ? `<button type="button" class="docs-btn docs-btn-primary" data-do="${primary}">${ACTION_LABEL[primary]}</button>` : ''}
          <button type="button" class="docs-btn docs-btn-ghost" data-do="pdf">PDF</button>
          ${actions.includes('send') ? `<button type="button" class="docs-btn docs-btn-ghost" data-do="whatsapp">${d.status === 'created' ? 'Send on WhatsApp' : 'WhatsApp again'}</button>
            ${d.customer.email ? '<button type="button" class="docs-btn docs-btn-ghost" data-do="email">Email</button>' : ''}` : ''}
          ${secondary.map((a) => `<button type="button" class="docs-btn docs-btn-ghost" data-do="${a}">${ACTION_LABEL[a]}</button>`).join('')}
          ${actions.includes('cancel') ? '<button type="button" class="docs-btn docs-btn-ghost docs-btn-danger-text" data-do="cancel">Cancel document</button>' : ''}
        </div>

        <section class="docs-section">
          <h4>Items</h4>
          <div class="docs-lines">${data.items.map((it) => `
            <div class="docs-line"><span><b>${esc(it.name)}</b><small>${it.quantity} ${esc(it.unit_label || '')} &times; ${m(it.unit_price)}${it.discount_pct ? ` &minus;${it.discount_pct}%` : ''} &middot; ${exportDoc ? 'No GST (export)' : `GST ${it.gst_rate}%`}${it.hsn_code ? ` &middot; HSN ${esc(it.hsn_code)}` : ''}</small></span><b>${m(it.line_total)}</b></div>`).join('')}</div>
        </section>

        ${data.source || revisions.length || derived.length ? `<section class="docs-section"><h4>Linked documents</h4><div class="docs-chips">
          ${data.source ? `<span class="docs-chip-label">Made from</span>${link(data.source)}` : ''}
          ${revisions.length ? `<span class="docs-chip-label">Revisions</span>${revisions.filter((r) => r.id !== d.id).map(link).join('')}` : ''}
          ${derived.length ? `<span class="docs-chip-label">Made from this</span>${derived.map(link).join('')}` : ''}
        </div></section>` : ''}

        ${bal ? `<section class="docs-section"><h4>Payments</h4>${data.payments.length ? `<div class="docs-lines">${data.payments.map((p) => `
          <div class="docs-line"><span><b>${esc(p.receiptNumber)}</b><small>${esc(p.modeLabel)}${p.reference ? ` &middot; ${esc(p.reference)}` : ''} &middot; ${esc(fmtDate(p.paidOn))}${p.againstNumber !== d.number ? ` &middot; against ${esc(p.againstNumber)}` : ''}</small></span><b>${money(p.amount, p.currency)}</b></div>`).join('')}</div>`
          : `<div class="docs-empty">No payments yet.${cfg.isAdmin ? '' : ' An admin records payments when money arrives.'}</div>`}</section>` : ''}

        ${data.history.length ? `<section class="docs-section"><h4>History</h4><ol class="docs-history">${data.history.map((h) => `
          <li><b>${esc(h.label || HISTORY_LABEL[h.action] || h.action.replace(/_/g, ' '))}</b>${historyDetail(h)}<small>${esc(fmtDate(h.at))}${h.by ? ` &middot; ${esc(h.by)}` : ''}</small></li>`).join('')}</ol></section>` : ''}
      </div>`, { side: true, panel: { key: 'doc', id: Number(d.id) } });

    el.addEventListener('click', async (e) => {
      const openDoc = e.target.closest('[data-open-doc]');
      if (openDoc) { close(); openDocument(Number(openDoc.dataset.openDoc), { onChange }); return; }
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'close') { close(); return; }
      if (act === 'enquiry' && cfg.openEnquiry) { close(); cfg.openEnquiry(d.enquiryId); return; }
      if (act === 'customer' && cfg.openCustomer) { close(); cfg.openCustomer(d.customerId); return; }
      const btn = e.target.closest('[data-do]');
      if (!btn) return;
      const what = btn.dataset.do;
      const after = () => { changed(); reopen(); };
      try {
        if (what === 'pdf') openPdf(d.id, false);
        if (what === 'whatsapp' || what === 'email') {
          btn.disabled = true;
          btn.textContent = 'Sending\u2026';
          await send(d, after, what);
        }
        if (what === 'makeOrder') { close(); openComposer({ type: 'sales_order', fromId: d.id, onDone: (doc) => { changed(); openDocument(doc.id, { onChange }); } }); }
        if (what === 'makeProforma') { close(); openComposer({ type: 'proforma', fromId: d.id, onDone: (doc) => { changed(); openDocument(doc.id, { onChange }); } }); }
        if (what === 'makeInvoice') { close(); openComposer({ type: 'invoice', fromId: d.id, onDone: (doc) => { changed(); openDocument(doc.id, { onChange }); } }); }
        if (what === 'creditNote') { close(); openComposer({ type: 'credit_note', fromId: d.id, onDone: (doc) => { changed(); openDocument(doc.id, { onChange }); } }); }
        if (what === 'revise') { close(); openComposer({ type: d.type, fromId: d.id, mode: 'revise', onDone: (doc) => { changed(); openDocument(doc.id, { onChange }); } }); }
        if (what === 'recordPayment' && window.LiscoSalesAdmin) window.LiscoSalesAdmin.recordPayment(d.id, after);
        if (what === 'accept' || what === 'reopen') {
          await api(`/api/documents/${d.id}/stage`, { method: 'POST', body: { action: what } });
          cfg.toast(what === 'accept' ? `${d.number} marked accepted` : `${d.number} reopened`);
          after();
        }
        if (what === 'reject') {
          const reason = await askReason(`Mark ${d.number} rejected?`, 'Why did the customer say no? The reasons are counted in Reports.', 'Mark rejected', { placeholder: 'e.g. Price too high, bought elsewhere' });
          if (reason === null) return;
          await api(`/api/documents/${d.id}/stage`, { method: 'POST', body: { action: 'reject', reason } });
          cfg.toast(`${d.number} marked rejected`);
          after();
        }
        if (what === 'cancel') {
          const msg = d.type === 'invoice' ? 'A cancelled tax invoice stays in the list with its number, marked cancelled. This cannot be undone.' : 'The document stays in the list, marked cancelled.';
          const reason = await askReason(`Cancel ${d.number}?`, msg, 'Cancel document', { danger: true });
          if (reason === null) return;
          await api(`/api/documents/${d.id}/stage`, { method: 'POST', body: { action: 'cancel', reason } });
          cfg.toast(`${d.number} cancelled`);
          after();
        }
      } catch (err) {
        cfg.toast(err.message, true);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Actions shared by every list
  // ---------------------------------------------------------------------------

  async function send(doc, after, channel = 'whatsapp') {
    try {
      const { data } = await api(`/api/documents/${doc.id}/send`, { method: 'POST', body: { channel }, allowError: true });
      if (data.send && data.send.sent) cfg.toast(`${doc.number} sent ${channel === 'email' ? 'by email' : 'on WhatsApp'}`);
      else cfg.toast(data.error || (data.send && data.send.error) || 'Could not send', true);
    } catch (err) {
      cfg.toast(err.message, true);
    }
    if (after) after();
  }

  function rowActions(doc) {
    return `
      <button type="button" class="docs-btn docs-btn-ghost docs-btn-sm" data-doc-act="open" data-id="${doc.id}">Open</button>
      <button type="button" class="docs-btn docs-btn-ghost docs-btn-sm" data-doc-act="pdf" data-id="${doc.id}">PDF</button>`;
  }

  function bindActions(container, docsById, refresh) {
    // A list too wide for the screen scrolls sideways under its pinned columns (Date, Open / PDF):
    // the wrapper is marked then, so those columns show a shadow where the rest slides under them.
    const wrap = container.closest && container.closest('.table-wrap');
    if (wrap && window.ResizeObserver) {
      const check = () => wrap.classList.toggle('is-overflowing', wrap.scrollWidth > wrap.clientWidth + 1);
      const ro = new ResizeObserver(check);
      ro.observe(wrap);
      if (wrap.firstElementChild) ro.observe(wrap.firstElementChild);
    }
    container.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-doc-act]');
      if (btn) {
        const doc = docsById.get(Number(btn.dataset.id));
        if (!doc) return;
        if (btn.dataset.docAct === 'pdf') openPdf(doc.id, false);
        if (btn.dataset.docAct === 'open') openDocument(doc.id, { onChange: refresh });
        return;
      }
      const row = e.target.closest('[data-doc-row]');
      if (row && !e.target.closest('button, a, input, select')) openDocument(Number(row.dataset.docRow), { onChange: refresh });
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
            <button type="button" class="docs-btn docs-btn-ghost docs-btn-sm" data-new="sales_order">+ Sales order</button>
            <button type="button" class="docs-btn docs-btn-ghost docs-btn-sm" data-new="proforma">+ Proforma invoice</button>
            <button type="button" class="docs-btn docs-btn-ghost docs-btn-sm" data-new="invoice">+ Tax invoice</button>
          </div>
          ${list.length ? list.map((d) => `
            <div class="docs-card" data-doc-row="${d.id}" tabindex="0" role="button" aria-label="Open ${esc(d.number)}">
              <div class="docs-card-top">
                <div><b>${esc(d.number)}</b><span class="docs-muted"> &middot; ${esc(d.typeLabel)}</span></div>
                <div class="docs-badges">${stageBadge(d)}</div>
              </div>
              <div class="docs-card-meta"><b>${money(d.totals.grand, d.currency)}</b><span class="docs-muted">${esc(fmtDate(d.createdAt))} &middot; ${statusBadge(d)}</span></div>
              ${d.error ? `<div class="docs-card-error">${esc(d.error)}</div>` : ''}
            </div>`).join('') : '<div class="docs-empty">No quotations or invoices yet.</div>'}
        </div>`;
      container.querySelectorAll('[data-new]').forEach((b) => b.addEventListener('click', () => openComposer({ type: b.dataset.new, enquiryId, onDone: draw })));
    };
    bindActions(container, docsById, draw);
    container.addEventListener('keydown', (e) => {
      const row = e.target.closest('[data-doc-row]');
      if (row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openDocument(Number(row.dataset.docRow), { onChange: draw }); }
    });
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
  // Other spellings of a state, as the server reads them (server/utils/documents.js).
  const STATE_ALIASES = {
    'new delhi': 'Delhi', 'nct of delhi': 'Delhi', orissa: 'Odisha', pondicherry: 'Puducherry',
    'j&k': 'Jammu and Kashmir', 'jammu & kashmir': 'Jammu and Kashmir', uttaranchal: 'Uttarakhand',
    'daman and diu': 'Dadra and Nagar Haveli and Daman and Diu', 'dadra and nagar haveli': 'Dadra and Nagar Haveli and Daman and Diu',
    'andaman & nicobar islands': 'Andaman and Nicobar Islands', tn: 'Tamil Nadu', up: 'Uttar Pradesh', mp: 'Madhya Pradesh',
  };
  function normState(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    if (/^\d{2}$/.test(raw) && STATE_CODES[raw]) return STATE_CODES[raw];
    const lower = raw.toLowerCase();
    if (STATE_ALIASES[lower]) return STATE_ALIASES[lower];
    return Object.values(STATE_CODES).find((s) => s.toLowerCase() === lower) || raw;
  }

  const GSTIN_SHAPE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
  // Example GSTINs shown in placeholders and notes. Their check digits are right, so typing one in
  // gives no warning.
  const GSTIN_EXAMPLE = '27ABCDE1234F1Z0'; // Maharashtra
  const GSTIN_EXAMPLE_GJ = '24ABCDE1234F1Z6'; // Gujarat
  // The 15th character of a GSTIN is a check digit worked out from the first 14 (mod 36).
  function gstinCheckChar(g) {
    const CH = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    let sum = 0;
    for (let i = 0; i < 14; i += 1) {
      const p = CH.indexOf(g[i]) * (i % 2 ? 2 : 1);
      sum += Math.floor(p / 36) + (p % 36);
    }
    return CH[(36 - (sum % 36)) % 36];
  }

  // What to say under a GSTIN field. `state` is the state the GSTIN is registered in ('' when it
  // cannot tell). The server refuses a wrong shape, an unknown state code and a state that does not
  // match; a check digit that does not match is only a warning (older GSTINs were typed without one).
  // `done`: the person has left the field, so a short GSTIN is worth a word too.
  function gstinNote(gstin, typedState, { done = true } = {}) {
    const g = String(gstin || '').trim().toUpperCase();
    if (!g) return { state: '', note: '', mismatch: false };
    if (!GSTIN_SHAPE.test(g)) {
      if (g.length !== 15) return { state: '', note: done || g.length > 15 ? `A GSTIN has 15 characters, e.g. ${GSTIN_EXAMPLE}.` : '', mismatch: false };
      return { state: '', note: `This doesn't look like a GSTIN. A GSTIN is 2 digits, the 10-character PAN, then 3 more characters, e.g. ${GSTIN_EXAMPLE}.`, mismatch: false };
    }
    const state = STATE_CODES[g.slice(0, 2)] || '';
    if (!state) return { state: '', note: `This GSTIN starts with ${g.slice(0, 2)}, which is not a GST state code (e.g. 27 for Maharashtra).`, mismatch: false };
    const typed = normState(typedState);
    if (typed && typed !== state) return { state, note: `This GSTIN is registered in ${state}, not ${typed}.`, mismatch: true };
    if (gstinCheckChar(g) !== g[14]) return { state, note: 'Check this GSTIN for a typo: its last character does not match the rest.', mismatch: false };
    return { state, note: '', mismatch: false };
  }

  // Shows (or hides) a short note under a field.
  function showFieldNote(el, text) {
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('hidden', !text);
  }

  window.LiscoDocs = {
    init(options) { Object.assign(cfg, options || {}); },
    openComposer,
    openDocument,
    renderEnquiryPanel,
    openPdf,
    send,
    statusBadge,
    stageBadge,
    rowActions,
    bindActions,
    inr,
    money,
    round2,
    fmtDate,
    esc,
    gstinNote,
    showFieldNote,
    normState,
    TYPE_LABEL,
    GSTIN_EXAMPLE,
    GSTIN_EXAMPLE_GJ,
  };
})();
