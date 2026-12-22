(() => {
  const TOKEN_KEY = 'leadpro_admin_token';

  const state = {
    token: localStorage.getItem(TOKEN_KEY) || '',
    user: null,
    currentView: 'dashboard',
    exhibitions: [],
    salespeople: [],
    categories: [],
    products: [],
    enquiries: [],
    enqPage: 1,
    enqLimit: 15,
    enqTotalPages: 1,
    enqSortBy: 'created_at',
    enqSortDir: 'DESC',
    enqQuickChip: 'all',
    cw: null,
    cwInboxes: [],
    cwFrameReady: false,
    cwPendingUrl: '',
    liveSync: true,
    liveTimer: null,
    lastFocusedEl: null,
  };

  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // A table cell can hold a long list (100 products, 12 exhibitions). Show a couple and count
  // the rest so the row keeps a stable height; the full list lives in the drawer.
  function cellListHtml(items, renderItem, max) {
    const list = items || [];
    if (!list.length) return '';
    const limit = max || 2;
    const shown = list.slice(0, limit).map(renderItem).join('');
    const rest = list.length - limit;
    return `<div class="cell-list">${shown}${rest > 0 ? `<span class="cell-more">+${rest} more</span>` : ''}</div>`;
  }

  // ---- Sortable columns ----
  // Every table header gets a sort control. Sorting reorders the rendered rows, so it works the
  // same for tables built from API data and from cached state, and it survives a re-render
  // because a mutation observer re-applies the stored choice.
  const tableSortState = new Map();
  let sortKeyCounter = 0;

  function tableKey(table) {
    if (!table.dataset.sortKey) {
      sortKeyCounter += 1;
      table.dataset.sortKey = `sortable-${sortKeyCounter}`;
    }
    return table.dataset.sortKey;
  }

  function cellSortValue(td) {
    if (!td) return { kind: 'empty', value: '' };
    const raw = String(td.dataset.sortValue !== undefined ? td.dataset.sortValue : td.textContent).trim();
    if (!raw) return { kind: 'empty', value: '' };
    const dateMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
    if (dateMatch) {
      const t = Date.parse(`${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}T${dateMatch[4] || '00'}:${dateMatch[5] || '00'}:00`);
      if (!Number.isNaN(t)) return { kind: 'date', value: t };
    }
    const numeric = raw.replace(/[^0-9.\-]/g, '');
    if (numeric && !/[a-z]/i.test(raw.replace(/[\u20B9$%\s]/g, ''))) {
      const n = Number(numeric);
      if (Number.isFinite(n)) return { kind: 'number', value: n };
    }
    return { kind: 'text', value: raw.toLowerCase() };
  }

  function compareSortValues(a, b, dir) {
    if (a.kind === 'empty' && b.kind === 'empty') return 0;
    if (a.kind === 'empty') return 1;
    if (b.kind === 'empty') return -1;
    let res;
    if (a.kind === b.kind) {
      if (a.value < b.value) res = -1;
      else if (a.value > b.value) res = 1;
      else res = 0;
    } else {
      res = String(a.value).localeCompare(String(b.value), undefined, { numeric: true, sensitivity: 'base' });
    }
    return dir === 'desc' ? -res : res;
  }

  function applyTableSort(table) {
    const stateForTable = tableSortState.get(tableKey(table));
    const tbody = table.tBodies && table.tBodies[0];
    if (!stateForTable || !tbody) return;
    const rows = Array.from(tbody.rows).filter((r) => !r.querySelector('.empty-state') && r.dataset.sortIgnore === undefined);
    if (rows.length < 2) return;
    const sorted = rows.slice().sort((ra, rb) => compareSortValues(
      cellSortValue(ra.cells[stateForTable.index]),
      cellSortValue(rb.cells[stateForTable.index]),
      stateForTable.dir
    ));
    const current = Array.from(tbody.rows);
    const already = current.length === sorted.length && current.every((r, i) => r === sorted[i]);
    if (!already) sorted.forEach((r) => tbody.appendChild(r));
    const headCells = Array.from((table.tHead && table.tHead.rows[0] ? table.tHead.rows[0].cells : []));
    headCells.forEach((th, i) => {
      if (i === stateForTable.index) th.setAttribute('aria-sort', stateForTable.dir === 'asc' ? 'ascending' : 'descending');
      else th.setAttribute('aria-sort', 'none');
    });
  }

  function decorateTableHead(table) {
    const headRow = table.tHead && table.tHead.rows[0];
    if (!headRow) return;
    Array.from(headRow.cells).forEach((th, i) => {
      if (th.dataset.nosort !== undefined) return;
      if (th.querySelector('.sort-btn')) return;
      const label = th.textContent.trim();
      if (!label || /^(actions?|operations?)$/i.test(label)) return;
      th.innerHTML = `<button type="button" class="sort-btn" data-col="${i}" title="Sort by ${escapeHtml(label)}">${escapeHtml(label)}<span class="sort-arrow" aria-hidden="true"></span></button>`;
      th.querySelector('.sort-btn').addEventListener('click', () => {
        const key = tableKey(table);
        const prev = tableSortState.get(key);
        const dir = prev && prev.index === i && prev.dir === 'asc' ? 'desc' : 'asc';
        tableSortState.set(key, { index: i, dir });
        applyTableSort(table);
      });
    });
  }

  function refreshSortableTables() {
    document.querySelectorAll('table.table').forEach((table) => {
      decorateTableHead(table);
      applyTableSort(table);
    });
  }

  function initSortableTables() {
    refreshSortableTables();
    const observer = new MutationObserver(() => refreshSortableTables());
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // Whole-row click: the row opens the record, inner controls keep their own behaviour.
  function wireRowClicks(tbody, open) {
    tbody.querySelectorAll('tr[data-row-id]').forEach((tr) => {
      const id = Number(tr.dataset.rowId);
      tr.addEventListener('click', (ev) => {
        if (ev.target.closest('button, a, input, select, textarea, label')) return;
        open(id);
      });
      tr.addEventListener('keydown', (ev) => {
        if (ev.target !== tr) return;
        if (ev.key === 'Enter' || ev.key === ' ' || ev.key === 'Spacebar') {
          ev.preventDefault();
          open(id);
        }
      });
    });
  }

  // A product picture that fails to load shows the app icon instead of a broken-image box.
  document.addEventListener('error', (ev) => {
    const img = ev.target;
    if (!(img instanceof HTMLImageElement) || img.dataset.fallback || !img.getAttribute('src')) return;
    img.dataset.fallback = '1';
    img.classList.add('img-fallback');
    img.src = '/assets/icon-192.svg';
  }, true);

  function safeImgUrl(url) {
    const s = String(url || '').trim();
    if (s.startsWith('/') || /^https?:\/\//i.test(s)) return escapeHtml(s);
    return '/assets/icon-192.svg';
  }

  function showToast(msg, isError = false) {
    const box = $('toastContainer');
    box.querySelectorAll('.toast').forEach((t) => t.remove());
    const el = document.createElement('div');
    el.setAttribute('role', isError ? 'alert' : 'status');
    el.className = `toast ${isError ? 'error' : ''}`;
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => el.remove(), 3500);
  }

  // A from-date after the to-date silently returned empty data; stop and say why.
  function rangeIsInverted(fromId, toId) {
    const from = $(fromId).value;
    const to = $(toId).value;
    const bad = Boolean(from && to && from > to);
    $(fromId).setAttribute('aria-invalid', bad ? 'true' : 'false');
    $(toId).setAttribute('aria-invalid', bad ? 'true' : 'false');
    if (bad) showToast('The "from" date is after the "to" date. Please fix the date range.', true);
    return bad;
  }

  function injectSidebarIcons() {
    if (typeof window.LeadProIcon !== 'function') return;
    document.querySelectorAll('[data-kpi-icon]').forEach((el) => {
      el.innerHTML = window.LeadProIcon(el.dataset.kpiIcon, 'icon');
    });
    document.querySelectorAll('.side-link-left[data-icon]').forEach((el) => {
      const iconName = el.dataset.icon;
      const label = el.textContent.trim();
      el.innerHTML = `${window.LeadProIcon(iconName, 'icon')}<span>${escapeHtml(label)}</span>`;
    });
  }

  async function api(path, options = {}) {
    const headers = options.headers ? { ...options.headers } : {};
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    if (!(options.body instanceof FormData) && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const resp = await fetch(path, { ...options, headers });
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 401 && state.token && !path.includes('/api/auth/login')) {
      state.token = '';
      localStorage.removeItem(TOKEN_KEY);
      stopLiveSync();
      showLogin();
      throw new Error(data.error || 'Session expired. Please sign in again.');
    }
    if (!resp.ok) throw new Error(data.error || `Error ${resp.status}`);
    return data;
  }

  async function downloadFile(url, filename) {
    try {
      const resp = await fetch(url, {
        headers: { Authorization: `Bearer ${state.token}` },
      });
      if (!resp.ok) throw new Error('Export failed');
      const blob = await resp.blob();
      const objUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(objUrl);
      showToast(`${filename} downloaded`);
    } catch (err) {
      showToast(err.message, true);
    }
  }

  // Accessible Modal & Slide-over Drawer
  function openModal(title, htmlContent) {
    state.lastFocusedEl = document.activeElement;
    $('modalTitle').textContent = title;
    $('modalBody').innerHTML = htmlContent;
    $('modalBackdrop').classList.add('open');
    $('modalCloseBtn').focus();
  }

  function closeModal() {
    $('modalBackdrop').classList.remove('open');
    $('modalBody').innerHTML = '';
    if (state.lastFocusedEl && typeof state.lastFocusedEl.focus === 'function') {
      state.lastFocusedEl.focus();
    }
  }

  function openDrawer(title, subtitle, htmlContent) {
    state.lastFocusedEl = document.activeElement;
    $('drawerTitle').textContent = title;
    $('drawerSubtitle').textContent = subtitle || '';
    $('drawerBody').innerHTML = htmlContent;
    $('drawerBackdrop').classList.add('open');
    $('drawerCloseBtn').focus();
  }

  function closeDrawer() {
    $('drawerBackdrop').classList.remove('open');
    $('drawerBody').innerHTML = '';
    if (state.lastFocusedEl && typeof state.lastFocusedEl.focus === 'function') {
      state.lastFocusedEl.focus();
    }
  }

  function confirmAction(title, message, confirmLabel, onConfirm) {
    openModal(title, `
      <p style="margin:0 0 18px; color:var(--text-secondary); font-size:14px;">${escapeHtml(message)}</p>
      <div style="display:flex; justify-content:flex-end; gap:8px;">
        <button type="button" class="btn btn-secondary" id="confirmCancelBtn">Cancel</button>
        <button type="button" class="btn btn-primary" id="confirmProceedBtn">${escapeHtml(confirmLabel)}</button>
      </div>
    `);
    $('confirmCancelBtn').addEventListener('click', closeModal);
    $('confirmProceedBtn').addEventListener('click', async () => {
      const btn = $('confirmProceedBtn');
      btn.disabled = true;
      try {
        await onConfirm();
        closeModal();
      } catch (err) {
        showToast(err.message, true);
        btn.disabled = false;
      }
    });
  }

  $('modalCloseBtn').addEventListener('click', closeModal);
  $('modalBackdrop').addEventListener('click', (e) => {
    if (e.target === $('modalBackdrop')) closeModal();
  });
  $('drawerCloseBtn').addEventListener('click', closeDrawer);
  $('drawerBackdrop').addEventListener('click', (e) => {
    if (e.target === $('drawerBackdrop')) closeDrawer();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if ($('modalBackdrop').classList.contains('open')) closeModal();
      else if ($('drawerBackdrop').classList.contains('open')) closeDrawer();
    }
  });

  // Live Sync
  function startLiveSync() {
    stopLiveSync();
    if (!state.liveSync) return;
    state.liveTimer = setInterval(() => {
      if (
        state.token &&
        state.currentView === 'dashboard' &&
        !$('modalBackdrop').classList.contains('open') &&
        !$('drawerBackdrop').classList.contains('open')
      ) {
        loadDashboard().catch(() => {});
      }
    }, 15000);
  }

  function stopLiveSync() {
    if (state.liveTimer) {
      clearInterval(state.liveTimer);
      state.liveTimer = null;
    }
  }

  $('autoSyncToggleBtn').addEventListener('click', () => {
    state.liveSync = !state.liveSync;
    $('autoSyncToggleBtn').textContent = state.liveSync ? 'Live Sync: ON' : 'Live Sync: OFF';
    if (state.liveSync) {
      startLiveSync();
      showToast('Live dashboard sync enabled (15s)');
    } else {
      stopLiveSync();
      showToast('Live sync paused');
    }
  });

  // Auth Bootstrap
  async function bootstrap() {
    injectSidebarIcons();
    if (!state.token) {
      showLogin();
      return;
    }
    try {
      const data = await api('/api/auth/me');
      if (data.user.role !== 'admin') throw new Error('Admin role required');
      onAuthenticated(data);
    } catch {
      state.token = '';
      localStorage.removeItem(TOKEN_KEY);
      showLogin();
    }
  }

  function showLogin() {
    stopLiveSync();
    $('adminLoginView').classList.remove('hidden');
    $('adminWorkspace').classList.add('hidden');
  }


  function showForcePasswordChange(onDone) {
    const overlay = $('forcePasswordOverlay');
    overlay.classList.add('open');
    $('forcePwError').classList.add('hidden');
    $('forcePwForm').reset();
    $('forcePwCurrent').focus();
    $('forcePwForm').onsubmit = async (ev) => {
      ev.preventDefault();
      const errBox = $('forcePwError');
      errBox.classList.add('hidden');
      const current = $('forcePwCurrent').value;
      const next = $('forcePwNew').value;
      const confirm = $('forcePwConfirm').value;
      const fail = (msg) => {
        errBox.textContent = msg;
        errBox.classList.remove('hidden');
      };
      if (!current) return fail('Enter your current password.');
      if (next.length < 10) return fail('The new password needs at least 10 characters.');
      if (next !== confirm) return fail('The two new passwords do not match.');
      const btn = $('forcePwSubmit');
      btn.disabled = true;
      btn.textContent = 'Saving...';
      try {
        await api('/api/auth/change-password', {
          method: 'POST',
          body: JSON.stringify({ current_password: current, new_password: next }),
        });
        overlay.classList.remove('open');
        await onDone();
      } catch (err) {
        fail(err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Set password and continue';
      }
    };
  }

  async function onAuthenticated(data) {
    state.user = data.user;
    $('adminLoginView').classList.add('hidden');
    $('adminWorkspace').classList.remove('hidden');
    $('adminNameLabel').textContent = data.user.name;
    $('adminEmailLabel').textContent = data.user.email;
    $('adminAvatar').textContent = String(data.user.name || 'A').trim().charAt(0).toUpperCase();
    $('companyBrandLabel').textContent = data.companyName || 'Exhibition portal';
    refreshChatwootBadge();
    await preloadLookups();
    switchView('dashboard');
    startLiveSync();
  }

  $('adminLoginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('adminLoginBtn');
    btn.disabled = true;
    btn.textContent = 'Signing in...';
    try {
      const data = await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          identifier: $('adminUsername').value.trim(),
          password: $('adminPassword').value,
        }),
      });
      if (data.user.role !== 'admin') {
        throw new Error('This portal requires an Admin account.');
      }
      state.token = data.token;
      localStorage.setItem(TOKEN_KEY, data.token);
      if (data.user.must_change_password) {
        showForcePasswordChange(async () => {
          data.user.must_change_password = false;
          await onAuthenticated(data);
          showToast('Password updated. Signed in to Admin Dashboard');
        });
        return;
      }
      await onAuthenticated(data);
      showToast('Signed in to Admin Dashboard');
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Sign in';
    }
  });

  $('adminLogoutBtn').addEventListener('click', async () => {
    try {
      if (state.token) await api('/api/auth/logout', { method: 'POST' });
    } catch {
      // Ignore if expired
    }
    state.token = '';
    localStorage.removeItem(TOKEN_KEY);
    showLogin();
  });

  // Navigation
  const viewMeta = {
    dashboard: ['Dashboard', 'Live enquiries from the stall, team activity and follow-up status'],
    enquiries: ['Enquiries', 'Search, filter and open every visitor captured at the stall'],
    documents: ['Quotes & invoices', 'Every quotation and proforma invoice sent to visitors'],
    inbox: ['Inbox', 'WhatsApp and other conversations, answered in Chatwoot'],
    salespeople: ['Salespeople', 'Stall accounts, assigned exhibitions and performance'],
    exhibitions: ['Exhibitions', 'Trade fairs, halls, dates and the teams working them'],
    products: ['Products', 'Catalogue, SKUs, prices and images shown in the stall app'],
    integrations: ['Integrations', 'Chatwoot connection, WhatsApp welcome message and team logins'],
    billing: ['Billing', 'Company, GST and bank details printed on quotations and proforma invoices'],
    reports: ['Reports', 'Performance by exhibition, product and salesperson'],
  };

  function switchView(viewName) {
    state.currentView = viewName;
    const [title, subtitle] = viewMeta[viewName] || ['Admin', ''];
    $('pageTitle').textContent = title;
    $('pageSubtitle').textContent = subtitle;
    document.querySelectorAll('.side-link').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === viewName);
    });
    Object.keys(viewMeta).forEach((v) => {
      $(`view-${v}`).classList.toggle('hidden', v !== viewName);
    });
    document.body.classList.toggle('view-inbox-active', viewName === 'inbox');
    $('adminSidebar').classList.remove('open');
    $('sidebarOverlay').classList.remove('open');
    $('mobileMenuBtn').setAttribute('aria-expanded', 'false');
    loadViewData(viewName);
  }
  window.adminNav = switchView;
  window.LiscoDocs.init({
    token: () => state.token,
    toast: (msg, isError) => showToast(msg, isError),
    isAdmin: true,
    openSettings: () => { closeDrawer(); switchView('billing'); },
  });

  document.querySelectorAll('.side-link').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  $('mobileMenuBtn').addEventListener('click', () => {
    const open = $('adminSidebar').classList.toggle('open');
    $('sidebarOverlay').classList.toggle('open', open);
    $('mobileMenuBtn').setAttribute('aria-expanded', String(open));
  });
  $('sidebarOverlay').addEventListener('click', () => {
    $('adminSidebar').classList.remove('open');
    $('sidebarOverlay').classList.remove('open');
    $('mobileMenuBtn').setAttribute('aria-expanded', 'false');
  });

  $('refreshCurrentViewBtn').addEventListener('click', () => {
    loadViewData(state.currentView);
    showToast('Refreshed');
  });

  // Quick Actions
  $('qaAddSalespersonBtn').addEventListener('click', async () => {
    await preloadLookups();
    openSalespersonModal(null);
  });
  $('qaAddProductBtn').addEventListener('click', async () => {
    await preloadLookups();
    openProductModal(null);
  });
  $('qaAddExhibitionBtn').addEventListener('click', async () => {
    await preloadLookups();
    openExhibitionModal(null);
  });
  $('qaExportExcelBtn').addEventListener('click', () => {
    downloadFile('/api/enquiries/export/excel', `exhibition-enquiries-${new Date().toISOString().slice(0, 10)}.xlsx`);
  });

  async function preloadLookups() {
    const [exRes, spRes, catRes, prodRes] = await Promise.all([
      api('/api/exhibitions'),
      api('/api/salespeople'),
      api('/api/categories'),
      api('/api/products'),
    ]);
    state.exhibitions = exRes.exhibitions || [];
    state.salespeople = spRes.salespeople || [];
    state.categories = catRes.categories || [];
    state.products = prodRes.products || [];

    $('navCountSalespeople').textContent = state.salespeople.length;
    $('navCountExhibitions').textContent = state.exhibitions.length;
    $('navCountProducts').textContent = state.products.length;
    populateFilterDropdowns();
  }

  function populateFilterDropdowns() {
    const fillSelect = (el, items, defaultLabel) => {
      if (!el) return;
      const current = el.value;
      el.innerHTML = `<option value="">${defaultLabel}</option>` +
        items.map((i) => `<option value="${i.id}">${escapeHtml(i.name)}</option>`).join('');
      if (current) el.value = current;
    };

    fillSelect($('dashExhibitionFilter'), state.exhibitions, 'All exhibitions');
    fillSelect($('enqFilterSalesperson'), state.salespeople, 'All salespeople');
    fillSelect($('enqFilterProduct'), state.products, 'All products');
    fillSelect($('enqFilterExhibition'), state.exhibitions, 'All exhibitions');
    fillSelect($('repExhibitionFilter'), state.exhibitions, 'All exhibitions');
  }

  async function loadViewData(view) {
    if (view === 'dashboard') return loadDashboard();
    if (view === 'enquiries') return loadEnquiries();
    if (view === 'salespeople') return loadSalespeople();
    if (view === 'exhibitions') return loadExhibitions();
    if (view === 'products') return loadProductsAndCategories();
    if (view === 'inbox') return loadInbox();
    if (view === 'integrations') return loadIntegrations();
    if (view === 'documents') return loadDocuments();
    if (view === 'billing') return loadBilling();
    if (view === 'reports') return loadReports();
  }

  // QUOTES & INVOICES
  const docState = { type: '', timer: null, byId: new Map(), bound: false };

  async function loadDocuments() {
    if (!docState.bound) {
      docState.bound = true;
      document.querySelectorAll('#docTypeChips [data-doctype]').forEach((chip) => {
        chip.addEventListener('click', () => {
          document.querySelectorAll('#docTypeChips [data-doctype]').forEach((c) => c.classList.toggle('active', c === chip));
          docState.type = chip.dataset.doctype;
          loadDocuments();
        });
      });
      $('docFilterSearch').addEventListener('input', () => {
        clearTimeout(docState.timer);
        docState.timer = setTimeout(loadDocuments, 300);
      });
      $('docFilterStatus').addEventListener('change', loadDocuments);
      $('docFilterSalesperson').addEventListener('change', loadDocuments);
      window.LiscoDocs.bindActions($('documentsTbody'), docState.byId, loadDocuments);
      $('documentsTbody').addEventListener('click', (ev) => {
        const link = ev.target.closest('[data-open-enquiry]');
        if (link) openEnquiryDrawer(Number(link.dataset.openEnquiry));
      });
    }
    const sp = $('docFilterSalesperson');
    if (sp.options.length <= 1 && state.salespeople.length) {
      sp.insertAdjacentHTML('beforeend', state.salespeople.map((u) => `<option value="${u.id}">${escapeHtml(u.name)}</option>`).join(''));
    }
    const params = new URLSearchParams();
    if (docState.type) params.set('type', docState.type);
    if ($('docFilterStatus').value) params.set('status', $('docFilterStatus').value);
    if ($('docFilterSalesperson').value) params.set('salespersonId', $('docFilterSalesperson').value);
    if ($('docFilterSearch').value.trim()) params.set('search', $('docFilterSearch').value.trim());
    const data = await api(`/api/documents?${params}`);
    const list = data.documents || [];
    docState.byId.clear();
    list.forEach((d) => docState.byId.set(d.id, d));
    const D = window.LiscoDocs;
    $('docResultCount').textContent = `${list.length} document${list.length === 1 ? '' : 's'}`;
    $('documentsTbody').innerHTML = list.length ? list.map((d) => `
      <tr>
        <td><b>${escapeHtml(d.number)}</b><div class="cell-sub">${escapeHtml(d.typeLabel)}</div></td>
        <td>${escapeHtml(d.customer.company || d.customer.name || '')}<div class="cell-sub">${escapeHtml(d.customer.company ? d.customer.name : '')}</div></td>
        <td><button type="button" class="link-btn" data-open-enquiry="${d.enquiryId}">${escapeHtml(d.enquiryCode || '')}</button></td>
        <td>${escapeHtml(d.salespersonName || '')}</td>
        <td class="num tabular">${D.inr(d.totals.grand)}</td>
        <td>${D.statusBadge(d)}${d.error ? `<div class="cell-sub" style="color:var(--status-danger-text);">${escapeHtml(d.error)}</div>` : ''}</td>
        <td>${escapeHtml(D.fmtDate(d.createdAt))}</td>
        <td>${D.rowActions(d)}</td>
      </tr>`).join('') : '<tr><td colspan="8" class="empty-state">No quotations or proforma invoices yet. Open an enquiry and use <b>Quotes &amp; invoices</b> to make one.</td></tr>';
  }

  const BILLING_KEYS = ['seller_name', 'seller_gstin', 'seller_state', 'seller_address', 'seller_phone', 'seller_email', 'seller_website',
    'bank_account_name', 'bank_name', 'bank_branch', 'bank_account_number', 'bank_ifsc', 'upi_id',
    'quotation_validity_days', 'quotation_terms', 'proforma_validity_days', 'proforma_terms',
    'doc_quotation_template', 'doc_proforma_template', 'doc_template_language'];

  async function loadBilling() {
    const data = await api('/api/documents/settings');
    BILLING_KEYS.forEach((k) => { if ($(`bl_${k}`)) $(`bl_${k}`).value = data.settings[k] ?? ''; });
    $('billingStates').innerHTML = (data.states || []).map((s) => `<option value="${escapeHtml(s)}">`).join('');
    $('billingPublicUrl').textContent = data.publicBaseUrl
      ? `WhatsApp downloads PDFs from ${data.publicBaseUrl}. Inside a chat the visitor started in the last 24 hours, the PDF is sent directly and no template is needed.`
      : 'PUBLIC_BASE_URL is not set, so template messages cannot carry the PDF. PDFs can still be downloaded, and sent inside a chat the visitor started in the last 24 hours.';
    $('billingError').classList.add('hidden');
  }

  $('billingForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('billingSaveBtn');
    btn.disabled = true;
    $('billingError').classList.add('hidden');
    try {
      const body = {};
      BILLING_KEYS.forEach((k) => { body[k] = $(`bl_${k}`).value.trim(); });
      await api('/api/documents/settings', { method: 'PUT', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
      showToast('Billing settings saved');
      await loadBilling();
    } catch (err) {
      $('billingError').textContent = err.message;
      $('billingError').classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  });

  // 1. DASHBOARD
  async function loadDashboard() {
    if (rangeIsInverted('dashDateFrom', 'dashDateTo')) return;
    const params = new URLSearchParams();
    if ($('dashExhibitionFilter').value) params.set('exhibitionId', $('dashExhibitionFilter').value);
    if ($('dashDateFrom').value) params.set('dateFrom', $('dashDateFrom').value);
    if ($('dashDateTo').value) params.set('dateTo', $('dashDateTo').value);
    const qs = params.toString();

    const data = await api(`/api/reports/dashboard${qs ? '?' + qs : ''}`);
    $('kpiTotalEnquiries').textContent = data.kpis.totalEnquiries;
    $('kpiTodayEnquiries').textContent = data.kpis.todayEnquiries;
    $('kpiActiveSalespeople').textContent = data.kpis.activeSalespeople;
    $('kpiActiveExhibitions').textContent = data.kpis.activeExhibitions;
    $('kpiCwSynced').textContent = data.kpis.chatwootSynced || 0;
    $('kpiCwWelcome').textContent = data.kpis.chatwootWelcomeSent || 0;
    $('kpiCwFailed').textContent = data.kpis.chatwootFailed || 0;
    // Highlighted only when something actually failed; a red zero reads as an alarm.
    $('kpiCardCwFailed').classList.toggle('has-value', Number(data.kpis.chatwootFailed || 0) > 0);
    $('navCountEnquiries').textContent = data.kpis.totalEnquiries;

    renderBars(
      $('dashProductStats'),
      (data.productStats || []).map((p) => ({
        label: p.name,
        value: Number(p.enquiry_count || 0),
        extra: `${p.enquiry_count} enq (${p.total_quantity} qty)`,
        onClick: () => drillToEnquiries({ productId: p.id }),
      }))
    );

    renderBars(
      $('dashSalesStats'),
      (data.salespersonStats || []).map((s) => ({
        label: `${s.name}${s.is_active ? '' : ' (Inactive)'}`,
        value: Number(s.total_enquiries || 0),
        extra: `${s.total_enquiries} total / ${s.today_enquiries || 0} today`,
        onClick: () => drillToEnquiries({ salespersonId: s.id }),
      }))
    );

    renderBars(
      $('dashExhibitionStats'),
      (data.exhibitionStats || []).map((ex) => ({
        label: ex.name,
        value: Number(ex.enquiry_count || 0),
        extra: `${ex.enquiry_count} enq (${ex.active_reps} reps)`,
        onClick: () => drillToEnquiries({ exhibitionId: ex.id }),
      }))
    );

    const sb = data.scanBreakdown || { qr: 0, ocr: 0, manual: 0 };
    $('dashScanBreakdown').innerHTML = [
      ['qr', 'QR Scanned', sb.qr, 'badge-blue'],
      ['ocr', 'OCR Card', sb.ocr, 'badge-green'],
      ['manual', 'Manual Entry', sb.manual, 'badge-gray'],
    ]
      .map(([method, label, count, cls]) => `
        <button type="button" class="badge ${cls} tabular" style="cursor:pointer; padding:5px 10px;" data-scan-drill="${method}">
          ${label}: ${Number(count)}
        </button>
      `)
      .join('');

    document.querySelectorAll('[data-scan-drill]').forEach((b) => {
      b.addEventListener('click', () => drillToEnquiries({ scanMethod: b.dataset.scanDrill }));
    });

    renderBars(
      $('dashDailyTrend'),
      (data.dailyStats || []).slice(-7).map((d) => ({
        label: d.day,
        value: Number(d.enquiry_count || 0),
        extra: `${d.enquiry_count} enquiries`,
        onClick: () => drillToEnquiries({ dateFrom: d.day, dateTo: d.day }),
      }))
    );

    const tbody = $('dashRecentTableBody');
    tbody.innerHTML = (data.recentEnquiries || [])
      .map((e) => `
        <tr>
          <td class="tabular"><span class="badge badge-code">${escapeHtml(e.enquiry_code)}</span></td>
          <td><strong class="clamp-2" style="color:var(--text-primary);" title="${escapeHtml(e.company_name)}">${escapeHtml(e.company_name)}</strong><div class="clamp-2" style="font-size:12px; color:var(--text-muted);">${escapeHtml(e.contact_name)}</div></td>
          <td class="tabular">${escapeHtml(e.mobile)}</td>
          <td>${escapeHtml(e.exhibition_name)}</td>
          <td>${escapeHtml(e.salesperson_name)}</td>
          <td><span class="badge badge-gray">${escapeHtml((e.scan_method || 'manual').toUpperCase())}</span></td>
          <td>${cwBadgeHtml(e.chatwoot_status)}</td>
          <td class="tabular" style="font-size:12px; color:var(--text-muted);">${escapeHtml((e.created_at || '').slice(0, 16))}</td>
        </tr>
      `)
      .join('') || '<tr><td colspan="8" class="empty-state">No enquiries captured for the selected filters.</td></tr>';
  }

  ['dashExhibitionFilter', 'dashDateFrom', 'dashDateTo'].forEach((id) => {
    $(id).addEventListener('change', loadDashboard);
  });
  $('dashResetFilterBtn').addEventListener('click', () => {
    $('dashExhibitionFilter').value = '';
    $('dashDateFrom').value = '';
    $('dashDateTo').value = '';
    loadDashboard();
  });

  function drillToEnquiries(filters = {}) {
    $('enqFilterSearch').value = '';
    $('enqFilterSalesperson').value = filters.salespersonId || '';
    $('enqFilterProduct').value = filters.productId || '';
    $('enqFilterExhibition').value = filters.exhibitionId || $('dashExhibitionFilter').value || '';
    $('enqFilterFrom').value = filters.dateFrom || $('dashDateFrom').value || '';
    $('enqFilterTo').value = filters.dateTo || $('dashDateTo').value || '';
    $('enqFilterCwStatus').value = filters.chatwootStatus || '';
    $('enqFilterStatus').value = filters.status || '';
    state.enqPage = 1;
    switchView('enquiries');
  }

  $('kpiCardTotal').addEventListener('click', () => drillToEnquiries());
  $('kpiCardToday').addEventListener('click', () => {
    const t = new Date().toISOString().slice(0, 10);
    drillToEnquiries({ dateFrom: t, dateTo: t });
  });
  $('kpiCardSalespeople').addEventListener('click', () => switchView('salespeople'));
  $('kpiCardExhibitions').addEventListener('click', () => switchView('exhibitions'));
  $('kpiCardCwSynced').addEventListener('click', () => switchView('inbox'));
  $('kpiCardCwFailed').addEventListener('click', () => drillToEnquiries({ chatwootStatus: 'failed,welcome_failed' }));

  // Long lists show the first BAR_LIMIT rows with a button for the rest, so one card cannot fill the page.
  const BAR_LIMIT = 8;
  function renderBars(container, items, showAll = false) {
    if (!items.length) {
      container.innerHTML = '<div class="empty-state" style="padding:18px;">No records available for this selection.</div>';
      return;
    }
    const maxVal = Math.max(1, ...items.map((i) => i.value));
    container.innerHTML = '';
    const shown = showAll ? items : items.slice(0, BAR_LIMIT);
    shown.forEach((item) => {
      const pct = Math.round((item.value / maxVal) * 100);
      const row = document.createElement('div');
      row.className = 'bar-row';
      row.innerHTML = `
        <div class="bar-label-row">
          <span style="color:var(--text-primary); min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escapeHtml(item.label)}">${escapeHtml(item.label)}</span>
          <span class="tabular" style="color:var(--text-muted); font-size:12px; flex-shrink:0;">${escapeHtml(item.extra)}</span>
        </div>
        <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
      `;
      if (item.onClick) {
        row.style.cursor = 'pointer';
        row.tabIndex = 0;
        row.setAttribute('role', 'button');
        row.setAttribute('aria-label', `${item.label}: ${item.extra}. Show these enquiries`);
        row.addEventListener('click', item.onClick);
        row.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); item.onClick(); } });
      }
      container.appendChild(row);
    });
    if (items.length > BAR_LIMIT) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'btn btn-ghost btn-sm bar-more';
      more.textContent = showAll ? 'Show fewer' : `Show all ${items.length}`;
      more.addEventListener('click', () => renderBars(container, items, !showAll));
      container.appendChild(more);
    }
  }

  // Lead status colours: new = steel blue, contacted = ochre, qualified = green, closed = grey.
  function leadStatusBadgeClass(status) {
    const s = String(status || 'new').toLowerCase();
    if (s === 'qualified') return 'badge-green';
    if (s === 'contacted') return 'badge-amber';
    if (s === 'closed') return 'badge-gray';
    return 'badge-blue';
  }

  // Where a visitor stands in Chatwoot. Replies and delivery live in Chatwoot itself.
  const CW_STATUS = {
    welcome_sent: ['badge-green', 'Welcome sent'],
    contact_synced: ['badge-blue', 'In Chatwoot'],
    welcome_failed: ['badge-soft-red', 'Welcome failed'],
    failed: ['badge-soft-red', 'Sync failed'],
    pending: ['badge-amber', 'Syncing'],
    not_connected: ['badge-gray', 'Not connected'],
    not_synced: ['badge-gray', 'Not synced'],
  };
  function cwBadgeHtml(status) {
    const [cls, label] = CW_STATUS[status] || CW_STATUS.not_synced;
    return `<span class="badge ${cls}">${escapeHtml(label)}</span>`;
  }

  // 2. ENQUIRIES
  function getEnquiryQueryString(includePaging = true) {
    const params = new URLSearchParams();
    if ($('enqFilterSearch').value.trim()) params.set('search', $('enqFilterSearch').value.trim());
    if ($('enqFilterSalesperson').value) params.set('salespersonId', $('enqFilterSalesperson').value);
    if ($('enqFilterProduct').value) params.set('productId', $('enqFilterProduct').value);
    if ($('enqFilterExhibition').value) params.set('exhibitionId', $('enqFilterExhibition').value);
    if ($('enqFilterCwStatus').value) params.set('chatwootStatus', $('enqFilterCwStatus').value);
    if ($('enqFilterStatus').value) params.set('status', $('enqFilterStatus').value);
    else if (state.enqQuickChip === 'new' || state.enqQuickChip === 'qualified') {
      params.set('status', state.enqQuickChip);
    }
    if ($('enqFilterFrom').value) params.set('dateFrom', $('enqFilterFrom').value);
    if ($('enqFilterTo').value) params.set('dateTo', $('enqFilterTo').value);
    if (includePaging) {
      params.set('page', String(state.enqPage));
      params.set('limit', String(state.enqLimit));
      params.set('sortBy', state.enqSortBy);
      params.set('sortDir', state.enqSortDir);
    }
    return params.toString();
  }

  async function loadEnquiries() {
    if (rangeIsInverted('enqFilterFrom', 'enqFilterTo')) return;
    const qs = getEnquiryQueryString(true);
    const data = await api(`/api/enquiries${qs ? '?' + qs : ''}`);
    state.enquiries = data.enquiries || [];
    const pg = data.pagination || { total: state.enquiries.length, page: 1, limit: state.enqLimit, totalPages: 1 };
    state.enqTotalPages = pg.totalPages;

    $('enqResultCountBadge').textContent = `${pg.total} ${pg.total === 1 ? 'result' : 'results'}`;
    $('enqPaginationInfo').textContent = `Page ${pg.page} of ${pg.totalPages} (${pg.total} total)`;
    $('enqPrevPageBtn').disabled = pg.page <= 1;
    $('enqNextPageBtn').disabled = pg.page >= pg.totalPages;

    const tbody = $('enquiriesTableBody');
    tbody.innerHTML = state.enquiries
      .map((e) => {
        const prods = cellListHtml(e.products, (p) => `<span class="cell-chip" title="${escapeHtml(p.product_name)} × ${Number(p.quantity)}"><span class="cell-chip-name">${escapeHtml(p.product_name)}</span><b>${Number(p.quantity)}</b></span>`, 1);
        return `
          <tr class="row-open" data-row-id="${e.id}" tabindex="0" aria-label="Open enquiry ${escapeHtml(e.enquiry_code)} for ${escapeHtml(e.company_name)}">
            <td class="tabular"><strong style="color:var(--text-primary);">${escapeHtml(e.enquiry_code)}</strong><div style="font-size:11.5px; color:var(--text-muted);">${escapeHtml((e.created_at || '').slice(0, 16))}</div></td>
            <td><strong class="clamp-2" style="color:var(--text-primary);" title="${escapeHtml(e.company_name)}">${escapeHtml(e.company_name)}</strong><div class="clamp-2" style="font-size:12px; color:var(--text-muted);">${escapeHtml(e.contact_name)}${e.designation ? ` / ${escapeHtml(e.designation)}` : ''}</div></td>
            <td class="tabular" style="font-size:12px;">${escapeHtml(e.mobile)}<div style="color:var(--text-muted);">${escapeHtml(e.email || '')}</div></td>
            <td style="font-size:12px;">${prods ? `<span class="cell-count" title="This column sorts by number of product lines">${e.products.length} line${e.products.length === 1 ? '' : 's'}</span>${prods}` : '<span class="cell-empty">None</span>'}</td>
            <td>${escapeHtml(e.salesperson_name)}</td>
            <td style="font-size:12px;"><span class="clamp-2">${escapeHtml(e.exhibition_name)}</span></td>
            <td>${cwBadgeHtml(e.chatwoot ? e.chatwoot.status : 'not_synced')}</td>
            <td><span class="badge ${leadStatusBadgeClass(e.status)}">${escapeHtml((e.status || 'new').toUpperCase())}</span></td>
            <td><button type="button" class="btn btn-secondary btn-sm view-enq-btn" data-id="${e.id}" aria-label="View enquiry ${escapeHtml(e.enquiry_code)}">View</button></td>
          </tr>
        `;
      })
      .join('') || '<tr><td colspan="9" class="empty-state">No enquiries match your active filters.</td></tr>';

    document.querySelectorAll('.view-enq-btn').forEach((btn) => {
      btn.addEventListener('click', () => openEnquiryDrawer(Number(btn.dataset.id)));
    });
    wireRowClicks(tbody, openEnquiryDrawer);
    syncEnquirySortIndicators();
  }

  let enqSearchTimer = null;
  $('enqFilterSearch').addEventListener('input', () => {
    state.enqPage = 1;
    clearTimeout(enqSearchTimer);
    enqSearchTimer = setTimeout(loadEnquiries, 220);
  });
  ['enqFilterSalesperson', 'enqFilterProduct', 'enqFilterExhibition', 'enqFilterCwStatus', 'enqFilterStatus', 'enqFilterFrom', 'enqFilterTo'].forEach((id) => {
    $(id).addEventListener('change', () => {
      state.enqPage = 1;
      syncEnquirySortIndicators();
      loadEnquiries();
    });
  });

  // The enquiry list is paginated, so its sort runs on the server. The header control looks and
  // behaves like every other sortable column and shows the direction it is using.
  function syncEnquirySortIndicators() {
    document.querySelectorAll('#view-enquiries thead th').forEach((th) => {
      const btn = th.querySelector('.sort-btn[data-sort]');
      if (!btn) return;
      const active = btn.dataset.sort === state.enqSortBy;
      th.setAttribute('aria-sort', active ? (state.enqSortDir === 'ASC' ? 'ascending' : 'descending') : 'none');
    });
  }

  document.querySelectorAll('.sort-btn[data-sort]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const col = btn.dataset.sort;
      if (state.enqSortBy === col) {
        state.enqSortDir = state.enqSortDir === 'ASC' ? 'DESC' : 'ASC';
      } else {
        state.enqSortBy = col;
        state.enqSortDir = 'ASC';
      }
      state.enqPage = 1;
      loadEnquiries();
    });
  });

  $('enqPageSizeSelect').addEventListener('change', (e) => {
    state.enqLimit = Number(e.target.value) || 15;
    state.enqPage = 1;
    loadEnquiries();
  });
  $('enqPrevPageBtn').addEventListener('click', () => {
    if (state.enqPage > 1) {
      state.enqPage -= 1;
      loadEnquiries();
    }
  });
  $('enqNextPageBtn').addEventListener('click', () => {
    if (state.enqPage < state.enqTotalPages) {
      state.enqPage += 1;
      loadEnquiries();
    }
  });

  document.querySelectorAll('#enqQuickChips .filter-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('#enqQuickChips .filter-chip').forEach((c) => c.classList.toggle('active', c === chip));
      state.enqQuickChip = chip.dataset.chip;
      state.enqPage = 1;
      const todayStr = new Date().toISOString().slice(0, 10);
      if (state.enqQuickChip === 'today') {
        $('enqFilterFrom').value = todayStr;
        $('enqFilterTo').value = todayStr;
      } else {
        if ($('enqFilterFrom').value === todayStr && $('enqFilterTo').value === todayStr) {
          $('enqFilterFrom').value = '';
          $('enqFilterTo').value = '';
        }
      }
      loadEnquiries();
    });
  });

  $('applyEnqFiltersBtn').addEventListener('click', () => {
    state.enqPage = 1;
    loadEnquiries();
  });
  $('resetEnqFiltersBtn').addEventListener('click', () => {
    ['enqFilterSearch', 'enqFilterSalesperson', 'enqFilterProduct', 'enqFilterExhibition', 'enqFilterCwStatus', 'enqFilterStatus', 'enqFilterFrom', 'enqFilterTo'].forEach((id) => {
      $(id).value = '';
    });
    state.enqQuickChip = 'all';
    state.enqPage = 1;
    document.querySelectorAll('#enqQuickChips .filter-chip').forEach((c) => c.classList.toggle('active', c.dataset.chip === 'all'));
    loadEnquiries();
  });

  $('exportEnquiriesExcelBtn').addEventListener('click', () => {
    const qs = getEnquiryQueryString(false);
    downloadFile(`/api/enquiries/export/excel${qs ? '?' + qs : ''}`, `exhibition-enquiries-${new Date().toISOString().slice(0, 10)}.xlsx`);
  });

  $('exportEnquiriesCsvBtn').addEventListener('click', () => {
    const qs = getEnquiryQueryString(false);
    downloadFile(`/api/enquiries/export/csv${qs ? '?' + qs : ''}`, `exhibition-enquiries-${new Date().toISOString().slice(0, 10)}.csv`);
  });


  // ---- Product lines on an enquiry: add, remove, change quantity ----
  function productLineEditorHtml(lines) {
    const chosen = new Set(lines.map((l) => Number(l.product_id)));
    const options = state.products
      .filter((p) => p.is_active && !chosen.has(Number(p.id)))
      .map((p) => `<option value="${p.id}">${escapeHtml(p.name)}${p.sku ? ` (${escapeHtml(p.sku)})` : ''}</option>`)
      .join('');
    return `
      <form id="prodLinesForm" novalidate>
        <div id="prodLinesError" class="alert-error hidden" role="alert"></div>
        <div id="prodLinesList">
          ${lines.length ? lines.map((l, i) => `
            <div class="prod-line" data-idx="${i}">
              <div class="prod-line-main">
                <div class="prod-line-name">${escapeHtml(l.product_name)}</div>
                <div class="prod-line-meta">${escapeHtml(l.sku || '')} &middot; &#8377;${Number(l.unit_price || 0).toLocaleString()} / ${escapeHtml(l.unit_label || 'Unit')}</div>
                <input type="text" class="form-control prod-line-notes" data-idx="${i}" value="${escapeHtml(l.requirement_notes || '')}" placeholder="Requirement note (optional)" aria-label="Requirement note for ${escapeHtml(l.product_name)}" />
              </div>
              <div class="prod-line-side">
                <label class="prod-line-qty-label" for="prodQty${i}">Qty</label>
                <input type="number" id="prodQty${i}" class="form-control prod-line-qty" data-idx="${i}" min="1" max="100000" step="1" value="${Number(l.quantity)}" />
                <button type="button" class="btn btn-outline btn-sm prod-line-remove" data-idx="${i}">Remove</button>
              </div>
            </div>`).join('') : '<div class="cell-empty">No products on this enquiry yet. Add one below.</div>'}
        </div>
        <div class="prod-add-row">
          <select id="prodAddSelect" class="form-control" aria-label="Product to add">${options || '<option value="">No more products in the catalog</option>'}</select>
          <input type="number" id="prodAddQty" class="form-control" min="1" max="100000" step="1" value="1" aria-label="Quantity to add" />
          <button type="button" class="btn btn-secondary btn-sm" id="prodAddBtn">Add</button>
        </div>
        <div class="prod-total" id="prodLinesTotal"></div>
        <div style="display:flex; gap:8px; margin-top:10px;">
          <button type="submit" class="btn btn-primary btn-sm" id="saveProdLinesBtn">Save products</button>
          <button type="button" class="btn btn-secondary btn-sm" id="cancelProdLinesBtn">Cancel</button>
        </div>
      </form>`;
  }

  function productLinesTotalText(lines) {
    const qty = lines.reduce((sum, l) => sum + Number(l.quantity || 0), 0);
    const value = lines.reduce((sum, l) => sum + Number(l.unit_price || 0) * Number(l.quantity || 0), 0);
    return `${lines.length} product${lines.length === 1 ? '' : 's'} &middot; ${qty} units &middot; &#8377;${value.toLocaleString()} catalog value`;
  }

  function openProductLineEditor(en) {
    const section = $('drawerProductsSection');
    if (!section) return;
    const lines = (en.products || []).map((p) => ({
      product_id: Number(p.product_id),
      product_name: p.product_name,
      sku: p.sku,
      unit_price: Number(p.unit_price || 0),
      unit_label: p.unit_label,
      quantity: Number(p.quantity),
      requirement_notes: p.requirement_notes || '',
    }));

    const render = () => {
      section.innerHTML = `
        <div class="section-head"><span>Edit products</span></div>
        ${productLineEditorHtml(lines)}`;
      $('prodLinesTotal').innerHTML = productLinesTotalText(lines);

      $('prodLinesList').addEventListener('input', (ev) => {
        const qty = ev.target.closest('.prod-line-qty');
        if (qty) {
          const line = lines[Number(qty.dataset.idx)];
          const v = Number(qty.value);
          if (line && Number.isInteger(v) && v >= 1) line.quantity = v;
          $('prodLinesTotal').innerHTML = productLinesTotalText(lines);
        }
        const notes = ev.target.closest('.prod-line-notes');
        if (notes) {
          const line = lines[Number(notes.dataset.idx)];
          if (line) line.requirement_notes = notes.value;
        }
      });

      $('prodLinesList').addEventListener('click', (ev) => {
        const btn = ev.target.closest('.prod-line-remove');
        if (!btn) return;
        lines.splice(Number(btn.dataset.idx), 1);
        render();
      });

      $('prodAddBtn').addEventListener('click', () => {
        const errBox = $('prodLinesError');
        errBox.classList.add('hidden');
        const prodId = Number($('prodAddSelect').value);
        const qty = Number($('prodAddQty').value);
        const prod = state.products.find((p) => Number(p.id) === prodId);
        if (!prod) {
          errBox.textContent = 'Pick a product from the list first.';
          errBox.classList.remove('hidden');
          return;
        }
        if (!Number.isInteger(qty) || qty < 1 || qty > 100000) {
          errBox.textContent = 'Quantity must be a whole number between 1 and 100000.';
          errBox.classList.remove('hidden');
          return;
        }
        lines.push({
          product_id: prodId,
          product_name: prod.name,
          sku: prod.sku,
          unit_price: Number(prod.unit_price || 0),
          unit_label: prod.unit_label || 'Unit',
          quantity: qty,
          requirement_notes: '',
        });
        render();
      });

      $('cancelProdLinesBtn').addEventListener('click', () => openEnquiryDrawer(en.id));

      $('prodLinesForm').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const errBox = $('prodLinesError');
        errBox.classList.add('hidden');
        if (!lines.length) {
          errBox.textContent = 'An enquiry needs at least one product.';
          errBox.classList.remove('hidden');
          return;
        }
        const bad = lines.find((l) => !Number.isInteger(Number(l.quantity)) || Number(l.quantity) < 1 || Number(l.quantity) > 100000);
        if (bad) {
          errBox.textContent = `Check the quantity for ${bad.product_name}.`;
          errBox.classList.remove('hidden');
          return;
        }
        const btn = $('saveProdLinesBtn');
        btn.disabled = true;
        btn.textContent = 'Saving...';
        try {
          await api(`/api/enquiries/${en.id}/products`, {
            method: 'PUT',
            body: JSON.stringify({
              products: lines.map((l) => ({
                product_id: l.product_id,
                quantity: Number(l.quantity),
                requirement_notes: l.requirement_notes || '',
              })),
            }),
          });
          await openEnquiryDrawer(en.id);
          await loadEnquiries();
          showToast('Products updated');
        } catch (err) {
          errBox.textContent = err.message;
          errBox.classList.remove('hidden');
          btn.disabled = false;
          btn.textContent = 'Save products';
        }
      });
    };

    render();
  }

  async function openEnquiryDrawer(id) {
    const data = await api(`/api/enquiries/${id}`);
    const e = data.enquiry;

    const dupBanner = (e.duplicates && e.duplicates.length)
      ? `<div class="badge badge-amber" style="display:block; padding:8px 12px; margin-bottom:12px; text-transform:none;">
          Possible duplicate visitor at this exhibition: ${e.duplicates.map((d) => escapeHtml(d.enquiry_code)).join(', ')}
        </div>`
      : '';

    const prodHtml = (e.products || [])
      .map((p) => `<div style="padding:8px 10px; border:1px solid var(--border-subtle); border-radius:var(--radius-sm); margin-bottom:6px; background:var(--bg-canvas);">
        <div style="display:flex; justify-content:space-between; gap:8px;">
          <strong style="color:var(--text-primary);">${escapeHtml(p.product_name)}</strong>
          <span class="badge badge-gray tabular">Qty: ${Number(p.quantity)}</span>
        </div>
        <div style="font-size:11.5px; color:var(--text-muted);">SKU: ${escapeHtml(p.sku)} &bull; Snapshot Price: ₹${Number(p.unit_price || 0).toLocaleString()} / ${escapeHtml(p.unit_label || 'Unit')}</div>
        ${p.requirement_notes ? `<div style="font-size:12px; color:var(--text-secondary); margin-top:4px;">Requirement: ${escapeHtml(p.requirement_notes)}</div>` : ''}
      </div>`)
      .join('');

    const fuHtml = (e.followups || []).length
      ? e.followups.map((f) => `
        <div style="padding:10px; border:1px solid var(--border-subtle); border-radius:var(--radius-sm); margin-bottom:8px;">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
            <span class="badge badge-blue">${escapeHtml(f.followup_type.toUpperCase())}</span>
            <span class="badge ${f.status === 'completed' ? 'badge-green' : 'badge-amber'}">${escapeHtml(f.status.toUpperCase())}</span>
          </div>
          <div style="font-size:13px; margin-top:6px;">${escapeHtml(f.notes || f.outcome || 'Scheduled follow-up')}</div>
          <div style="font-size:11px; color:var(--text-muted); margin-top:4px;">By ${escapeHtml(f.user_name || 'User')} &bull; ${escapeHtml(f.created_at)}</div>
        </div>
      `).join('')
      : '<div style="font-size:12.5px; color:var(--text-muted);">No follow-ups logged yet.</div>';

    const notesHtml = (e.notes_list || []).length
      ? e.notes_list.map((n) => `
        <div style="padding:8px 10px; border-left:3px solid var(--brand-600); background:var(--bg-canvas); margin-bottom:8px;">
          <div style="font-size:13px;">${escapeHtml(n.note)}</div>
          <div style="font-size:11px; color:var(--text-muted); margin-top:3px;">${escapeHtml(n.user_name || 'User')} &bull; ${escapeHtml(n.created_at)}</div>
        </div>
      `).join('')
      : '<div style="font-size:12.5px; color:var(--text-muted);">No internal notes added.</div>';

    const histHtml = (e.edit_history || []).length
      ? e.edit_history.map((h) => `
        <div style="padding:7px 0; border-bottom:1px solid var(--border-subtle); font-size:12px;">
          <strong>${escapeHtml(h.action)}</strong> by ${escapeHtml(h.actor_name || 'System')}
          <div class="tabular" style="font-size:11px; color:var(--text-muted);">${escapeHtml(h.created_at)}</div>
        </div>
      `).join('')
      : '<div style="font-size:12.5px; color:var(--text-muted);">No edit history recorded.</div>';

    openDrawer(`Enquiry ${e.enquiry_code}`, `${e.company_name} • Captured by ${e.salesperson_name}`, `
      ${dupBanner}
      <div class="drawer-tabs">
        <button type="button" class="drawer-tab active" data-dtab="overview">Overview &amp; Edit</button>
        <button type="button" class="drawer-tab" data-dtab="crm">Follow-ups (${(e.followups || []).length}) &amp; Notes (${(e.notes_list || []).length})</button>
        <button type="button" class="drawer-tab" data-dtab="docs">Quotes &amp; invoices</button>
        <button type="button" class="drawer-tab" data-dtab="history">History</button>
      </div>

      <div id="dtab-overview">
        ${chatwootPanelHtml(e.chatwoot)}
        <div class="grid-2" style="margin-bottom:14px;">
          <div>
            <div class="form-label">Lead Status</div>
            <div style="display:flex; gap:8px;">
              <select id="detailStatusSelect" class="form-control">
                ${['new', 'contacted', 'qualified', 'closed'].map((s) => `<option value="${s}" ${e.status === s ? 'selected' : ''}>${s.toUpperCase()}</option>`).join('')}
              </select>
              <button type="button" class="btn btn-primary btn-sm" id="saveEnqStatusBtn">Save</button>
            </div>
          </div>
          <div style="font-size:12.5px; color:var(--text-secondary);">
            <div><strong>Exhibition:</strong> ${escapeHtml(e.exhibition_name)}</div>
            <div><strong>Source:</strong> ${escapeHtml((e.scan_method || 'manual').toUpperCase())}</div>
            <div><strong>Submitted:</strong> <span class="tabular">${escapeHtml(e.created_at)}</span></div>
          </div>
        </div>

        <form id="editEnquiryForm" style="margin-bottom:16px; padding:12px; border:1px solid var(--border-subtle); border-radius:var(--radius-md);">
          <div style="font-size:12px; font-weight:700;  color:var(--text-muted); margin-bottom:10px;">Visitor &amp; Company Details</div>
          <div class="grid-2">
            <div class="form-group">
              <label class="form-label">Company Name</label>
              <input type="text" id="edCompany" class="form-control" value="${escapeHtml(e.company_name)}" required />
            </div>
            <div class="form-group">
              <label class="form-label">Contact Person</label>
              <input type="text" id="edContact" class="form-control" value="${escapeHtml(e.contact_name)}" required />
            </div>
            <div class="form-group">
              <label class="form-label">Mobile</label>
              <input type="text" id="edMobile" class="form-control" value="${escapeHtml(e.mobile)}" required />
            </div>
            <div class="form-group">
              <label class="form-label">Email</label>
              <input type="email" id="edEmail" class="form-control" value="${escapeHtml(e.email || '')}" />
            </div>
            <div class="form-group">
              <label class="form-label">Designation</label>
              <input type="text" id="edDesig" class="form-control" value="${escapeHtml(e.designation || '')}" />
            </div>
            <div class="form-group">
              <label class="form-label">Website</label>
              <input type="text" id="edWeb" class="form-control" value="${escapeHtml(e.website || '')}" />
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">Address</label>
            <input type="text" id="edAddr" class="form-control" value="${escapeHtml(e.address || '')}" />
          </div>
          <button type="submit" class="btn btn-secondary btn-sm" id="saveEnqDetailsBtn">Update Visitor Details</button>
        </form>

        <div style="margin-bottom:16px;" id="drawerProductsSection">
          <div class="section-head">
            <span>Selected Products (${(e.products || []).length})</span>
            <div style="display:flex; gap:6px;">
              ${(e.products || []).length > 6 ? `<button type="button" class="btn btn-outline btn-sm" id="toggleProductsBtn" aria-expanded="false" aria-controls="drawerProducts">Show all ${(e.products || []).length}</button>` : ''}
              <button type="button" class="btn btn-secondary btn-sm" id="editProductsBtn">Edit products</button>
            </div>
          </div>
          <div id="drawerProducts" class="product-list${(e.products || []).length > 6 ? ' is-collapsed' : ''}">${prodHtml || '<div class="cell-empty">No products recorded.</div>'}</div>
          <div class="prod-total" id="drawerProductsTotal">${Number(e.products_total_quantity || 0)} units &middot; &#8377;${Number(e.products_total_value || 0).toLocaleString()} catalog value</div>
        </div>

      </div>

      <div id="dtab-crm" class="hidden">
        <form id="addFollowupForm" style="padding:12px; border:1px solid var(--border-subtle); border-radius:var(--radius-md); margin-bottom:14px;">
          <div style="font-size:12px; font-weight:700;  color:var(--text-muted); margin-bottom:8px;">Log Follow-up</div>
          <div class="grid-2">
            <div class="form-group">
              <label class="form-label">Channel</label>
              <select id="fuType" class="form-control">
                <option value="call">Phone Call</option>
                <option value="whatsapp">WhatsApp</option>
                <option value="email">Email</option>
                <option value="meeting">Meeting / Demo</option>
              </select>
            </div>
            <div class="form-group">
              <label class="form-label">Status</label>
              <select id="fuStatus" class="form-control">
                <option value="pending">Pending</option>
                <option value="completed">Completed</option>
              </select>
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">Notes / Outcome</label>
            <input type="text" id="fuNotes" class="form-control" placeholder="e.g. Sent revised quotation, callback scheduled..." required />
          </div>
          <button type="submit" class="btn btn-primary btn-sm">Add Follow-up</button>
        </form>
        <div style="margin-bottom:18px;">${fuHtml}</div>

        <form id="addNoteForm" style="padding:12px; border:1px solid var(--border-subtle); border-radius:var(--radius-md); margin-bottom:12px;">
          <div style="font-size:12px; font-weight:700;  color:var(--text-muted); margin-bottom:8px;">Add Internal Note</div>
          <div style="display:flex; gap:8px;">
            <input type="text" id="noteText" class="form-control" placeholder="Internal team note..." required />
            <button type="submit" class="btn btn-secondary btn-sm">Add</button>
          </div>
        </form>
        <div>${notesHtml}</div>
      </div>

      <div id="dtab-docs" class="hidden"></div>

      <div id="dtab-history" class="hidden">
        ${histHtml}
      </div>
    `);

    const editProductsBtn = $('editProductsBtn');
    if (editProductsBtn) {
      editProductsBtn.addEventListener('click', () => openProductLineEditor(e));
    }

    const toggleProductsBtn = $('toggleProductsBtn');
    if (toggleProductsBtn) {
      toggleProductsBtn.addEventListener('click', () => {
        const list = $('drawerProducts');
        const collapsed = list.classList.toggle('is-collapsed');
        toggleProductsBtn.setAttribute('aria-expanded', String(!collapsed));
        toggleProductsBtn.textContent = collapsed ? `Show all ${(e.products || []).length}` : 'Show first 6';
      });
    }

    wireChatwootPanel(e, id);

    document.querySelectorAll('.drawer-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        document.querySelectorAll('.drawer-tab').forEach((t) => t.classList.toggle('active', t === tab));
        ['overview', 'crm', 'docs', 'history'].forEach((k) => {
          $(`dtab-${k}`).classList.toggle('hidden', tab.dataset.dtab !== k);
        });
        if (tab.dataset.dtab === 'docs' && !$('dtab-docs').dataset.loaded) {
          $('dtab-docs').dataset.loaded = '1';
          window.LiscoDocs.renderEnquiryPanel($('dtab-docs'), Number(id));
        }
      });
    });

    $('saveEnqStatusBtn').addEventListener('click', async () => {
      const btn = $('saveEnqStatusBtn');
      btn.disabled = true;
      try {
        await api(`/api/enquiries/${id}/status`, {
          method: 'PATCH',
          body: JSON.stringify({ status: $('detailStatusSelect').value }),
        });
        showToast('Enquiry status updated');
        closeDrawer();
        loadEnquiries();
      } catch (err) {
        showToast(err.message, true);
        btn.disabled = false;
      }
    });

    $('editEnquiryForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = $('saveEnqDetailsBtn');
      btn.disabled = true;
      try {
        await api(`/api/enquiries/${id}`, {
          method: 'PUT',
          body: JSON.stringify({
            company_name: $('edCompany').value.trim(),
            contact_name: $('edContact').value.trim(),
            mobile: $('edMobile').value.trim(),
            email: $('edEmail').value.trim(),
            designation: $('edDesig').value.trim(),
            website: $('edWeb').value.trim(),
            address: $('edAddr').value.trim(),
          }),
        });
        showToast('Visitor details saved');
        openEnquiryDrawer(id);
        loadEnquiries();
      } catch (err) {
        showToast(err.message, true);
        btn.disabled = false;
      }
    });

    $('addFollowupForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        await api(`/api/enquiries/${id}/followups`, {
          method: 'POST',
          body: JSON.stringify({
            followup_type: $('fuType').value,
            status: $('fuStatus').value,
            notes: $('fuNotes').value.trim(),
          }),
        });
        showToast('Follow-up logged');
        openEnquiryDrawer(id);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    $('addNoteForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        await api(`/api/enquiries/${id}/notes`, {
          method: 'POST',
          body: JSON.stringify({ note: $('noteText').value.trim() }),
        });
        showToast('Internal note added');
        openEnquiryDrawer(id);
      } catch (err) {
        showToast(err.message, true);
      }
    });
  }

  // 3. SALESPEOPLE
  $('spSearchInput').addEventListener('input', renderSalespeopleTable);

  async function loadSalespeople() {
    await preloadLookups();
    renderSalespeopleTable();
  }

  function renderSalespeopleTable() {
    const q = $('spSearchInput').value.trim().toLowerCase();
    const filtered = state.salespeople.filter((sp) => !q ||
      sp.name.toLowerCase().includes(q) ||
      sp.username.toLowerCase().includes(q) ||
      sp.email.toLowerCase().includes(q)
    );

    const tbody = $('salespeopleTableBody');
    tbody.innerHTML = filtered
      .map((sp) => {
        const exNames = cellListHtml(sp.exhibitions, (ex) => `<span class="cell-chip" title="${escapeHtml(ex.name)}">${escapeHtml(ex.name)}</span>`, 2) || '<span class="cell-empty">None</span>';
        return `
          <tr class="row-open" data-row-id="${sp.id}" tabindex="0" aria-label="Open salesperson ${escapeHtml(sp.name)}">
            <td><strong style="color:var(--text-primary);">${escapeHtml(sp.name)}</strong><div style="font-size:12px; color:var(--text-muted);">${escapeHtml(sp.phone || '')}</div></td>
            <td><code>${escapeHtml(sp.username)}</code><div style="font-size:12px; color:var(--text-muted);">${escapeHtml(sp.email)}</div></td>
            <td>${exNames}</td>
            <td class="tabular"><strong>${Number(sp.total_enquiries || 0)}</strong> <span style="font-size:11.5px; color:var(--text-muted);">(${Number(sp.today_enquiries || 0)} today)</span></td>
            <td class="tabular" style="font-size:12px; color:var(--text-muted);">${sp.last_login_at ? escapeHtml(sp.last_login_at.slice(0, 16)) : 'Never'}</td>
            <td><span class="badge ${sp.is_active ? 'badge-green' : 'badge-gray'}">${sp.is_active ? 'ACTIVE' : 'INACTIVE'}</span></td>
            <td>
              <div style="display:flex; gap:6px; flex-wrap:wrap;">
                <button type="button" class="btn btn-secondary btn-sm perf-sp-btn" data-id="${sp.id}">Activity</button>
                <button type="button" class="btn btn-secondary btn-sm edit-sp-btn" data-id="${sp.id}">Edit</button>
                <button type="button" class="btn btn-outline btn-sm toggle-sp-btn" data-id="${sp.id}">${sp.is_active ? 'Deactivate' : 'Activate'}</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join('') || '<tr><td colspan="7" class="empty-state">No matching salespeople found.</td></tr>';

    document.querySelectorAll('.perf-sp-btn').forEach((b) => {
      b.addEventListener('click', () => openSalespersonDrawer(Number(b.dataset.id)));
    });
    wireRowClicks(tbody, openSalespersonDrawer);
    document.querySelectorAll('.edit-sp-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const sp = state.salespeople.find((x) => x.id === Number(b.dataset.id));
        if (sp) openSalespersonModal(sp);
      });
    });
    document.querySelectorAll('.toggle-sp-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const sp = state.salespeople.find((x) => x.id === Number(b.dataset.id));
        if (!sp) return;
        const actionLabel = sp.is_active ? 'Deactivate' : 'Activate';
        confirmAction(
          `${actionLabel} Salesperson`,
          `Are you sure you want to ${actionLabel.toLowerCase()} ${sp.name} (${sp.username})?`,
          actionLabel,
          async () => {
            await api(`/api/salespeople/${sp.id}/toggle`, { method: 'PATCH' });
            showToast(`Salesperson ${actionLabel.toLowerCase()}d`);
            loadSalespeople();
          }
        );
      });
    });
  }

  async function openSalespersonDrawer(id) {
    const data = await api(`/api/salespeople/${id}`);
    const sp = data.salesperson;
    const p = sp.performance || {};
    openDrawer(sp.name, `${sp.username} • ${sp.email}`, `
      <div style="display:grid; grid-template-columns:repeat(3,1fr); gap:10px; margin-bottom:16px;">
        <div class="card"><div class="card-body" style="padding:12px;"><div class="kpi-label">Total</div><div class="kpi-value">${p.total_enquiries}</div></div></div>
        <div class="card"><div class="card-body" style="padding:12px;"><div class="kpi-label">Today</div><div class="kpi-value">${p.today_enquiries}</div></div></div>
        <div class="card"><div class="card-body" style="padding:12px;"><div class="kpi-label">Qualified</div><div class="kpi-value">${p.qualified_count}</div></div></div>
      </div>
      <div style="margin-bottom:16px; font-size:12.5px;">
        <strong>Capture Split:</strong> QR ${p.qr_count} &bull; OCR ${p.ocr_count} &bull; Manual ${p.manual_count}<br>
        <strong>Last Login:</strong> <span class="tabular">${escapeHtml(sp.last_login_at || 'Never')}</span>
      </div>
      <div style="margin-bottom:16px;">
        <div class="form-label">Assigned Exhibitions</div>
        <div style="display:flex; flex-wrap:wrap; gap:6px;">
          ${(sp.exhibitions || []).map((ex) => `<span class="cell-chip" title="${escapeHtml(ex.name)}">${escapeHtml(ex.name)}</span>`).join('') || '<span class="cell-empty">None assigned</span>'}
        </div>
      </div>
      <div style="margin-bottom:16px;">
        <div class="form-label">Recent Enquiries</div>
        ${(sp.recentEnquiries || []).map((e) => `<div style="padding:6px 0; border-bottom:1px solid var(--border-subtle); font-size:12.5px;"><strong>${escapeHtml(e.enquiry_code)}</strong> — ${escapeHtml(e.company_name)} (${escapeHtml(e.exhibition_name)})</div>`).join('') || '<div style="color:var(--text-muted); font-size:12.5px;">No enquiries yet.</div>'}
      </div>
      <div>
        <div class="form-label">Activity History</div>
        ${(sp.activity || []).map((a) => `<div style="padding:6px 0; border-bottom:1px solid var(--border-subtle); font-size:12px;"><strong>${escapeHtml(a.action)}</strong> <span class="tabular" style="color:var(--text-muted);">${escapeHtml(a.created_at)}</span></div>`).join('') || '<div style="color:var(--text-muted); font-size:12.5px;">No activity logged yet.</div>'}
      </div>
    `);
  }

  $('openNewSalespersonBtn').addEventListener('click', () => openSalespersonModal(null));

  function openSalespersonModal(sp) {
    const isEdit = !!sp;
    const assignedIds = new Set((sp?.exhibitions || []).map((e) => e.id));
    const exCheckboxes = state.exhibitions
      .map((ex) => `
        <label style="display:flex; align-items:center; gap:8px; font-size:13px; margin-bottom:4px;">
          <input type="checkbox" class="sp-ex-cb" value="${ex.id}" ${assignedIds.has(ex.id) ? 'checked' : ''} style="accent-color:#B3261E;" />
          <span>${escapeHtml(ex.name)} (${escapeHtml(ex.status)})</span>
        </label>
      `)
      .join('');

    openModal(isEdit ? `Edit Salesperson: ${sp.name}` : 'Create Salesperson Account', `
      <form id="spForm">
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label">Full Name <span class="req">*</span></label>
            <input type="text" id="spName" class="form-control" value="${escapeHtml(sp?.name || '')}" required />
          </div>
          <div class="form-group">
            <label class="form-label">Username <span class="req">*</span></label>
            <input type="text" id="spUsername" class="form-control" value="${escapeHtml(sp?.username || '')}" required />
          </div>
        </div>
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label">Email <span class="req">*</span></label>
            <input type="email" id="spEmail" class="form-control" value="${escapeHtml(sp?.email || '')}" required />
          </div>
          <div class="form-group">
            <label class="form-label">Phone</label>
            <input type="text" id="spPhone" class="form-control" value="${escapeHtml(sp?.phone || '')}" />
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">${isEdit ? 'Reset Password (leave blank to keep existing)' : 'Password *'}</label>
          <input type="password" id="spPassword" class="form-control" minlength="10" maxlength="200" autocomplete="new-password" ${isEdit ? '' : 'required'} />
          <div style="font-size:12px; color:var(--text-muted); margin-top:4px;">At least 10 characters, with a letter and a number.</div>
        </div>
        <div class="form-group">
          <label class="form-label">Assign to Exhibitions</label>
          <div style="padding:10px; border:1px solid var(--border-subtle); border-radius:var(--radius-sm); max-height:140px; overflow-y:auto;">
            ${exCheckboxes || '<div style="color:var(--text-muted);">No exhibitions available.</div>'}
          </div>
        </div>
        <button type="submit" id="spSubmitBtn" class="btn btn-primary btn-block">${isEdit ? 'Save Changes' : 'Create Salesperson'}</button>
      </form>
    `);

    $('spForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('spSubmitBtn');
      btn.disabled = true;
      const exIds = Array.from(document.querySelectorAll('.sp-ex-cb:checked')).map((c) => Number(c.value));
      const payload = {
        name: $('spName').value.trim(),
        username: $('spUsername').value.trim(),
        email: $('spEmail').value.trim(),
        phone: $('spPhone').value.trim(),
        password: $('spPassword').value,
        exhibition_ids: exIds,
        assigned_exhibition_id: exIds[0] || null,
      };
      try {
        if (isEdit) {
          await api(`/api/salespeople/${sp.id}`, { method: 'PUT', body: JSON.stringify(payload) });
          showToast('Salesperson updated');
        } else {
          await api('/api/salespeople', { method: 'POST', body: JSON.stringify(payload) });
          showToast('Salesperson created');
        }
        closeModal();
        loadSalespeople();
      } catch (err) {
        showToast(err.message, true);
        btn.disabled = false;
      }
    });
  }

  // 4. EXHIBITIONS
  async function loadExhibitions() {
    await preloadLookups();
    const tbody = $('exhibitionsTableBody');
    tbody.innerHTML = state.exhibitions
      .map((ex) => `
        <tr class="row-open" data-row-id="${ex.id}" tabindex="0" aria-label="Open exhibition ${escapeHtml(ex.name)}">
          <td><strong style="color:var(--text-primary);">${escapeHtml(ex.name)}</strong><div style="font-size:12px; color:var(--brand-600);">${escapeHtml(ex.code)}</div></td>
          <td>${escapeHtml(ex.venue)}<div style="font-size:12px; color:var(--text-muted);">${[ex.city, ex.country, ex.hall_stall].filter(Boolean).map(escapeHtml).join(' • ')}</div></td>
          <td class="tabular" style="font-size:12px;">${escapeHtml(ex.start_date)} to ${escapeHtml(ex.end_date)}</td>
          <td class="tabular">${Number(ex.salesperson_count || 0)} reps</td>
          <td class="tabular"><strong>${Number(ex.enquiry_count || 0)}</strong></td>
          <td><span class="badge ${ex.status === 'active' ? 'badge-green' : (ex.status === 'cancelled' ? 'badge-soft-red' : 'badge-gray')}">${escapeHtml(ex.status.toUpperCase())}</span></td>
          <td>
            <div style="display:flex; gap:6px;">
              <button type="button" class="btn btn-secondary btn-sm edit-ex-btn" data-id="${ex.id}">Edit</button>
              <button type="button" class="btn btn-outline btn-sm arch-ex-btn" data-id="${ex.id}">Archive</button>
            </div>
          </td>
        </tr>
      `)
      .join('') || '<tr><td colspan="7" class="empty-state">No exhibitions created yet.</td></tr>';

    document.querySelectorAll('.edit-ex-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const ex = state.exhibitions.find((x) => x.id === Number(b.dataset.id));
        if (ex) openExhibitionModal(ex);
      });
    });
    wireRowClicks(tbody, (id) => {
      const ex = state.exhibitions.find((x) => x.id === id);
      if (ex) openExhibitionDrawer(ex);
    });
    document.querySelectorAll('.arch-ex-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const ex = state.exhibitions.find((x) => x.id === Number(b.dataset.id));
        if (!ex) return;
        confirmAction(
          'Archive Exhibition',
          `Archive "${ex.name}"? Historical enquiries will remain preserved in reports.`,
          'Archive',
          async () => {
            await api(`/api/exhibitions/${ex.id}/archive`, { method: 'PATCH' });
            showToast('Exhibition archived');
            loadExhibitions();
          }
        );
      });
    });
  }

  $('openNewExhibitionBtn').addEventListener('click', () => openExhibitionModal(null));

  function welcomeOptionsHtml(selectedId) {
    const def = state.welcomeTemplates.find((w) => w.isDefault);
    const first = `<option value="">Default${def ? `: ${escapeHtml(def.label)}` : ' (none set yet)'}</option>`;
    return first + state.welcomeTemplates.filter((w) => !w.isDefault || Number(selectedId) === w.id)
      .map((w) => `<option value="${w.id}" ${Number(selectedId) === w.id ? 'selected' : ''}>${escapeHtml(w.label)}</option>`).join('');
  }

  function openExhibitionDrawer(ex) {
    const reps = state.salespeople.filter((sp) => (sp.exhibitions || []).some((x) => x.id === ex.id));
    const statusClass = ex.status === 'active' ? 'badge-green' : (ex.status === 'cancelled' ? 'badge-soft-red' : 'badge-gray');
    openDrawer(ex.name, `${ex.code} \u2022 ${ex.venue || ''}`, `
      <div class="detail-rows">
        <div><span>Status</span><b><span class="badge ${statusClass}">${escapeHtml(ex.status)}</span></b></div>
        <div><span>Dates</span><b class="tabular">${escapeHtml(ex.start_date)} to ${escapeHtml(ex.end_date)}</b></div>
        <div><span>Venue</span><b>${escapeHtml([ex.venue, ex.city, ex.country].filter(Boolean).join(', '))}</b></div>
        <div><span>Hall / stall</span><b>${escapeHtml(ex.hall_stall || 'Not set')}</b></div>
        <div><span>Welcome message</span><b>${escapeHtml(ex.welcome_template_label || 'Default')}</b></div>
        <div><span>Enquiries captured</span><b class="tabular">${Number(ex.enquiry_count || 0)}</b></div>
      </div>
      <div class="section-head"><span>Assigned team (${reps.length})</span></div>
      ${cellListHtml(reps, (r) => `<span class="cell-chip">${escapeHtml(r.name)}</span>`, 8) || '<div class="cell-empty">No salespeople assigned yet.</div>'}
      <div style="display:flex; gap:8px; margin-top:18px; flex-wrap:wrap;">
        <button type="button" class="btn btn-primary btn-sm" id="exDrawerEditBtn">Edit exhibition</button>
        <button type="button" class="btn btn-secondary btn-sm" id="exDrawerEnqBtn">View its enquiries</button>
      </div>
    `);
    $('exDrawerEditBtn').addEventListener('click', () => openExhibitionModal(ex));
    $('exDrawerEnqBtn').addEventListener('click', () => {
      closeDrawer();
      switchView('enquiries');
      $('enqFilterExhibition').value = String(ex.id);
      loadEnquiries();
    });
  }

  async function openExhibitionModal(ex) {
    if (!state.wtLoaded) {
      try {
        const res = await api('/api/welcome-templates');
        state.welcomeTemplates = res.templates || [];
        state.wtMeta = { metaEnabled: !!res.metaEnabled, fields: res.fields || {} };
      } catch {
        state.welcomeTemplates = [];
      }
    }
    const isEdit = !!ex;
    const assignedIds = new Set((ex?.salespeople || []).map((s) => s.id));
    const spChecks = state.salespeople
      .map((sp) => `
        <label style="display:flex; align-items:center; gap:8px; font-size:13px; margin-bottom:4px;">
          <input type="checkbox" class="ex-sp-cb" value="${sp.id}" ${assignedIds.has(sp.id) ? 'checked' : ''} style="accent-color:#B3261E;" />
          <span>${escapeHtml(sp.name)} (${escapeHtml(sp.username)})</span>
        </label>
      `)
      .join('');

    openModal(isEdit ? `Edit Exhibition: ${ex.name}` : 'Create Exhibition', `
      <form id="exForm">
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label">Exhibition Name <span class="req">*</span></label>
            <input type="text" id="exName" class="form-control" value="${escapeHtml(ex?.name || '')}" required />
          </div>
          <div class="form-group">
            <label class="form-label">Code</label>
            <input type="text" id="exCode" class="form-control" value="${escapeHtml(ex?.code || '')}" placeholder="e.g. EXPO-2026" />
          </div>
        </div>
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label">Venue <span class="req">*</span></label>
            <input type="text" id="exVenue" class="form-control" value="${escapeHtml(ex?.venue || '')}" required />
          </div>
          <div class="form-group">
            <label class="form-label">Hall / Stall</label>
            <input type="text" id="exHall" class="form-control" value="${escapeHtml(ex?.hall_stall || '')}" placeholder="e.g. Hall 4, Booth B-12" />
          </div>
        </div>
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label">City</label>
            <input type="text" id="exCity" class="form-control" value="${escapeHtml(ex?.city || '')}" />
          </div>
          <div class="form-group">
            <label class="form-label">Country</label>
            <input type="text" id="exCountry" class="form-control" value="${escapeHtml(ex?.country || 'India')}" />
          </div>
        </div>
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label">Start Date <span class="req">*</span></label>
            <input type="date" id="exStart" class="form-control" value="${escapeHtml(ex?.start_date || new Date().toISOString().slice(0, 10))}" required />
          </div>
          <div class="form-group">
            <label class="form-label">End Date <span class="req">*</span></label>
            <input type="date" id="exEnd" class="form-control" value="${escapeHtml(ex?.end_date || new Date().toISOString().slice(0, 10))}" required />
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">Status</label>
          <select id="exStatus" class="form-control">
            ${['active', 'upcoming', 'completed', 'cancelled'].map((s) => `<option value="${s}" ${ex?.status === s ? 'selected' : ''}>${s.toUpperCase()}</option>`).join('')}
          </select>
        </div>
        <div class="form-group">
          <label class="form-label" for="exWelcome">WhatsApp welcome message</label>
          <select id="exWelcome" class="form-control">${welcomeOptionsHtml(ex?.welcome_template_id)}</select>
          <p class="field-hint">Sent to this exhibition's visitors when they are saved. Manage messages in Integrations.</p>
        </div>
        <div class="form-group">
          <label class="form-label">Assign Salespeople</label>
          <div style="padding:10px; border:1px solid var(--border-subtle); border-radius:var(--radius-sm); max-height:130px; overflow-y:auto;">${spChecks}</div>
        </div>
        <button type="submit" id="exSubmitBtn" class="btn btn-primary btn-block">${isEdit ? 'Update Exhibition' : 'Create Exhibition'}</button>
      </form>
    `);

    $('exForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      if ($('exStart').value > $('exEnd').value) {
        showToast('Start date must be on or before end date', true);
        return;
      }
      const btn = $('exSubmitBtn');
      btn.disabled = true;
      const spIds = Array.from(document.querySelectorAll('.ex-sp-cb:checked')).map((c) => Number(c.value));
      const payload = {
        name: $('exName').value.trim(),
        code: $('exCode').value.trim(),
        venue: $('exVenue').value.trim(),
        hall_stall: $('exHall').value.trim(),
        city: $('exCity').value.trim(),
        country: $('exCountry').value.trim(),
        start_date: $('exStart').value,
        end_date: $('exEnd').value,
        status: $('exStatus').value,
        salesperson_ids: spIds,
        welcome_template_id: $('exWelcome').value || null,
      };
      try {
        if (isEdit) await api(`/api/exhibitions/${ex.id}`, { method: 'PUT', body: JSON.stringify(payload) });
        else await api('/api/exhibitions', { method: 'POST', body: JSON.stringify(payload) });
        showToast('Exhibition saved');
        closeModal();
        loadExhibitions();
      } catch (err) {
        showToast(err.message, true);
        btn.disabled = false;
      }
    });
  }

  // 5. PRODUCTS & CATEGORIES
  document.querySelectorAll('[data-prodtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-prodtab]').forEach((b) => b.classList.toggle('active', b === btn));
      $('prodListPane').classList.toggle('hidden', btn.dataset.prodtab !== 'list');
      $('prodCategoriesPane').classList.toggle('hidden', btn.dataset.prodtab !== 'categories');
    });
  });

  $('adminProdSearch').addEventListener('input', renderProductsTable);

  async function loadProductsAndCategories() {
    await preloadLookups();
    renderProductsTable();
    renderCategoriesTable();
  }

  function renderProductsTable() {
    const q = $('adminProdSearch').value.trim().toLowerCase();
    const list = state.products.filter((p) => !q || p.name.toLowerCase().includes(q) || (p.sku || '').toLowerCase().includes(q));

    $('productsTableBody').innerHTML = list
      .map((p) => `
        <tr class="row-open" data-row-id="${p.id}" tabindex="0" aria-label="Open product ${escapeHtml(p.name)}">
          <td><img src="${safeImgUrl(p.image_url)}" alt="" style="width:52px; height:38px; object-fit:cover; border-radius:4px; border:1px solid var(--border-subtle);" /></td>
          <td><strong style="color:var(--text-primary);">${escapeHtml(p.name)}</strong><div class="tabular" style="font-size:12px; color:var(--text-muted);">SKU: ${escapeHtml(p.sku)}</div></td>
          <td><span class="badge badge-gray">${escapeHtml(p.category_name || 'Uncategorized')}</span></td>
          <td class="tabular">₹${Number(p.unit_price || 0).toLocaleString()} / ${escapeHtml(p.unit_label || 'Unit')}</td>
          <td><span class="badge ${p.is_active ? 'badge-green' : 'badge-gray'}">${p.is_active ? 'Active' : 'Archived'}</span></td>
          <td>
            <div style="display:flex; gap:6px;">
              <button type="button" class="btn btn-secondary btn-sm edit-prod-btn" data-id="${p.id}">Edit</button>
              ${p.is_active ? `<button type="button" class="btn btn-outline btn-sm del-prod-btn" data-id="${p.id}">Remove</button>` : ''}
            </div>
          </td>
        </tr>
      `)
      .join('') || '<tr><td colspan="6" class="empty-state">No products found.</td></tr>';

    wireRowClicks($('productsTableBody'), openProductDrawer);
    document.querySelectorAll('.edit-prod-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const prod = state.products.find((x) => x.id === Number(b.dataset.id));
        if (prod) openProductModal(prod);
      });
    });

    document.querySelectorAll('.del-prod-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const prod = state.products.find((x) => x.id === Number(b.dataset.id));
        if (!prod) return;
        confirmAction(
          'Remove Product',
          `Remove "${prod.name}" from the catalog? (Products linked to existing enquiries will be archived while preserving snapshots.)`,
          'Remove',
          async () => {
            const res = await api(`/api/products/${prod.id}`, { method: 'DELETE' });
            showToast(res.message || 'Product removed');
            loadProductsAndCategories();
          }
        );
      });
    });
  }

  $('openNewProductBtn').addEventListener('click', () => openProductModal(null));

  async function openProductDrawer(id) {
    try {
      const data = await api(`/api/products/${id}`);
      const p = data.product;
      openDrawer(p.name, `${p.sku} \u2022 ${p.category_name || 'Uncategorized'}`, `
        <div style="display:flex; gap:14px; align-items:flex-start; margin-bottom:16px;">
          <img src="${safeImgUrl(p.image_url)}" alt="" style="width:120px; height:88px; object-fit:cover; border-radius:4px; border:1px solid var(--border-subtle);" />
          <div class="detail-rows" style="flex:1;">
            <div><span>Status</span><b><span class="badge ${p.is_active ? 'badge-green' : 'badge-gray'}">${p.is_active ? 'Active' : 'Archived'}</span></b></div>
            <div><span>Price</span><b class="tabular">\u20b9${Number(p.unit_price || 0).toLocaleString()} / ${escapeHtml(p.unit_label || 'Unit')}</b></div>
            <div><span>Category</span><b>${escapeHtml(p.category_name || 'Uncategorized')}</b></div>
          </div>
        </div>
        ${p.description ? `<div class="section-head"><span>Description</span></div><p style="font-size:13px; color:var(--text-secondary); margin:0 0 14px;">${escapeHtml(p.description)}</p>` : ''}
        <div class="detail-rows">
          <div><span>SKU</span><b class="tabular">${escapeHtml(p.sku)}</b></div>
          <div><span>Added</span><b class="tabular">${escapeHtml((p.created_at || '').slice(0, 16) || 'Unknown')}</b></div>
        </div>
        <div style="display:flex; gap:8px; margin-top:18px; flex-wrap:wrap;">
          <button type="button" class="btn btn-primary btn-sm" id="prodDrawerEditBtn">Edit product</button>
          ${p.is_active ? '<button type="button" class="btn btn-outline btn-sm" id="prodDrawerRemoveBtn">Remove from catalog</button>' : ''}
        </div>
      `);
      $('prodDrawerEditBtn').addEventListener('click', () => openProductModal(p));
      const removeBtn = $('prodDrawerRemoveBtn');
      if (removeBtn) {
        removeBtn.addEventListener('click', () => {
          confirmAction('Remove Product', `Remove "${p.name}" from the catalog? (Products linked to existing enquiries will be archived while preserving snapshots.)`, 'Remove', async () => {
            const res = await api(`/api/products/${p.id}`, { method: 'DELETE' });
            showToast(res.message || 'Product removed');
            closeDrawer();
            loadProductsAndCategories();
          });
        });
      }
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function openProductModal(prod) {
    const isEdit = !!prod;
    const catOpts = ['<option value="">-- Select Category --</option>']
      .concat(state.categories.map((c) => `<option value="${c.id}" ${prod?.category_id === c.id ? 'selected' : ''}>${escapeHtml(c.name)}</option>`))
      .join('');

    openModal(isEdit ? `Edit Product: ${prod.name}` : 'Add New Product', `
      <form id="prodForm">
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label">Product Name <span class="req">*</span></label>
            <input type="text" id="pName" class="form-control" value="${escapeHtml(prod?.name || '')}" required />
          </div>
          <div class="form-group">
            <label class="form-label">SKU Code</label>
            <input type="text" id="pSku" class="form-control" value="${escapeHtml(prod?.sku || '')}" placeholder="Auto-generated if blank" />
          </div>
        </div>
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label">Category</label>
            <select id="pCat" class="form-control">${catOpts}</select>
          </div>
          <div class="form-group">
            <label class="form-label">Price &amp; Unit</label>
            <div style="display:flex; gap:6px;">
              <input type="number" step="0.01" min="0" id="pPrice" class="form-control" value="${prod?.unit_price ?? 0}" />
              <input type="text" id="pUnit" class="form-control" value="${escapeHtml(prod?.unit_label || 'Unit')}" style="max-width:90px;" />
            </div>
          </div>
        </div>
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label" for="pHsn">HSN code</label>
            <input type="text" id="pHsn" class="form-control" inputmode="numeric" maxlength="8" placeholder="e.g. 8413" value="${escapeHtml(prod?.hsn_code || '')}" />
          </div>
          <div class="form-group">
            <label class="form-label" for="pGst">GST %</label>
            <select id="pGst" class="form-control">${[0, 0.25, 3, 5, 12, 18, 28, 40].map((r) => `<option value="${r}" ${Number(prod?.gst_rate ?? 18) === r ? 'selected' : ''}>${r}%</option>`).join('')}</select>
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">Description</label>
          <textarea id="pDesc" class="form-control" rows="2">${escapeHtml(prod?.description || '')}</textarea>
        </div>
        <div class="form-group">
          <label class="form-label">Upload Product Image (JPG, PNG, WEBP)</label>
          <input type="file" id="pImageFile" accept="image/jpeg,image/png,image/webp,image/gif" class="form-control" />
          <img id="pImagePreview" src="${prod?.image_url ? safeImgUrl(prod.image_url) : ''}" class="${prod?.image_url ? '' : 'hidden'}" style="margin-top:8px; height:64px; border-radius:6px; border:1px solid var(--border-subtle);" alt="Preview" />
        </div>
        <div class="form-group">
          <label style="display:flex; align-items:center; gap:8px; font-size:13px;">
            <input type="checkbox" id="pActive" ${prod ? (prod.is_active ? 'checked' : '') : 'checked'} style="accent-color:#B3261E;" />
            <span>Active in Salesperson Catalog</span>
          </label>
        </div>
        <button type="submit" id="prodSubmitBtn" class="btn btn-primary btn-block">${isEdit ? 'Save Product' : 'Add Product to Catalog'}</button>
      </form>
    `);

    $('pImageFile').addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => {
        $('pImagePreview').src = reader.result;
        $('pImagePreview').classList.remove('hidden');
      };
      reader.readAsDataURL(f);
    });

    $('prodForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('prodSubmitBtn');
      btn.disabled = true;
      const fd = new FormData();
      fd.append('name', $('pName').value.trim());
      fd.append('sku', $('pSku').value.trim());
      fd.append('category_id', $('pCat').value);
      fd.append('unit_price', $('pPrice').value);
      fd.append('unit_label', $('pUnit').value.trim() || 'Unit');
      fd.append('hsn_code', $('pHsn').value.trim());
      fd.append('gst_rate', $('pGst').value);
      fd.append('description', $('pDesc').value.trim());
      fd.append('is_active', $('pActive').checked ? '1' : '0');
      const file = $('pImageFile').files?.[0];
      if (file) fd.append('image', file);

      try {
        if (isEdit) await api(`/api/products/${prod.id}`, { method: 'PUT', body: fd });
        else await api('/api/products', { method: 'POST', body: fd });
        showToast('Product saved');
        closeModal();
        loadProductsAndCategories();
      } catch (err) {
        showToast(err.message, true);
        btn.disabled = false;
      }
    });
  }

  function renderCategoriesTable() {
    $('categoriesTableBody').innerHTML = state.categories
      .map((c) => `
        <tr>
          <td><strong style="color:var(--text-primary);">${escapeHtml(c.name)}</strong></td>
          <td>${escapeHtml(c.description || '-')}</td>
          <td class="tabular">${Number(c.product_count || 0)}</td>
          <td>
            <button type="button" class="btn btn-secondary btn-sm edit-cat-btn" data-id="${c.id}">Edit</button>
            <button type="button" class="btn btn-outline btn-sm del-cat-btn" data-id="${c.id}">Delete</button>
          </td>
        </tr>
      `)
      .join('');

    document.querySelectorAll('.edit-cat-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const c = state.categories.find((x) => x.id === Number(b.dataset.id));
        if (c) openCategoryModal(c);
      });
    });

    document.querySelectorAll('.del-cat-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const c = state.categories.find((x) => x.id === Number(b.dataset.id));
        if (!c) return;
        confirmAction(
          'Delete Category',
          `Delete category "${c.name}"? Products in this category will become uncategorized.`,
          'Delete',
          async () => {
            await api(`/api/categories/${c.id}`, { method: 'DELETE' });
            showToast('Category deleted');
            loadProductsAndCategories();
          }
        );
      });
    });
  }

  $('openNewCategoryBtn').addEventListener('click', () => openCategoryModal(null));

  function openCategoryModal(cat) {
    const isEdit = !!cat;
    openModal(isEdit ? 'Edit Category' : 'Add Product Category', `
      <form id="catForm">
        <div class="form-group">
          <label class="form-label">Category Name <span class="req">*</span></label>
          <input type="text" id="catName" class="form-control" value="${escapeHtml(cat?.name || '')}" required />
        </div>
        <div class="form-group">
          <label class="form-label">Description</label>
          <textarea id="catDesc" class="form-control" rows="2">${escapeHtml(cat?.description || '')}</textarea>
        </div>
        <button type="submit" id="catSubmitBtn" class="btn btn-primary btn-block">Save Category</button>
      </form>
    `);

    $('catForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('catSubmitBtn');
      btn.disabled = true;
      const payload = { name: $('catName').value.trim(), description: $('catDesc').value.trim() };
      try {
        if (isEdit) await api(`/api/categories/${cat.id}`, { method: 'PUT', body: JSON.stringify(payload) });
        else await api('/api/categories', { method: 'POST', body: JSON.stringify(payload) });
        showToast('Category saved');
        closeModal();
        loadProductsAndCategories();
      } catch (err) {
        showToast(err.message, true);
        btn.disabled = false;
      }
    });
  }

  // 6. CHATWOOT: enquiry panel, embedded inbox and integration settings
  function chatwootPanelHtml(cw) {
    const c = cw || { status: 'not_synced' };
    const notes = {
      welcome_sent: 'The visitor is a Chatwoot contact and the WhatsApp welcome went out. Replies arrive in the inbox.',
      contact_synced: 'The visitor is a Chatwoot contact. No welcome message was sent for this visitor.',
      welcome_failed: 'The visitor is a Chatwoot contact, but the WhatsApp welcome did not go out.',
      failed: 'This visitor could not be added to Chatwoot.',
      pending: 'Adding this visitor to Chatwoot…',
      not_connected: 'Chatwoot was not connected when this visitor was saved.',
      not_synced: 'This visitor has not been added to Chatwoot yet.',
    };
    const isError = ['failed', 'welcome_failed'].includes(c.status);
    const detail = c.error ? `<div class="cw-panel-note${isError ? ' is-error' : ''}">${escapeHtml(c.error)}</div>` : '';
    const canWelcome = !c.conversationId;
    const retryLabel = c.status === 'welcome_failed' ? 'Retry welcome' : (c.contactId ? 'Update contact' : 'Add to Chatwoot');
    return `
      <div class="cw-panel">
        <div class="cw-panel-head">
          <span class="cw-mark" aria-hidden="true"></span>
          <span class="cw-panel-title">Chatwoot</span>
          ${cwBadgeHtml(c.status)}
        </div>
        <div class="cw-panel-note">${escapeHtml(notes[c.status] || notes.not_synced)}</div>
        ${detail}
        <div class="toolbar-group">
          ${c.conversationUrl ? '<button type="button" class="btn btn-primary btn-sm" id="cwOpenChatBtn">Open chat</button>' : ''}
          ${c.contactUrl ? '<button type="button" class="btn btn-secondary btn-sm" id="cwOpenContactBtn">Open contact</button>' : ''}
          <button type="button" class="btn btn-secondary btn-sm" id="cwRetryBtn" data-welcome="${canWelcome && c.status === 'welcome_failed' ? '1' : '0'}">${retryLabel}</button>
          ${canWelcome && c.contactId && c.status !== 'welcome_failed' ? '<button type="button" class="btn btn-ghost btn-sm" id="cwSendWelcomeBtn">Send welcome</button>' : ''}
        </div>
      </div>
    `;
  }

  function wireChatwootPanel(e, id) {
    const c = e.chatwoot || {};
    if ($('cwOpenChatBtn')) $('cwOpenChatBtn').addEventListener('click', () => { closeDrawer(); openInInbox(c.conversationUrl); });
    if ($('cwOpenContactBtn')) $('cwOpenContactBtn').addEventListener('click', () => { closeDrawer(); openInInbox(c.contactUrl); });
    const runSync = async (btn, sendWelcome) => {
      btn.disabled = true;
      const label = btn.textContent;
      btn.textContent = 'Working…';
      try {
        const res = await api(`/api/chatwoot/enquiries/${id}/sync`, { method: 'POST', body: JSON.stringify({ sendWelcome }) });
        const st = res.chatwoot ? res.chatwoot.status : '';
        if (st === 'failed' || st === 'welcome_failed') showToast(res.chatwoot.error || 'Chatwoot did not accept it', true);
        else showToast(st === 'welcome_sent' ? 'Welcome message sent' : 'Chatwoot contact updated');
        openEnquiryDrawer(id);
        if (state.currentView === 'enquiries') loadEnquiries();
      } catch (err) {
        showToast(err.message, true);
        btn.disabled = false;
        btn.textContent = label;
      }
    };
    if ($('cwRetryBtn')) $('cwRetryBtn').addEventListener('click', (ev) => runSync(ev.currentTarget, ev.currentTarget.dataset.welcome === '1'));
    if ($('cwSendWelcomeBtn')) {
      $('cwSendWelcomeBtn').addEventListener('click', (ev) => {
        const btn = ev.currentTarget;
        confirmAction('Send the WhatsApp welcome?', `Chatwoot will send the welcome template to ${e.contact_name || 'this visitor'} on WhatsApp now.`, 'Send', () => runSync(btn, true));
      });
    }
  }

  async function chatwootStatus(force = false) {
    if (!state.cw || force) state.cw = await api('/api/chatwoot/status');
    return state.cw;
  }

  async function refreshChatwootBadge() {
    try {
      const st = await chatwootStatus(true);
      $('navInboxDot').classList.toggle('hidden', Boolean(st.connected && st.reachable));
    } catch {
      $('navInboxDot').classList.remove('hidden');
    }
  }

  function showInboxEmpty(title, text) {
    $('inboxEmptyTitle').textContent = title;
    $('inboxEmptyText').textContent = text;
    $('inboxEmpty').classList.remove('hidden');
    $('chatwootFrame').classList.add('hidden');
  }

  // The iframe signs in once with a one-time link, then stays put across view switches so a
  // half-written reply is never lost. Later links (a contact, a chat) navigate the same frame.
  async function loadInbox(force = false) {
    let st;
    try {
      st = await chatwootStatus(true);
    } catch (err) {
      showInboxEmpty('Could not check Chatwoot', err.message);
      return;
    }
    $('navInboxDot').classList.toggle('hidden', Boolean(st.connected && st.reachable));
    if (!st.configured) {
      $('inboxStatusText').textContent = 'Not set up';
      showInboxEmpty('Chatwoot is not set up', 'Add CHATWOOT_URL and CHATWOOT_PLATFORM_TOKEN to the server settings, restart LISCO, then connect it under Integrations.');
      return;
    }
    if (!st.connected) {
      $('inboxStatusText').textContent = 'Not connected';
      showInboxEmpty('Chatwoot is not connected', 'Connect it under Integrations. LISCO then signs you in here automatically.');
      return;
    }
    if (!st.reachable) {
      $('inboxStatusText').textContent = 'Unreachable';
      showInboxEmpty('Chatwoot is not answering', st.error || 'Check that the Chatwoot server is running.');
      return;
    }
    $('inboxEmpty').classList.add('hidden');
    $('chatwootFrame').classList.remove('hidden');
    $('inboxStatusText').textContent = `${state.user ? state.user.name : 'You'} · Chatwoot ${st.version || ''}`.trim();
    if (state.cwFrameReady && !force) {
      if (state.cwPendingUrl) navigateInbox(state.cwPendingUrl);
      return;
    }
    try {
      const link = await api('/api/chatwoot/sso');
      state.cwFrameReady = false;
      const frame = $('chatwootFrame');
      frame.onload = () => {
        // The sign-in page finishes in the browser; give it a moment before following a pending link.
        state.cwFrameReady = true;
        if (state.cwPendingUrl) setTimeout(() => navigateInbox(state.cwPendingUrl), 1800);
      };
      frame.src = link.url;
    } catch (err) {
      showInboxEmpty('Could not sign in to Chatwoot', err.message);
    }
  }

  function navigateInbox(url) {
    state.cwPendingUrl = '';
    if (url) $('chatwootFrame').src = url;
  }

  function openInInbox(url) {
    state.cwPendingUrl = url || '';
    switchView('inbox');
  }

  $('inboxReloadBtn').addEventListener('click', () => loadInbox(true));
  $('inboxOpenTabBtn').addEventListener('click', async () => {
    // Opened before the request so pop-up blockers allow it.
    const tab = window.open('about:blank', '_blank');
    try {
      const link = await api('/api/chatwoot/sso');
      if (tab) tab.location.href = link.url;
      else window.location.href = link.url;
    } catch (err) {
      if (tab) tab.close();
      showToast(err.message, true);
    }
  });

  // Integrations
  async function loadIntegrations() {
    let st;
    try {
      st = await chatwootStatus(true);
    } catch (err) {
      showToast(err.message, true);
      return;
    }
    renderChatwootStatus(st);
    $('setCompanyName').value = st.companyName || '';
    $('cwAutoSend').value = st.welcome && st.welcome.autoSend ? 'true' : 'false';
    state.cwInboxes = [];
    if (st.connected && st.reachable) {
      try {
        const res = await api('/api/chatwoot/inboxes');
        state.cwInboxes = res.inboxes || [];
      } catch (err) {
        showToast(err.message, true);
      }
    }
    renderInboxOptions(st.welcome || {});
    renderChatwootUsers(st.users || []);
    await loadWelcomeTemplates();
  }

  function renderChatwootStatus(st) {
    const badge = $('cwStatusBadge');
    let label = 'Not set up';
    let cls = 'badge-gray';
    if (st.configured && !st.reachable) { label = 'Unreachable'; cls = 'badge-soft-red'; }
    else if (st.configured && !st.connected) { label = 'Not connected'; cls = 'badge-amber'; }
    else if (st.connected) { label = 'Connected'; cls = 'badge-green'; }
    badge.className = `badge ${cls}`;
    badge.textContent = label;
    const rows = [
      ['Address', st.baseUrl || 'Not set (CHATWOOT_URL)'],
      ['Version', st.version || '—'],
      ['Account', st.accountId ? `#${st.accountId}` : 'Not created yet'],
      ['Connected', st.connectedAt ? new Date(st.connectedAt).toLocaleString() : 'Never'],
    ];
    if (st.error) rows.push(['Problem', st.error]);
    $('cwStatusList').innerHTML = rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('');
    $('cwConnectBtn').textContent = st.connected ? 'Reconnect' : 'Connect';
    $('cwConnectBtn').disabled = !st.configured || !st.reachable;
    $('cwSyncUsersBtn').disabled = !st.connected;
    $('cwSyncAllBtn').disabled = !st.connected;
  }

  function renderInboxOptions(welcome) {
    const inboxSel = $('cwInboxSelect');
    const wa = state.cwInboxes.filter((i) => i.isWhatsApp);
    if (!state.cwInboxes.length) {
      inboxSel.innerHTML = '<option value="">Connect Chatwoot first</option>';
    } else if (!wa.length) {
      inboxSel.innerHTML = '<option value="">No WhatsApp inbox yet: add one in Chatwoot (Settings → Inboxes)</option>';
    } else {
      inboxSel.innerHTML = '<option value="">Choose an inbox</option>' + wa.map((i) => `<option value="${i.id}">${escapeHtml(i.name)}${i.phoneNumber ? ` (${escapeHtml(i.phoneNumber)})` : ''}</option>`).join('');
      if (welcome.inboxId) inboxSel.value = String(welcome.inboxId);
    }
  }

  function selectedInbox() {
    return state.cwInboxes.find((i) => String(i.id) === $('cwInboxSelect').value) || null;
  }

  function renderChatwootUsers(users) {
    const roleLabel = (u) => (u.role === 'admin' ? 'Administrator' : 'Agent');
    $('cwUsersTableBody').innerHTML = users.map((u) => `
      <tr>
        <td><strong>${escapeHtml(u.name)}</strong><div class="cell-empty">${escapeHtml(u.email)}</div></td>
        <td>${u.role === 'admin' ? 'Admin' : 'Salesperson'}</td>
        <td>${u.chatwoot_user_id ? roleLabel(u) : '—'}</td>
        <td>${!u.is_active ? '<span class="badge badge-gray">Inactive in LISCO</span>' : (u.chatwoot_user_id ? '<span class="badge badge-green">Linked</span>' : '<span class="badge badge-amber">Not linked yet</span>')}</td>
      </tr>
    `).join('') || '<tr><td colspan="4" class="empty-state">Connect Chatwoot to create logins.</td></tr>';
  }


  $('cwConnectBtn').addEventListener('click', async () => {
    const btn = $('cwConnectBtn');
    btn.disabled = true;
    btn.textContent = 'Connecting…';
    try {
      const res = await api('/api/chatwoot/connect', { method: 'POST' });
      const failed = (res.users || []).filter((u) => !u.ok);
      showToast(failed.length ? `Connected, but ${failed.length} login(s) failed: ${failed[0].error}` : 'Chatwoot connected. Everyone can now use the inbox.', failed.length > 0);
      state.cwFrameReady = false;
      await loadIntegrations();
      refreshChatwootBadge();
    } catch (err) {
      showToast(err.message, true);
      await loadIntegrations();
    }
  });

  $('cwSyncUsersBtn').addEventListener('click', async () => {
    const btn = $('cwSyncUsersBtn');
    btn.disabled = true;
    try {
      const res = await api('/api/chatwoot/sync-users', { method: 'POST' });
      const failed = (res.users || []).filter((u) => !u.ok);
      showToast(failed.length ? `${failed.length} login(s) failed: ${failed[0].error}` : 'Logins are up to date', failed.length > 0);
      await loadIntegrations();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  $('cwSyncAllBtn').addEventListener('click', () => {
    confirmAction('Add missing visitors to Chatwoot?', 'Every enquiry that is not in Chatwoot yet becomes a contact. No WhatsApp messages are sent.', 'Add contacts', async () => {
      const btn = $('cwSyncAllBtn');
      btn.disabled = true;
      btn.textContent = 'Adding…';
      try {
        const res = await api('/api/chatwoot/enquiries/sync-all', { method: 'POST' });
        showToast(`${res.synced} of ${res.total} visitors added${res.failed ? `, ${res.failed} failed` : ''}`, res.failed > 0);
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Add missing visitors';
      }
    });
  });

  $('cwSettingsForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('cwSaveSettingsBtn');
    btn.disabled = true;
    try {
      const body = {
        companyName: $('setCompanyName').value.trim(),
        autoSend: $('cwAutoSend').value === 'true',
      };
      if (state.cwInboxes.length) {
        body.inboxId = $('cwInboxSelect').value || null;
      }
      const st = await api('/api/chatwoot/settings', { method: 'PUT', body: JSON.stringify(body) });
      state.cw = st;
      $('companyBrandLabel').textContent = st.companyName || 'Exhibition portal';
      showToast('Saved');
      renderWelcomeTemplates();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  // Welcome-message library: each entry is a Meta template plus what fills its placeholders.
  state.welcomeTemplates = [];
  state.wtMeta = { metaEnabled: false, fields: {} };

  async function loadWelcomeTemplates() {
    try {
      const res = await api('/api/welcome-templates');
      state.welcomeTemplates = res.templates || [];
      state.wtMeta = { metaEnabled: !!res.metaEnabled, fields: res.fields || {} };
      state.wtLoaded = true;
    } catch (err) {
      state.welcomeTemplates = [];
      showToast(err.message, true);
    }
    renderWelcomeTemplates();
  }

  function welcomeInbox() {
    return selectedInbox() || state.cwInboxes.find((i) => i.isWhatsApp) || null;
  }

  function metaTemplateFor(entry) {
    const inbox = welcomeInbox();
    if (!inbox) return null;
    return inbox.templates.find((t) => t.name === entry.templateName && String(t.language).toLowerCase() === String(entry.language).toLowerCase()) || null;
  }

  function metaStatusBadge(t) {
    if (!t) return '<span class="badge badge-gray">Not found yet</span>';
    const st = String(t.status || '').toLowerCase();
    if (st === 'approved') return '<span class="badge badge-green">Approved</span>';
    if (st === 'rejected') return '<span class="badge badge-soft-red">Rejected</span>';
    return `<span class="badge badge-amber">${escapeHtml(st ? st[0].toUpperCase() + st.slice(1) : 'Pending')}</span>`;
  }

  function renderWelcomeTemplates() {
    const body = $('wtTableBody');
    if (!body) return;
    body.innerHTML = state.welcomeTemplates.map((w) => {
      const t = metaTemplateFor(w);
      return `
        <tr>
          <td><strong>${escapeHtml(w.label)}</strong>${w.isDefault ? ' <span class="badge badge-blue">Default</span>' : ''}</td>
          <td><code>${escapeHtml(w.templateName)}</code><div class="cell-empty">${escapeHtml(w.language)}</div></td>
          <td>${metaStatusBadge(t)}</td>
          <td class="tabular">${w.isDefault ? 'All other exhibitions' : `${w.exhibitionCount} exhibition${w.exhibitionCount === 1 ? '' : 's'}`}</td>
          <td>
            <div style="display:flex; gap:6px; justify-content:flex-end;">
              ${w.isDefault ? '' : `<button type="button" class="btn btn-ghost btn-sm wt-default-btn" data-id="${w.id}">Make default</button>`}
              <button type="button" class="btn btn-secondary btn-sm wt-edit-btn" data-id="${w.id}">Edit</button>
              <button type="button" class="btn btn-outline btn-sm wt-del-btn" data-id="${w.id}">Remove</button>
            </div>
          </td>
        </tr>`;
    }).join('') || '<tr><td colspan="5" class="empty-state">No welcome messages yet. Click "Add welcome message".</td></tr>';

    body.querySelectorAll('.wt-edit-btn').forEach((b) => b.addEventListener('click', () => {
      const w = state.welcomeTemplates.find((x) => x.id === Number(b.dataset.id));
      if (w) openWelcomeTemplateModal(w);
    }));
    body.querySelectorAll('.wt-default-btn').forEach((b) => b.addEventListener('click', async () => {
      try {
        const res = await api(`/api/welcome-templates/${b.dataset.id}`, { method: 'PUT', body: JSON.stringify({ isDefault: true }) });
        state.welcomeTemplates = res.templates || [];
        renderWelcomeTemplates();
        showToast('Default welcome message changed');
      } catch (err) {
        showToast(err.message, true);
      }
    }));
    body.querySelectorAll('.wt-del-btn').forEach((b) => b.addEventListener('click', () => {
      const w = state.welcomeTemplates.find((x) => x.id === Number(b.dataset.id));
      if (!w) return;
      const note = w.exhibitionCount ? ` ${w.exhibitionCount} exhibition(s) using it will use the default instead.` : '';
      confirmAction('Remove welcome message?', `"${w.label}" is removed from LISCO. The template stays at Meta.${note}`, 'Remove', async () => {
        try {
          const res = await api(`/api/welcome-templates/${w.id}`, { method: 'DELETE' });
          state.welcomeTemplates = res.templates || [];
          renderWelcomeTemplates();
          showToast('Welcome message removed');
        } catch (err) {
          showToast(err.message, true);
        }
      });
    }));
  }

  function fieldOptions(selected) {
    return Object.entries(state.wtMeta.fields).map(([k, v]) => `<option value="${k}" ${k === selected ? 'selected' : ''}>${escapeHtml(v)}</option>`).join('');
  }

  // Sample values for the WhatsApp-style preview.
  const WT_SAMPLE = {
    customer_name: 'Ravi Kumar', company_name: 'Your company', visitor_company: 'Kumar Engineering',
    exhibition_name: 'IND-TECH Expo 2026', salesperson_name: 'Rahul Sharma', enquiry_code: 'ENQ-2026-0001', products: 'Hydraulic pumps',
  };

  function openWelcomeTemplateModal(entry) {
    const isEdit = !!entry;
    const inbox = welcomeInbox();
    const canWrite = state.wtMeta.metaEnabled && !isEdit;
    const order = { approved: 0, pending: 1 };
    const templates = inbox ? [...inbox.templates].sort((a, b) => (order[String(a.status).toLowerCase()] ?? 2) - (order[String(b.status).toLowerCase()] ?? 2)) : [];
    const fieldButtons = Object.entries(state.wtMeta.fields).map(([k, v]) => `<button type="button" class="btn btn-ghost btn-sm wt-insert" data-field="${k}">+ ${escapeHtml(v)}</button>`).join('');

    openModal(isEdit ? `Edit welcome message: ${entry.label}` : 'Add welcome message', `
      <form id="wtForm">
        <div class="form-group">
          <label class="form-label" for="wtLabel">Name in LISCO <span class="req">*</span></label>
          <input type="text" id="wtLabel" class="form-control" maxlength="120" required value="${escapeHtml(entry?.label || '')}" placeholder="e.g. Pharma expo welcome" />
        </div>
        ${canWrite ? `
        <div class="chip-row" style="margin-bottom:14px;">
          <button type="button" class="filter-chip active" data-wtmode="existing">Use a template from Meta</button>
          <button type="button" class="filter-chip" data-wtmode="new">Write a new one</button>
        </div>` : ''}
        <div id="wtExisting">
          <div class="form-group">
            <label class="form-label" for="wtTemplate">Meta template <span class="req">*</span></label>
            <select id="wtTemplate" class="form-control">
              ${inbox ? '<option value="">Choose a template</option>' + templates.map((t) => {
                const st = String(t.status || '').toLowerCase();
                return `<option value="${escapeHtml(`${t.name}|${t.language}`)}">${escapeHtml(t.name)} · ${escapeHtml(t.language)}${st === 'approved' ? '' : ` (${escapeHtml(st || 'not approved')})`}</option>`;
              }).join('') : '<option value="">Choose the WhatsApp inbox above first</option>'}
            </select>
            ${state.wtMeta.metaEnabled ? '' : '<p class="field-hint">Templates are created at Meta (WhatsApp Manager → Message templates). After creating one, click "Refresh from Meta". To write them here instead, set META_ACCESS_TOKEN and META_WABA_ID in .env.</p>'}
          </div>
          <div id="wtPreview" class="template-preview hidden"></div>
          <div id="wtParamsWrap" class="hidden">
            <div class="form-label">Fill the placeholders with</div>
            <div id="wtParamsList" class="params-list"></div>
          </div>
        </div>
        ${canWrite ? `
        <div id="wtNew" class="hidden">
          <div class="form-group">
            <label class="form-label" for="wtBody">Message <span class="req">*</span></label>
            <textarea id="wtBody" class="form-control" rows="6" maxlength="1024" placeholder="Hello {{customer_name}}, thank you for visiting {{company_name}} at {{exhibition_name}}. Our team will contact you shortly."></textarea>
            <div style="display:flex; flex-wrap:wrap; gap:4px; margin-top:6px;">${fieldButtons}</div>
            <p class="field-hint">Placeholders are filled with each visitor's details. Meta does not accept a message that starts or ends with a placeholder.</p>
          </div>
          <div class="grid-2">
            <div class="form-group">
              <label class="form-label" for="wtCategory">Category</label>
              <select id="wtCategory" class="form-control">
                <option value="UTILITY">Utility (confirms their visit)</option>
                <option value="MARKETING">Marketing (offers, promotions)</option>
              </select>
            </div>
            <div class="form-group">
              <label class="form-label" for="wtLanguage">Language</label>
              <select id="wtLanguage" class="form-control">
                <option value="en">English</option><option value="en_US">English (US)</option><option value="hi">Hindi</option><option value="gu">Gujarati</option><option value="mr">Marathi</option>
              </select>
            </div>
          </div>
          <div class="form-label">Preview</div>
          <div id="wtNewPreview" class="template-preview">Type a message to see it here.</div>
          <p class="field-hint">Meta reviews new templates, usually within minutes. Visitors get it once it is approved.</p>
        </div>` : ''}
        <label style="display:flex; align-items:center; gap:8px; font-size:13px; margin:4px 0 16px;">
          <input type="checkbox" id="wtDefault" ${entry?.isDefault ? 'checked disabled' : ''} style="accent-color:#B3261E;" />
          <span>Default: used for every exhibition that has not chosen another</span>
        </label>
        <button type="submit" id="wtSubmitBtn" class="btn btn-primary btn-block">${isEdit ? 'Save' : 'Add welcome message'}</button>
      </form>
    `);

    let mode = 'existing';
    const chosenTemplate = () => {
      const v = $('wtTemplate').value;
      if (!v || !inbox) return null;
      const [name, language] = v.split('|');
      return inbox.templates.find((t) => t.name === name && t.language === language) || null;
    };
    const renderParams = (saved) => {
      const t = chosenTemplate();
      if (!t) {
        $('wtPreview').classList.add('hidden');
        $('wtParamsWrap').classList.add('hidden');
        return;
      }
      $('wtPreview').textContent = t.body || '(This template has no text body.)';
      $('wtPreview').classList.remove('hidden');
      const defaults = ['customer_name', 'company_name', 'exhibition_name'];
      $('wtParamsList').innerHTML = Array.from({ length: t.variableCount }, (_, i) => `
        <label class="param-row"><code>{{${i + 1}}}</code><select class="form-control">${fieldOptions((saved && saved[i]) || defaults[i] || 'customer_name')}</select></label>`).join('');
      $('wtParamsWrap').classList.toggle('hidden', t.variableCount === 0);
    };

    if (entry) {
      $('wtTemplate').value = `${entry.templateName}|${entry.language}`;
      if (!$('wtTemplate').value) {
        // The template is no longer in the inbox (removed at Meta, or not synced yet): keep it selectable.
        $('wtTemplate').insertAdjacentHTML('beforeend', `<option value="${escapeHtml(`${entry.templateName}|${entry.language}`)}">${escapeHtml(entry.templateName)} · ${escapeHtml(entry.language)} (not found at Meta)</option>`);
        $('wtTemplate').value = `${entry.templateName}|${entry.language}`;
      }
    }
    renderParams(entry ? entry.params : null);
    $('wtTemplate').addEventListener('change', () => renderParams(null));

    if (canWrite) {
      document.querySelectorAll('[data-wtmode]').forEach((chip) => chip.addEventListener('click', () => {
        mode = chip.dataset.wtmode;
        document.querySelectorAll('[data-wtmode]').forEach((c) => c.classList.toggle('active', c === chip));
        $('wtExisting').classList.toggle('hidden', mode !== 'existing');
        $('wtNew').classList.toggle('hidden', mode !== 'new');
      }));
      const renderNewPreview = () => {
        const v = $('wtBody').value;
        $('wtNewPreview').textContent = v
          ? v.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (m, f) => WT_SAMPLE[f] || m)
          : 'Type a message to see it here.';
      };
      $('wtBody').addEventListener('input', renderNewPreview);
      document.querySelectorAll('.wt-insert').forEach((b) => b.addEventListener('click', () => {
        const ta = $('wtBody');
        const token = `{{${b.dataset.field}}}`;
        const start = ta.selectionStart ?? ta.value.length;
        ta.value = ta.value.slice(0, start) + token + ta.value.slice(ta.selectionEnd ?? start);
        ta.focus();
        ta.selectionStart = ta.selectionEnd = start + token.length;
        renderNewPreview();
      }));
    }

    $('wtForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = $('wtSubmitBtn');
      const label = $('wtLabel').value.trim();
      const isDefault = $('wtDefault').checked;
      let url = '/api/welcome-templates';
      let method = 'POST';
      let payload;
      if (mode === 'new') {
        payload = { label, body: $('wtBody').value.trim(), category: $('wtCategory').value, language: $('wtLanguage').value, isDefault };
        url = '/api/welcome-templates/meta';
      } else {
        const t = chosenTemplate();
        const v = $('wtTemplate').value;
        if (!v) { showToast('Choose a Meta template', true); return; }
        const [name, language] = v.split('|');
        payload = { label, templateName: name, language, params: Array.from($('wtParamsList').querySelectorAll('select')).map((s) => s.value), isDefault };
        if (isEdit) { url = `/api/welcome-templates/${entry.id}`; method = 'PUT'; }
        if (t && String(t.status || '').toLowerCase() !== 'approved') payload.warn = true;
      }
      btn.disabled = true;
      btn.textContent = mode === 'new' ? 'Sending to Meta…' : 'Saving…';
      try {
        const warn = payload.warn;
        delete payload.warn;
        const res = await api(url, { method, body: JSON.stringify(payload) });
        state.welcomeTemplates = res.templates || [];
        closeModal();
        if (mode === 'new') {
          showToast('Sent to Meta for approval. Click "Refresh from Meta" in a few minutes to see its status.');
          await reloadInboxTemplates();
        } else {
          showToast(warn ? 'Saved. Meta has not approved this template yet, so visitors will not get it until it is.' : 'Saved', warn);
        }
        renderWelcomeTemplates();
      } catch (err) {
        showToast(err.message, true);
        btn.disabled = false;
        btn.textContent = isEdit ? 'Save' : 'Add welcome message';
      }
    });
  }

  async function reloadInboxTemplates() {
    try {
      const res = await api('/api/chatwoot/inboxes');
      state.cwInboxes = res.inboxes || [];
    } catch {
      // keep the old list
    }
  }

  $('wtAddBtn').addEventListener('click', () => openWelcomeTemplateModal(null));
  $('wtRefreshBtn').addEventListener('click', async () => {
    const btn = $('wtRefreshBtn');
    btn.disabled = true;
    btn.textContent = 'Refreshing…';
    try {
      await api('/api/welcome-templates/refresh', { method: 'POST' });
      // Chatwoot fetches from Meta in the background; give it a moment.
      await new Promise((r) => setTimeout(r, 2500));
      await reloadInboxTemplates();
      renderWelcomeTemplates();
      showToast('Templates refreshed from Meta');
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Refresh from Meta';
    }
  });

  // 7. REPORTS & ANALYTICS
  async function loadReports() {
    if (rangeIsInverted('repDateFrom', 'repDateTo')) return;
    const params = new URLSearchParams();
    if ($('repExhibitionFilter').value) params.set('exhibitionId', $('repExhibitionFilter').value);
    if ($('repDateFrom').value) params.set('dateFrom', $('repDateFrom').value);
    if ($('repDateTo').value) params.set('dateTo', $('repDateTo').value);
    const qs = params.toString();

    const data = await api(`/api/reports/analytics${qs ? '?' + qs : ''}`);

    $('repSalesTableBody').innerHTML = (data.bySalesperson || [])
      .map((r) => `<tr><td><strong>${escapeHtml(r.name)}</strong></td><td class="tabular"><strong>${Number(r.enquiry_count)}</strong></td><td class="tabular">${Number(r.qr_count || 0)}</td><td class="tabular">${Number(r.ocr_count || 0)}</td><td class="tabular">${Number(r.manual_count || 0)}</td></tr>`)
      .join('');

    $('repExTableBody').innerHTML = (data.byExhibition || [])
      .map((r) => `<tr><td><strong>${escapeHtml(r.name)}</strong></td><td>${escapeHtml(r.city)}</td><td class="tabular">${Number(r.active_reps || 0)}</td><td class="tabular"><strong>${Number(r.enquiry_count)}</strong></td></tr>`)
      .join('');

    $('repProdTableBody').innerHTML = (data.byProduct || [])
      .map((r) => `<tr><td><strong>${escapeHtml(r.name)}</strong></td><td>${escapeHtml(r.category_name)}</td><td class="tabular"><strong>${Number(r.enquiry_count)}</strong></td><td class="tabular">${Number(r.total_quantity)}</td></tr>`)
      .join('');

    const fu = data.followupSummary || { total: 0, pending: 0, completed: 0 };
    $('repFollowupSummary').innerHTML = `<strong>Follow-ups:</strong> Total ${fu.total} &bull; Pending ${fu.pending} &bull; Completed ${fu.completed}`;

    renderBars(
      $('repDailyBars'),
      (data.dailyStats || []).map((d) => ({ label: d.day, value: Number(d.enquiry_count), extra: `${d.enquiry_count} enquiries` }))
    );

    renderBars(
      $('repMonthlyBars'),
      (data.monthlyStats || []).map((m) => ({ label: m.month, value: Number(m.enquiry_count), extra: `${m.enquiry_count} enquiries` }))
    );
  }

  $('applyReportFilterBtn').addEventListener('click', loadReports);
  $('exportAnalyticsExcelBtn').addEventListener('click', () => {
    const params = new URLSearchParams();
    if ($('repExhibitionFilter').value) params.set('exhibitionId', $('repExhibitionFilter').value);
    if ($('repDateFrom').value) params.set('dateFrom', $('repDateFrom').value);
    if ($('repDateTo').value) params.set('dateTo', $('repDateTo').value);
    const qs = params.toString();
    downloadFile(`/api/reports/export/excel${qs ? '?' + qs : ''}`, `exhibition-analytics-${new Date().toISOString().slice(0, 10)}.xlsx`);
  });

  initSortableTables();
  bootstrap();
})();
