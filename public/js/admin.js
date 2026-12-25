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
    inboxChannel: '',
    docType: 'quotation',
    subnavLast: {},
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
    document.querySelectorAll('table.table:not(.fl-table)').forEach((table) => {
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
    if (resp.status === 401 && state.token && !path.includes('/api/auth/login') && !path.includes('/api/auth/change-password')) {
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
  function openModal(title, htmlContent, opts = {}) {
    state.lastFocusedEl = document.activeElement;
    const modalEl = document.querySelector('#modalBackdrop .modal');
    modalEl.classList.toggle('modal-wide', opts.size === 'wide');
    modalEl.classList.toggle('modal-editor', opts.size === 'editor');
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

  // `panel` ({ key, id }) gives the drawer its own address and history step (see LiscoPanels).
  function openDrawer(title, subtitle, htmlContent, panel) {
    const prev = state.drawerPanel;
    state.drawerPanel = panel || null;
    if (prev && (!panel || prev.key !== panel.key)) window.LiscoPanels.closed(prev.key);
    if (panel) window.LiscoPanels.opened(panel.key, panel.id, closeDrawer, $('drawerBackdrop'));
    if (!$('drawerBackdrop').classList.contains('open')) state.lastFocusedEl = document.activeElement;
    $('drawerTitle').textContent = title;
    $('drawerSubtitle').textContent = subtitle || '';
    $('drawerBody').innerHTML = htmlContent;
    $('drawerBackdrop').classList.add('open');
    $('drawerCloseBtn').focus();
  }

  function closeDrawer() {
    const panel = state.drawerPanel;
    state.drawerPanel = null;
    if (panel) window.LiscoPanels.closed(panel.key);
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
  // A Cancel button inside a pop-up form closes it (the unsaved guard asks first when it has edits).
  $('modalBody').addEventListener('click', (e) => { if (e.target.closest('[data-modal-cancel]')) closeModal(); });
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

  // The dashboard refreshes itself every 15 seconds while it is on screen
  // and the browser tab is visible.
  function startLiveSync() {
    stopLiveSync();
    state.liveTimer = setInterval(() => {
      if (
        state.token &&
        state.currentView === 'dashboard' &&
        document.visibilityState === 'visible' &&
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

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.token && state.currentView === 'dashboard') {
      loadDashboard().catch(() => {});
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
    closeTopPops();
    clearTimeout(bell.timer);
    bell.items = [];
    bell.unread = 0;
    paintBellCount();
    if (window.LiscoInbox) stopConversations();
    $('adminLoginView').classList.remove('hidden');
    $('adminWorkspace').classList.add('hidden');
    document.documentElement.classList.remove('auth-pending');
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
    state.companyName = data.companyName || '';
    $('companyBrandLabel').textContent = data.companyName || 'Exhibition portal';
    renderAccountChrome();
    loadCompanyLogo();
    startConversations();
    startBell();
    await preloadLookups();
    await applyRoute();
    document.documentElement.classList.remove('auth-pending');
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

  // ---- Top bar: notifications bell and profile menu ------------------------------------------
  function initials(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return 'A';
    return ((parts[0][0] || '') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
  }
  const ROLE_LABEL = { admin: 'Admin', salesperson: 'Salesperson' };

  function renderAccountChrome() {
    const u = state.user || {};
    const ini = initials(u.name);
    $('adminAvatar').textContent = ini;
    $('pmAvatar').textContent = ini;
    $('adminNameLabel').textContent = u.name || '';
    $('adminEmailLabel').textContent = u.email || '';
    $('pmRole').textContent = ROLE_LABEL[u.role] || 'User';
    $('pmCompany').textContent = state.companyName || 'Your company';
    $('profileBtn').title = u.name || 'Your profile';
  }

  // The company logo (Settings > Company profile) in the profile menu.
  async function loadCompanyLogo() {
    if (state.logoUrl) { URL.revokeObjectURL(state.logoUrl); state.logoUrl = ''; }
    try {
      const resp = await fetch('/api/documents/settings/branding/logo?optional=1', { headers: { Authorization: `Bearer ${state.token}` } });
      if (resp.status === 200) state.logoUrl = URL.createObjectURL(await resp.blob());
    } catch { /* no logo */ }
    paintLogos();
  }
  function paintLogos() {
    const fallback = `<span>${escapeHtml(initials(state.companyName || 'LP'))}</span>`;
    const img = state.logoUrl ? `<img src="${state.logoUrl}" alt="">` : '';
    $('pmLogo').innerHTML = img || fallback;
    $('pmLogo').classList.toggle('has-img', Boolean(img));
  }

  const tbPops = { notifPanel: 'notifBtn', profileMenu: 'profileBtn' };
  function closeTopPops(except) {
    Object.entries(tbPops).forEach(([pop, btn]) => {
      if (pop === except) return;
      $(pop).classList.add('hidden');
      $(btn).setAttribute('aria-expanded', 'false');
    });
  }
  function toggleTopPop(pop) {
    const open = $(pop).classList.contains('hidden');
    closeTopPops(pop);
    $(pop).classList.toggle('hidden', !open);
    $(tbPops[pop]).setAttribute('aria-expanded', String(open));
    return open;
  }
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.tb-pop-wrap')) closeTopPops();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const openPop = Object.keys(tbPops).find((p) => !$(p).classList.contains('hidden'));
    if (openPop) { closeTopPops(); $(tbPops[openPop]).focus(); }
  });
  document.querySelectorAll('[data-tb-icon]').forEach((el) => {
    if (typeof window.LeadProIcon === 'function') el.outerHTML = window.LeadProIcon(el.dataset.tbIcon, 'icon');
  });

  // The inbox fills the screen under the top bar, so it needs the bar's real height.
  const topbarEl = document.querySelector('.topbar');
  const syncTopbarHeight = () => document.documentElement.style.setProperty('--topbar-h', `${topbarEl.offsetHeight}px`);
  if (window.ResizeObserver) new ResizeObserver(syncTopbarHeight).observe(topbarEl);
  window.addEventListener('resize', syncTopbarHeight);

  $('profileBtn').addEventListener('click', () => toggleTopPop('profileMenu'));
  $('profileMenu').addEventListener('click', (e) => {
    const b = e.target.closest('[data-pm]');
    if (!b) return;
    closeTopPops();
    // "My profile" and "Change password" both live on Settings > Company profile.
    const toPassword = b.dataset.pm === 'password';
    const go = () => {
      if (state.currentView !== 'company') switchView('company');
      setTimeout(() => {
        (toPassword ? $('pwForm') : $('view-company')).scrollIntoView({ behavior: 'smooth', block: 'start' });
        if (toPassword) $('pwCurrent').focus({ preventScroll: true });
      }, 60);
    };
    if (state.currentView === 'company' || !window.LiscoUnsaved) go();
    else window.LiscoUnsaved.guard(go);
  });

  // Notifications: new messages, assignments and mentions (from Conversations), plus new
  // enquiries, welcome messages that failed and overdue invoices.
  const bell = { tab: 'all', items: [], unread: 0, timer: null, bound: false };
  const NOTE_ICONS = { message: 'chat', assigned: 'user', mention: 'note', snooze: 'clock', failed: 'x', account: 'whatsapp', enquiry: 'plus', welcome_failed: 'x', overdue: 'wallet' };
  const NOTE_TONE = { welcome_failed: 'danger', failed: 'danger', overdue: 'warn', enquiry: 'good' };

  function bellTime(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const mins = Math.round((Date.now() - d.getTime()) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins} min ago`;
    const hrs = Math.round(mins / 60);
    if (hrs < 24) return `${hrs} h ago`;
    const days = Math.round(hrs / 24);
    if (days < 7) return `${days} d ago`;
    return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
  }

  function paintBellCount() {
    const n = bell.unread;
    $('notifBadge').textContent = n > 99 ? '99+' : String(n);
    $('notifBadge').classList.toggle('hidden', !n);
    $('notifBtn').setAttribute('aria-label', n ? `Notifications, ${n} unread` : 'Notifications');
    $('notifCountLabel').textContent = n ? `${n} new` : '';
    $('notifReadAll').disabled = !n;
  }

  function paintBellList() {
    const list = bell.tab === 'unread' ? bell.items.filter((n) => !n.read) : bell.items;
    $('notifList').innerHTML = list.length ? list.map((n) => `
      <button type="button" class="notif-item${n.read ? '' : ' unread'}" data-nid="${n.id}">
        <span class="notif-icon tone-${NOTE_TONE[n.type] || 'info'}">${window.LeadProIcon ? window.LeadProIcon(NOTE_ICONS[n.type] || 'bell', 'icon') : ''}</span>
        <span class="notif-text"><span class="notif-body">${escapeHtml(n.body)}</span><span class="notif-time">${escapeHtml(bellTime(n.createdAt))}</span></span>
        ${n.read ? '' : '<span class="notif-dot" aria-label="Unread"></span>'}
      </button>`).join('')
      : `<div class="notif-empty">${window.LeadProIcon ? window.LeadProIcon('bell', 'icon') : ''}<b>${bell.tab === 'unread' ? 'No unread notifications' : 'No notifications yet'}</b><span>New messages, new enquiries, failed welcome messages and overdue invoices show up here.</span></div>`;
  }

  async function loadBell() {
    try {
      const data = await api('/api/inbox/notifications?limit=30');
      bell.items = data.notifications || [];
      bell.unread = Number(data.unread || 0);
      paintBellCount();
      if (!$('notifPanel').classList.contains('hidden')) paintBellList();
    } catch { /* offline: keep the last count */ }
  }
  function scheduleBell() {
    clearTimeout(bell.timer);
    bell.timer = setTimeout(loadBell, 300);
  }

  function startBell() {
    loadBell();
    if (!bell.bound && window.LiscoInbox) {
      bell.bound = true;
      window.LiscoInbox.live.on((ev) => { if (ev && (ev.type === 'notification' || ev.type === 'read')) scheduleBell(); });
    }
  }

  $('notifBtn').addEventListener('click', () => {
    if (toggleTopPop('notifPanel')) { paintBellList(); loadBell(); }
  });
  document.querySelectorAll('[data-notif-tab]').forEach((t) => t.addEventListener('click', () => {
    bell.tab = t.dataset.notifTab;
    document.querySelectorAll('[data-notif-tab]').forEach((x) => {
      x.classList.toggle('active', x === t);
      x.setAttribute('aria-selected', String(x === t));
    });
    paintBellList();
  }));
  $('notifReadAll').addEventListener('click', async () => {
    try {
      await api('/api/inbox/notifications/read', { method: 'POST', body: JSON.stringify({}) });
      bell.items.forEach((n) => { n.read = true; });
      bell.unread = 0;
      paintBellCount();
      paintBellList();
    } catch (err) { showToast(err.message, true); }
  });
  $('notifList').addEventListener('click', async (e) => {
    const b = e.target.closest('.notif-item');
    if (!b) return;
    const n = bell.items.find((x) => Number(x.id) === Number(b.dataset.nid));
    if (!n) return;
    closeTopPops();
    if (!n.read) {
      n.read = true;
      bell.unread = Math.max(0, bell.unread - 1);
      paintBellCount();
      api('/api/inbox/notifications/read', { method: 'POST', body: JSON.stringify({ ids: [n.id] }) }).catch(() => {});
    }
    if (n.conversationId) return openConversation(n.conversationId);
    if (n.link && n.link.startsWith('/admin')) {
      window.history.pushState(null, '', n.link);
      applyRoute();
    }
  });

  // ---- Your account and password (Settings > Company profile) -----------------------------------
  function fmtAccountDate(v) {
    if (!v) return '';
    const d = new Date(String(v).includes('T') ? v : `${String(v).replace(' ', 'T')}Z`);
    if (Number.isNaN(d.getTime())) return String(v);
    return d.toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  function showFormError(form, msg) {
    const box = form.querySelector('[data-el="error"]');
    box.textContent = msg || '';
    box.classList.toggle('hidden', !msg);
  }

  function setPasswordNote(u) {
    $('pwSub').textContent = u.password_changed_at
      ? `Last changed ${fmtAccountDate(u.password_changed_at)}.`
      : 'You stay signed in on this device.';
  }

  function fillAccount(u) {
    $('acctName').value = u.name || '';
    $('acctEmail').value = u.email || '';
    $('acctPhone').value = u.phone || '';
    const who = `Signed in as ${u.username || '-'} (${ROLE_LABEL[u.role] || 'User'})`;
    $('acctSub').textContent = u.last_login_at ? `${who}. Last sign-in ${fmtAccountDate(u.last_login_at)}.` : `${who}.`;
    setPasswordNote(u);
    showFormError($('acctForm'), '');
    window.LiscoSaveState?.reset($('acctForm'));
  }

  async function loadAccount() {
    const pw = $('pwForm');
    pw.reset();
    showFormError(pw, '');
    window.LiscoSaveState?.reset(pw);
    const me = await api('/api/auth/me');
    state.user = { ...state.user, ...(me.user || {}) };
    if (me.companyName) state.companyName = me.companyName;
    renderAccountChrome();
    fillAccount(state.user);
  }

  $('acctDiscardBtn').addEventListener('click', () => fillAccount(state.user || {}));

  $('acctForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    showFormError(form, '');
    if (!$('acctName').value.trim() || !$('acctEmail').value.trim()) {
      showFormError(form, 'Your name and email are needed.');
      return;
    }
    const btn = $('acctSaveBtn');
    btn.disabled = true;
    try {
      const data = await api('/api/auth/me', {
        method: 'PUT',
        body: JSON.stringify({ name: $('acctName').value, email: $('acctEmail').value, phone: $('acctPhone').value }),
      });
      state.user = { ...state.user, ...data.user };
      renderAccountChrome();
      fillAccount(state.user);
      showToast('Your account is saved');
    } catch (err) {
      showFormError(form, err.message);
    } finally {
      btn.disabled = false;
    }
  });

  $('pwForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const cur = $('pwCurrent').value;
    const next = $('pwNew').value;
    showFormError(form, '');
    if (!cur || !next) { showFormError(form, 'Fill in your current and new password.'); return; }
    if (next !== $('pwConfirm').value) { showFormError(form, 'The two new passwords do not match.'); return; }
    const btn = $('pwBtn');
    btn.disabled = true;
    try {
      await api('/api/auth/change-password', { method: 'POST', body: JSON.stringify({ current_password: cur, new_password: next }) });
      form.reset();
      window.LiscoSaveState?.reset(form);
      showToast('Password changed');
      api('/api/auth/me').then((me) => {
        state.user = { ...state.user, ...(me.user || {}) };
        setPasswordNote(state.user);
      }).catch(() => {});
    } catch (err) {
      showFormError(form, err.message);
    } finally {
      btn.disabled = false;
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
    customers: ['Customers', 'Companies you quote and bill, with their GSTIN, addresses and what they owe'],
    documents: ['Quotes & invoices', 'Quotations, proforma invoices, tax invoices and credit notes'],
    payments: ['Payments', 'Money received against proforma and tax invoices, and what is still due'],
    inbox: ['Conversations', 'WhatsApp chats and emails with your visitors'],
    salespeople: ['Salespeople', 'Stall accounts, assigned exhibitions and performance'],
    exhibitions: ['Exhibitions', 'Trade fairs, halls, dates and the teams working them'],
    products: ['Products', 'Catalogue, SKUs, prices, GST rates and images shown in the stall app'],
    reports: ['Reports', 'Sales, enquiries and performance by exhibition, product and salesperson'],
    company: ['Company profile', 'Your company details, logo and signature, and your own account and password'],
    billing: ['Branches & banks', 'Each branch prints its own GSTIN and address (its state decides CGST + SGST or IGST); bank accounts are printed on invoices'],
    taxes: ['GST rates', 'The tax rates products and document lines can use'],
    currencies: ['Currencies', 'Currencies you can quote in, and their rate to the rupee'],
    'doc-defaults': ['Documents', 'What every new quotation and invoice starts with, and how they are sent on WhatsApp'],
    integrations: ['Channels', 'WhatsApp and email connection'],
    canned: ['Saved replies & labels', 'Type / in a reply to insert a saved reply. Labels tag conversations so the inbox can be filtered by them.'],
    'wa-templates': ['WhatsApp templates', 'Welcome messages and every template of your WhatsApp account'],
    'email-templates': ['Email templates', 'Welcome emails sent from the company mailbox'],
    'tpl-quotation': ['Quotation templates', 'How quotation PDFs look'],
    'tpl-proforma': ['Proforma invoice templates', 'How proforma invoice PDFs look'],
    'tpl-invoice': ['Tax invoice templates', 'How tax invoice PDFs look'],
    'tpl-credit-note': ['Credit note templates', 'How credit note PDFs look'],
  };

  // Pages with their own menu, in menu order. The sidebar has one link for each group, which opens
  // the page used last in that group.
  const SUBNAV_PAGES = {
    templates: ['wa-templates', 'email-templates', 'tpl-quotation', 'tpl-proforma', 'tpl-invoice', 'tpl-credit-note'],
    settings: ['company', 'billing', 'taxes', 'currencies', 'doc-defaults', 'integrations', 'canned'],
  };
  // Templates > Quotation / Proforma invoice / Tax invoice / Credit note: one page per document type.
  const TEMPLATE_DOC_TYPES = { 'tpl-quotation': 'quotation', 'tpl-proforma': 'proforma', 'tpl-invoice': 'invoice', 'tpl-credit-note': 'credit_note' };
  const subnavOf = (view) => Object.keys(SUBNAV_PAGES).find((g) => SUBNAV_PAGES[g].includes(view)) || '';

  // Sales documents: one page per type (the sidebar's Sales group), all drawn by the documents view.
  const DOC_PAGES = {
    quotation: { path: 'quotations', title: ['Quotations', 'Price offers to visitors, with revisions and whether they were accepted'] },
    proforma: { path: 'proforma-invoices', title: ['Proforma invoices', 'Advance bills before the tax invoice, and what is still due on them'] },
    invoice: { path: 'tax-invoices', title: ['Tax invoices', 'Final GST invoices: locked once issued, with payments and what is due'] },
    credit_note: { path: 'credit-notes', title: ['Credit notes', 'Corrections and refunds against issued tax invoices'] },
  };
  const DOC_PATHS = Object.fromEntries(Object.entries(DOC_PAGES).map(([type, p]) => [p.path, type]));
  DOC_PATHS.quotes = 'quotation'; // the old combined "Quotes & invoices" address

  const CHANNEL_TITLES = { whatsapp: ['WhatsApp', 'WhatsApp chats with your visitors'], email: ['Email', 'Emails with your visitors, from the company mailbox'] };
  // Reports tabs, each at /admin/reports/<tab>. rep keeps the last figures so switching tabs doesn't refetch.
  const REPORT_TABS = ['sales', 'enquiries', 'salespeople', 'exhibitions', 'products'];
  const rep = { key: '', at: 0, analytics: null, sales: null, trend: '', seq: 0 };

  // URL routing: every page has its own address under /admin, so refresh, Back and shared links
  // land on the same page. An open conversation adds its id; an open enquiry adds ?enquiry=<id>.
  const ROUTES = {
    dashboard: '', enquiries: 'enquiries', customers: 'customers', documents: 'quotations', payments: 'payments', inbox: 'conversations',
    salespeople: 'salespeople', exhibitions: 'exhibitions', products: 'products', reports: 'reports',
    company: 'settings/company', billing: 'settings/branches-banks', taxes: 'settings/gst', currencies: 'settings/currencies',
    'doc-defaults': 'settings/documents', integrations: 'settings/channels', canned: 'settings/saved-replies',
    'wa-templates': 'templates/whatsapp', 'email-templates': 'templates/email',
    'tpl-quotation': 'templates/quotation', 'tpl-proforma': 'templates/proforma-invoice', 'tpl-invoice': 'templates/tax-invoice', 'tpl-credit-note': 'templates/credit-note',
  };
  const ROUTE_VIEWS = Object.fromEntries(Object.entries(ROUTES).map(([v, r]) => [r, v]));
  // Old addresses, kept so bookmarks still work.
  Object.assign(ROUTE_VIEWS, {
    billing: 'billing', templates: 'wa-templates', 'settings/whatsapp-templates': 'wa-templates',
    'settings/email-templates': 'email-templates', 'settings/print-templates': 'tpl-quotation',
    'templates/print': 'tpl-quotation', 'templates/quotation-invoice': 'doc-defaults',
    'channel-settings': 'integrations', 'saved-replies': 'canned', labels: 'canned', 'settings/labels': 'canned', settings: 'company',
    profile: 'company',
  });

  function routePath(view, channel, convId) {
    if (view === 'documents') return `/admin/${(DOC_PAGES[channel] || DOC_PAGES.quotation).path}`;
    if (view === 'reports') return `/admin/reports/${REPORT_TABS.includes(channel) ? channel : 'sales'}`;
    let p = `/admin${ROUTES[view] ? `/${ROUTES[view]}` : ''}`;
    if (view === 'inbox') {
      if (channel) p += `/${channel}`;
      if (convId) p += `/${convId}`;
    }
    return p;
  }

  function parseRoute(loc) {
    const parts = loc.pathname.replace(/^\/admin\/?/, '').replace(/\/+$/, '').split('/').filter(Boolean);
    const out = { view: 'dashboard', channel: '', conv: null };
    if (parts[0] === 'conversations') {
      out.view = 'inbox';
      let i = 1;
      if (parts[i] === 'whatsapp' || parts[i] === 'email') out.channel = parts[i++];
      if (/^\d+$/.test(parts[i] || '')) out.conv = Number(parts[i]);
      if (!out.channel) out.channel = 'whatsapp'; // no "all" list in the admin: WhatsApp or Email
    } else if (DOC_PATHS[parts[0]]) {
      out.view = 'documents';
      out.channel = DOC_PATHS[parts[0]];
    } else if (parts[0] === 'reports') {
      out.view = 'reports';
      out.channel = REPORT_TABS.includes(parts[1]) ? parts[1] : '';
    } else if (parts.length) {
      out.view = ROUTE_VIEWS[parts.slice(0, 2).join('/')] || ROUTE_VIEWS[parts[0]] || 'dashboard';
    }
    return out;
  }

  // push: a new history entry (user navigation). replace: same entry (restoring, closing a drawer).
  function setUrl(path, mode, keepSearch = false) {
    if (!mode) return;
    const url = path + (keepSearch ? window.location.search : '') + window.location.hash;
    if (url === window.location.pathname + window.location.search + window.location.hash) return;
    if (mode === 'replace') window.history.replaceState(null, '', url);
    else window.history.pushState(null, '', url);
  }

  // --- Panels in the address --------------------------------------------------------------------
  // Every details panel (enquiry, quotation/invoice, customer, exhibition, product, salesperson) is
  // one step in the browser history: opening it adds ?<key>=<id>, Back closes it and returns to
  // what was on screen before, Forward opens it again, and refresh reopens it. Only the top panel
  // is in the address; a panel opened from another (enquiry -> quotation) goes back to that one.
  const PANEL_KEYS = ['enquiry', 'doc', 'customer', 'exhibition', 'product', 'salesperson'];
  const panelState = { open: new Map(), timer: null, routing: false, selfBack: false };

  function urlPanel(loc = window.location) {
    const params = new URLSearchParams(loc.search);
    for (const key of PANEL_KEYS) {
      const v = params.get(key);
      if (/^\d+$/.test(v || '')) return { key, id: Number(v) };
    }
    return null;
  }
  function urlWithPanel(panel) {
    const params = new URLSearchParams(window.location.search);
    PANEL_KEYS.forEach((k) => params.delete(k));
    if (panel) params.set(panel.key, String(panel.id));
    const q = params.toString();
    return window.location.pathname + (q ? `?${q}` : '') + window.location.hash;
  }
  const samePanel = (a, b) => (!a && !b) || Boolean(a && b && a.key === b.key && Number(a.id) === Number(b.id));
  // The panel still on screen under the one that closed (the last one opened), if any.
  function topOpenPanel() {
    let top = null;
    panelState.open.forEach((v, key) => { top = { key, id: v.id }; });
    return top;
  }

  window.LiscoPanels = {
    // Called as soon as a panel starts opening (before its data loads), so a panel opened from
    // another one never loses the step in between.
    opening(key, id) {
      clearTimeout(panelState.timer);
      panelState.timer = null;
      if (panelState.routing) return;
      const cur = urlPanel();
      const next = { key, id: Number(id) };
      if (samePanel(cur, next)) return;
      window.history.pushState({ lxPanelUnder: cur }, '', urlWithPanel(next));
    },
    opened(key, id, close, el) {
      panelState.open.delete(key); // re-insert so it counts as the newest
      panelState.open.set(key, { id: Number(id), close, el });
      this.opening(key, id);
    },
    closed(key) {
      const had = panelState.open.delete(key);
      const cur = urlPanel();
      if (!had && !(cur && cur.key === key)) return; // also undoes an opening() whose load failed
      if (panelState.routing) return;
      // Wait a moment: "close this, open that" (quotation -> its enquiry) is one move, not two.
      clearTimeout(panelState.timer);
      panelState.timer = setTimeout(() => {
        panelState.timer = null;
        const cur = urlPanel();
        if (!cur || panelState.open.has(cur.key)) return;
        const under = topOpenPanel();
        const st = window.history.state;
        if (st && Object.prototype.hasOwnProperty.call(st, 'lxPanelUnder') && samePanel(st.lxPanelUnder, under)) {
          panelState.selfBack = true; // the step before is exactly what's on screen now
          window.history.back();
        } else {
          window.history.replaceState(null, '', urlWithPanel(under));
        }
      }, 0);
    },
  };

  function openPanelFromRoute(p) {
    const fail = (err) => { window.LiscoPanels.closed(p.key); if (err) showToast(err.message, true); };
    if (p.key === 'enquiry') return openEnquiryDrawer(p.id).catch(fail);
    if (p.key === 'salesperson') return openSalespersonDrawer(p.id).catch(fail);
    if (p.key === 'product') return openProductDrawer(p.id);
    if (p.key === 'doc') return window.LiscoDocs.openDocument(p.id, { onChange: () => loadViewData(state.currentView) });
    if (p.key === 'customer') return window.LiscoSalesAdmin.openCustomer(p.id);
    if (p.key === 'exhibition') {
      const ex = (state.exhibitions || []).find((x) => x.id === p.id);
      if (ex) return openExhibitionDrawer(ex);
      window.history.replaceState(null, '', urlWithPanel(null));
    }
    return null;
  }

  // Back/Forward/refresh: show exactly the panel in the address, close the others, and drop any
  // form pop-up left on screen (the unsaved-changes guard has already asked about typed work).
  function applyPanelRoute(fromHistory) {
    const want = urlPanel();
    panelState.routing = true;
    try {
      [...panelState.open.entries()].forEach(([key, v]) => {
        if (want && want.key === key && want.id === v.id) return;
        panelState.open.delete(key);
        v.close();
      });
      if (fromHistory) {
        const panelEls = [...panelState.open.values()].map((v) => v.el);
        document.querySelectorAll('.docs-overlay').forEach((el) => { if (!panelEls.includes(el)) el.remove(); });
        if (!document.querySelector('.docs-overlay')) document.body.classList.remove('docs-open');
        if ($('modalBackdrop').classList.contains('open')) closeModal();
      }
    } finally {
      panelState.routing = false;
    }
    if (want && !panelState.open.has(want.key)) openPanelFromRoute(want);
  }

  async function applyRoute(fromHistory = false) {
    const r = parseRoute(window.location);
    const known = routePath(r.view, r.channel, r.conv) === window.location.pathname.replace(/\/+$/, '');
    // An unknown address (e.g. the removed /admin/notifications) shows the dashboard and fixes the URL.
    switchView(r.view, r.channel, { url: known ? null : 'replace', keepSearch: true });
    if (r.view === 'inbox') {
      if (r.conv && Number(window.LiscoInbox.current) !== r.conv) window.LiscoInbox.open(r.conv);
      else if (!r.conv && window.LiscoInbox.current) window.LiscoInbox.close();
    }
    applyPanelRoute(fromHistory);
  }

  window.addEventListener('popstate', () => {
    if (panelState.selfBack) { panelState.selfBack = false; return; }
    if (state.user) applyRoute(true);
  });

  function switchView(viewName, channel, opts = {}) {
    if (SUBNAV_PAGES[viewName]) viewName = state.subnavLast[viewName] || SUBNAV_PAGES[viewName][0];
    const subnav = subnavOf(viewName);
    if (subnav) state.subnavLast[subnav] = viewName;
    if (viewName === 'inbox') channel = channel || state.inboxChannel || 'whatsapp';
    else if (viewName === 'documents') channel = DOC_PAGES[channel] ? channel : state.docType;
    else if (viewName === 'reports') channel = REPORT_TABS.includes(channel) ? channel : (state.reportTab || 'sales');
    else channel = '';
    // Leaving Reports forgets its figures, so coming back shows fresh ones.
    if (viewName !== 'reports') rep.at = 0;
    else state.reportTab = channel;
    const url = opts.url === undefined ? 'push' : opts.url;
    if (url) setUrl(routePath(viewName, channel, viewName === 'inbox' ? opts.conv : null), url, opts.keepSearch);
    state.currentView = viewName;
    if (viewName === 'inbox') state.inboxChannel = channel;
    if (viewName === 'documents') state.docType = channel;
    const [title, subtitle] = (viewName === 'inbox' && CHANNEL_TITLES[channel])
      || (viewName === 'documents' && DOC_PAGES[channel].title) || viewMeta[viewName] || ['Admin', ''];
    $('pageTitle').textContent = title;
    $('pageSubtitle').textContent = subtitle;
    const navView = subnav || viewName;
    document.querySelectorAll('.side-link[data-view]').forEach((btn) => {
      const on = btn.dataset.view === navView && (!btn.dataset.channel || btn.dataset.channel === channel);
      btn.classList.toggle('active', on);
      if (on) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });
    document.querySelectorAll('.nav-group[data-group]').forEach((g) => {
      const inGroup = Boolean(g.querySelector(`.side-sub [data-view="${navView}"]`));
      if (inGroup) setNavGroupOpen(g, true);
      g.querySelector('.side-group-toggle').classList.toggle('has-active', inGroup);
    });
    Object.keys(viewMeta).forEach((v) => {
      $(`view-${v}`).classList.toggle('hidden', v !== viewName);
    });
    document.querySelectorAll('.subnav-shell').forEach((shell) => shell.classList.toggle('hidden', shell.dataset.subnav !== subnav));
    document.querySelectorAll('[data-subnav-view]').forEach((btn) => {
      const on = btn.dataset.subnavView === viewName;
      btn.classList.toggle('active', on);
      if (on) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
      // On narrow screens the menu is a row of tabs that scrolls sideways: bring the chosen one into view.
      const row = btn.parentElement;
      if (on && row.scrollWidth > row.clientWidth) row.scrollLeft += btn.getBoundingClientRect().left - row.getBoundingClientRect().left - 12;
    });
    document.body.classList.toggle('view-inbox-active', viewName === 'inbox');
    $('adminSidebar').classList.remove('open');
    $('sidebarOverlay').classList.remove('open');
    $('mobileMenuBtn').setAttribute('aria-expanded', 'false');
    loadViewData(viewName);
  }
  window.adminNav = switchView;
  window.LiscoSalesAdmin.init({
    token: () => state.token,
    toast: (msg, isError) => showToast(msg, isError),
    openEnquiry: (id) => openEnquiryDrawer(id),
  });
  window.LiscoDocs.init({
    token: () => state.token,
    toast: (msg, isError) => showToast(msg, isError),
    isAdmin: true,
    openSettings: () => { closeDrawer(); switchView('company'); },
    openEnquiry: (id) => openEnquiryDrawer(id),
    openCustomer: (id) => { closeDrawer(); window.LiscoSalesAdmin.openCustomer(id); },
  });

  document.querySelectorAll('.side-link[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view, btn.dataset.channel));
  });
  // The own menus of the Templates and Settings pages.
  document.querySelectorAll('[data-subnav-view]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.subnavView));
  });

  // Collapsible sidebar groups (Conversations, Settings). Each remembers whether it was open.
  function setNavGroupOpen(group, open) {
    group.classList.toggle('nav-group-open', open);
    group.querySelector('.side-group-toggle').setAttribute('aria-expanded', String(open));
    localStorage.setItem(`lisco_nav_${group.dataset.group}`, open ? 'open' : 'closed');
  }
  document.querySelectorAll('.nav-group[data-group]').forEach((g) => {
    g.querySelector('.side-group-toggle').addEventListener('click', () => setNavGroupOpen(g, !g.classList.contains('nav-group-open')));
    const saved = localStorage.getItem(`lisco_nav_${g.dataset.group}`);
    setNavGroupOpen(g, saved ? saved === 'open' : ['sales', 'conv'].includes(g.dataset.group));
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
    refreshEnquiryCount();
  }

  // Sidebar total of all enquiries; not tied to the dashboard's filters, and filled whichever page opens first.
  async function refreshEnquiryCount() {
    try {
      const r = await api('/api/enquiries?limit=1');
      $('navCountEnquiries').textContent = (r.pagination && r.pagination.total) || 0;
    } catch (_) { /* the count is a hint; leave it */ }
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

  // Sidebar badge on Payments: how many proforma / tax invoices still have money due.
  async function refreshDueCount() {
    try {
      const { documents } = await api('/api/payments/due');
      $('navCountDue').textContent = String(documents.length);
      $('navCountDue').classList.toggle('hidden', !documents.length);
    } catch { /* the badge is a hint only */ }
  }

  async function loadViewData(view) {
    if (['dashboard', 'documents', 'payments'].includes(view)) refreshDueCount();
    if (view === 'dashboard') return loadDashboard();
    if (view === 'enquiries') return loadEnquiries();
    if (view === 'salespeople') return loadSalespeople();
    if (view === 'exhibitions') return loadExhibitions();
    if (view === 'products') return loadProductsAndCategories();
    if (view === 'inbox') return loadInbox(state.inboxChannel);
    if (view === 'wa-templates') return loadWaTemplatesView();
    if (view === 'email-templates') return loadEmailTemplates();
    if (view === 'integrations') return loadIntegrations();
    if (view === 'canned') return loadCannedAndLabels();
    if (view === 'company') return Promise.all([loadCompanyProfile(), loadAccount()]);
    if (view === 'documents') return loadDocuments();
    if (view === 'billing') return loadBilling();
    if (view === 'customers') return window.LiscoSalesAdmin.customers();
    if (view === 'payments') return window.LiscoSalesAdmin.payments();
    if (view === 'taxes') return window.LiscoSalesAdmin.taxes();
    if (view === 'currencies') return window.LiscoSalesAdmin.currencies();
    if (view === 'doc-defaults') return window.LiscoSalesAdmin.docDefaults();
    if (TEMPLATE_DOC_TYPES[view]) return window.LiscoSalesAdmin.docTemplates(TEMPLATE_DOC_TYPES[view]);
    if (view === 'reports') return loadReports();
  }

  // SALES DOCUMENTS: one list page per type (Quotations, Proforma invoices, Tax invoices, Credit notes),
  // all drawn by this one list. Opening a row shows the usual document panel.
  const docState = { list: null, type: '', byId: new Map() };
  const DOC_STAGES = {
    quotation: [['open', 'Open'], ['accepted', 'Accepted'], ['rejected', 'Rejected'], ['expired', 'Expired'], ['revised', 'Revised']],
    proforma: [['open', 'Open'], ['invoiced', 'Invoiced'], ['revised', 'Revised'], ['cancelled', 'Cancelled']],
    invoice: [['issued', 'Issued'], ['cancelled', 'Cancelled']],
    credit_note: [['issued', 'Issued'], ['cancelled', 'Cancelled']],
  };
  // Types that can be started from a visitor; a credit note is made from its tax invoice.
  const NEW_DOC = { quotation: 'quotation', proforma: 'proforma invoice', invoice: 'tax invoice' };
  const docPayable = () => state.docType === 'proforma' || state.docType === 'invoice';

  function loadDocuments() {
    if (!docState.list) {
      const D = window.LiscoDocs;
      const reload = () => docState.list.reload();
      const customerOf = (d) => d.customer.company || d.customer.name || '';
      docState.list = window.LiscoList.create($('docsList'), {
        searchPlaceholder: 'Search number, company, contact, enquiry ID',
        filters: [
          { key: 'stage', label: 'Stage', type: 'select', options: () => [['', 'Any stage'], ...DOC_STAGES[state.docType]] },
          { key: 'payment', label: 'Payment', type: 'select', visible: docPayable,
            options: [['', 'Any payment'], ['due', 'Money due'], ['unpaid', 'Unpaid'], ['partial', 'Part paid'], ['paid', 'Paid']] },
          { key: 'delivery', label: 'Delivery', type: 'select',
            options: [['', 'Any delivery'], ['created', 'Not sent'], ['sent', 'Sent'], ['delivered', 'Delivered'], ['read', 'Read'], ['failed', 'Not delivered']] },
          { key: 'salesperson', label: 'Salesperson', type: 'select', options: () => [['', 'All salespeople'], ...state.salespeople.map((u) => [String(u.id), u.name])] },
          { key: 'current', label: 'Latest revisions only', type: 'check', default: true, visible: () => state.docType === 'quotation' || state.docType === 'proforma' },
        ],
        exportName: () => DOC_PAGES[state.docType].path,
        actions: [{ label: () => `+ New ${NEW_DOC[state.docType] || ''}`, primary: true, visible: () => Boolean(NEW_DOC[state.docType]), onClick: () => newDocumentFor(state.docType) }],
        columns: () => [
          { label: 'Number', cls: 'nowrap', html: (d) => `<b>${escapeHtml(d.number)}</b>`, text: (d) => d.number, sort: (d) => d.number },
          { label: 'Customer', cls: 'fl-wide', html: (d) => `${escapeHtml(customerOf(d))}<div class="cell-sub">${escapeHtml(d.customer.company ? d.customer.name : '')}</div>`, text: customerOf, sort: customerOf },
          { label: 'Contact', exportOnly: true, text: (d) => (d.customer.company ? d.customer.name : '') },
          { label: 'Enquiry', html: (d) => `<button type="button" class="link-btn nowrap" data-open-enquiry="${d.enquiryId}">${escapeHtml(d.enquiryCode || '')}</button>`, text: (d) => d.enquiryCode || '', sort: (d) => d.enquiryCode || '' },
          { label: 'Salesperson', html: (d) => escapeHtml(d.salespersonName || ''), text: (d) => d.salespersonName || '', sort: (d) => d.salespersonName || '' },
          { label: 'Total', cls: 'num tabular nowrap', html: (d) => `${D.money(d.totals.grand, d.currency)}${d.balance && d.balance.balance > 0 && d.balance.paid > 0 ? `<div class="cell-sub">${D.money(d.balance.balance, d.currency)} due</div>` : ''}`,
            text: (d) => d.totals.grand, sort: (d) => Number(d.totals.grand) },
          { label: 'Currency', exportOnly: true, text: (d) => d.currency },
          ...(docPayable() ? [{ label: 'Due', exportOnly: true, text: (d) => (d.balance ? d.balance.balance : '') }] : []),
          { label: 'Stage', html: (d) => `<div class="docs-badges">${D.stageBadge(d)}</div>`, text: (d) => d.stageLabel || d.stage, sort: (d) => d.stageLabel || d.stage },
          { label: 'Delivery', html: (d) => D.statusBadge(d), text: (d) => d.status || '', sort: (d) => d.status || '' },
          { label: 'Date', cls: 'nowrap', html: (d) => escapeHtml(D.fmtDate(d.createdAt)), text: (d) => (d.createdAt || '').slice(0, 10), sort: (d) => d.createdAt || '' },
          { label: '', cls: 'num', html: (d) => D.rowActions(d) },
        ],
        rowAttrs: (d) => `class="row-click" data-doc-row="${d.id}"`,
        load: async (st) => {
          const f = st.active();
          const params = new URLSearchParams({ type: state.docType });
          if (f.stage) params.set('stage', f.stage);
          if (f.payment) params.set('paymentStatus', f.payment);
          if (f.delivery) params.set('status', f.delivery);
          if (f.salesperson) params.set('salespersonId', f.salesperson);
          if (f.current && !f.stage) params.set('current', '1');
          if (st.search) params.set('search', st.search);
          const list = (await api(`/api/documents?${params}`)).documents || [];
          docState.byId.clear();
          list.forEach((d) => docState.byId.set(d.id, d));
          return list;
        },
        empty: (st) => {
          const name = DOC_PAGES[state.docType].title[0].toLowerCase();
          if (st.search || Object.values(st.active()).some((v) => v && v !== true)) return `No ${name} match.`;
          if (state.docType === 'credit_note') return 'No credit notes yet. Open an issued tax invoice and use <b>Credit note</b> to make one.';
          return `No ${name} yet. Use <b>+ New ${NEW_DOC[state.docType]}</b>, or open an enquiry and go to <b>Quotes &amp; invoices</b>.`;
        },
      });
      D.bindActions(docState.list.tbody, docState.byId, reload);
      docState.list.tbody.addEventListener('click', (ev) => {
        const link = ev.target.closest('[data-open-enquiry]');
        if (link) openEnquiryDrawer(Number(link.dataset.openEnquiry));
      });
    }
    // Each document type is its own page: a fresh list when the type changes.
    if (docState.type !== state.docType) {
      docState.type = state.docType;
      docState.list.reset();
    }
    return docState.list.reload();
  }

  // "+ New quotation" (or proforma / tax invoice): every document belongs to a visitor's enquiry,
  // so pick the enquiry first, then the usual document editor opens for it.
  function newDocumentFor(type) {
    const what = NEW_DOC[type];
    openModal(`New ${what}`, `
      <p class="modal-lead">Which visitor is this ${what} for? Pick their enquiry.</p>
      <input type="search" class="form-control pick-search" id="docPickSearch" placeholder="Search enquiry ID, company, contact, mobile" autocomplete="off" aria-label="Search enquiries">
      <div class="pick-list" id="docPickList"></div>`);
    const draw = async () => {
      const input = $('docPickSearch');
      const box = $('docPickList');
      if (!input || !box) return;
      const q = input.value.trim();
      try {
        const list = (await api(`/api/enquiries?limit=30${q ? `&search=${encodeURIComponent(q)}` : ''}`)).enquiries || [];
        if (input.value.trim() !== q) return; // typing moved on
        box.innerHTML = list.length ? list.map((e) => `
          <button type="button" class="pick-row" data-pick="${e.id}">
            <span class="pick-main"><b>${escapeHtml(e.company_name || e.contact_name || '')}</b><span>${escapeHtml(e.contact_name || '')}${e.exhibition_name ? ` &middot; ${escapeHtml(e.exhibition_name)}` : ''}</span></span>
            <span class="pick-code">${escapeHtml(e.enquiry_code)}</span>
          </button>`).join('') : '<div class="empty-state">No enquiry matches.</div>';
      } catch (err) {
        box.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
      }
    };
    let timer = null;
    $('docPickSearch').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(draw, 250); });
    $('docPickList').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-pick]');
      if (!b) return;
      closeModal();
      const reload = () => docState.list && docState.list.reload();
      window.LiscoDocs.openComposer({
        type,
        enquiryId: Number(b.dataset.pick),
        onDone: (doc) => { reload(); if (doc && doc.id) window.LiscoDocs.openDocument(doc.id, { onChange: reload }); },
      });
    });
    $('docPickSearch').focus();
    draw();
  }

  async function loadBrandPreview(kind, hasFile) {
    const box = $(kind === 'logo' ? 'brandLogoPreview' : 'brandSignaturePreview');
    const removeBtn = document.querySelector(`[data-brand-remove="${kind}"]`);
    removeBtn.classList.toggle('hidden', !hasFile);
    if (!hasFile) { box.innerHTML = `<span>No ${kind}</span>`; return; }
    try {
      const resp = await fetch(`/api/documents/settings/branding/${kind}?t=${Date.now()}`, { headers: { Authorization: `Bearer ${state.token}` } });
      if (!resp.ok) throw new Error();
      const url = URL.createObjectURL(await resp.blob());
      box.innerHTML = `<img src="${url}" alt="${kind}">`;
    } catch {
      box.innerHTML = `<span>No ${kind}</span>`;
    }
  }

  async function loadBilling() {
    const data = await api('/api/documents/settings');
    if (state.currentView === 'billing') window.LiscoSalesAdmin.branchesAndBanks(data.states || []);
  }

  // Company profile: the company name (admin, stall app, messages) and the head office, which is the
  // default branch printed on documents. One Save writes both.
  const cp = { branch: null };
  const CP_FIELDS = { legalName: 'cpLegal', gstin: 'cpGstin', state: 'cpState', address: 'cpAddress', phone: 'cpPhone', email: 'cpEmail', website: 'cpWebsite' };

  async function loadCompanyProfile() {
    const form = $('companyProfileForm');
    form.querySelector('[data-el="error"]').classList.add('hidden');
    const [docSettings, { branches }, status] = await Promise.all([api('/api/documents/settings'), api('/api/sales-setup/branches'), channelStatus()]);
    cp.branch = branches.find((b) => b.isDefault) || branches[0] || null;
    $('cpName').value = status.companyName || '';
    Object.entries(CP_FIELDS).forEach(([k, id]) => { $(id).value = (cp.branch && cp.branch[k]) || ''; });
    if (!cp.branch) $('cpLegal').value = status.companyName || '';
    $('cpStates').innerHTML = (docSettings.states || []).map((st) => `<option value="${escapeHtml(st)}">`).join('');
    loadBrandPreview('logo', Boolean(docSettings.settings.seller_logo_file));
    loadBrandPreview('signature', Boolean(docSettings.settings.seller_signature_file));
    window.LiscoSaveState?.reset(form);
  }

  $('cpDiscardBtn').addEventListener('click', () => loadCompanyProfile().catch((err) => showToast(err.message, true)));

  $('companyProfileForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.currentTarget;
    const errBox = form.querySelector('[data-el="error"]');
    const btn = $('cpSaveBtn');
    errBox.classList.add('hidden');
    const companyName = $('cpName').value.trim();
    if (!companyName || !$('cpLegal').value.trim()) {
      errBox.textContent = 'Company name and legal name are needed.';
      errBox.classList.remove('hidden');
      return;
    }
    btn.disabled = true;
    try {
      const body = Object.fromEntries(Object.entries(CP_FIELDS).map(([k, id]) => [k, $(id).value.trim()]));
      body.gstin = body.gstin.toUpperCase();
      if (cp.branch) await api(`/api/sales-setup/branches/${cp.branch.id}`, { method: 'PUT', body: JSON.stringify(body) });
      else await api('/api/sales-setup/branches', { method: 'POST', body: JSON.stringify({ ...body, name: 'Head office' }) });
      const st = await api('/api/channels/settings', { method: 'PUT', body: JSON.stringify({ companyName }) });
      state.companyName = st.companyName || companyName;
      $('companyBrandLabel').textContent = state.companyName;
      renderAccountChrome();
      showToast('Company profile saved');
      await loadCompanyProfile();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove('hidden');
    } finally {
      btn.disabled = false;
    }
  });

  document.querySelectorAll('[data-brand-upload]').forEach((input) => {
    input.addEventListener('change', async () => {
      const file = input.files && input.files[0];
      input.value = '';
      if (!file) return;
      const kind = input.dataset.brandUpload;
      const fd = new FormData();
      fd.append('file', file);
      try {
        await api(`/api/documents/settings/branding/${kind}`, { method: 'POST', body: fd });
        showToast(kind === 'logo' ? 'Logo uploaded' : 'Signature uploaded');
        loadBrandPreview(kind, true);
        if (kind === 'logo') loadCompanyLogo();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });
  document.querySelectorAll('[data-brand-remove]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const kind = btn.dataset.brandRemove;
      confirmAction(`Remove the ${kind}?`, `New PDFs will be made without the ${kind}.`, 'Remove', async () => {
        try {
          await api(`/api/documents/settings/branding/${kind}`, { method: 'DELETE' });
          loadBrandPreview(kind, false);
          if (kind === 'logo') loadCompanyLogo();
        } catch (err) {
          showToast(err.message, true);
        }
      });
    });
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
    $('kpiOpenConversations').textContent = data.kpis.openConversations || 0;
    $('kpiAwaitingReply').textContent = data.kpis.awaitingReply || 0;
    $('kpiWelcomeFailed').textContent = data.kpis.welcomeFailed || 0;
    // Highlighted only when something actually failed; a red zero reads as an alarm.
    $('kpiCardWelcomeFailed').classList.toggle('has-value', Number(data.kpis.welcomeFailed || 0) > 0);

    renderCaptureDonut($('dashCaptureChart'), data.scanBreakdown || {});
    renderDailyColumns($('dashDailyChart'), data.dailyStats || []);

    const tbody = $('dashRecentTableBody');
    tbody.innerHTML = (data.recentEnquiries || [])
      .map((e) => `
        <tr>
          <td class="tabular"><span class="badge badge-code">${escapeHtml(e.enquiry_code)}</span></td>
          <td><strong class="clamp-2" style="color:var(--text-primary);" title="${escapeHtml(e.company_name)}">${escapeHtml(e.company_name)}</strong><div class="clamp-2" style="font-size:12px; color:var(--text-muted);">${escapeHtml(e.contact_name)}</div></td>
          <td>${escapeHtml(e.exhibition_name)}</td>
          <td>${escapeHtml(e.salesperson_name)}</td>
          <td class="tabular" style="font-size:12px; color:var(--text-muted);">${escapeHtml((e.created_at || '').slice(0, 16))}</td>
        </tr>
      `)
      .join('') || '<tr><td colspan="5" class="empty-state">No enquiries captured for the selected filters.</td></tr>';
  }


  // Dashboard charts: one donut (how leads were captured) and one column chart (enquiries per day).
  const CAPTURE_PARTS = [
    { key: 'qr', label: 'QR scan', color: 'var(--brand-600)' },
    { key: 'ocr', label: 'Card photo (OCR)', color: '#0E9384' },
    { key: 'manual', label: 'Typed by hand', color: '#A8A29E' },
  ];
  function renderCaptureDonut(box, sb) {
    renderDonut(box, CAPTURE_PARTS.map((p) => ({ ...p, value: Number(sb[p.key] || 0) })), {
      caption: 'leads', label: 'Leads by capture method', onPick: (key) => drillToEnquiries({ scanMethod: key }),
    });
  }

  // A donut with a legend. parts: [{ key, label, color, value }]. With onPick, the arcs and legend
  // rows are buttons; empty shows a message instead of an empty ring; footer goes under the legend.
  function renderDonut(box, parts, { caption = '', label = '', onPick = null, empty = '', footer = '' } = {}) {
    const total = parts.reduce((n, p) => n + p.value, 0);
    if (!total && empty) {
      box.innerHTML = `<div class="rep-empty">${escapeHtml(empty)}</div>`;
      return;
    }
    const R = 54, C = 2 * Math.PI * R;
    const shown = parts.filter((p) => p.value > 0);
    const gap = shown.length > 1 ? 2 : 0;
    let offset = 0;
    const arcs = shown.map((p) => {
      const len = (p.value / total) * C;
      const arc = `<circle class="donut-arc${onPick ? '' : ' donut-arc-static'}" data-pick="${p.key}" cx="70" cy="70" r="${R}" fill="none" stroke="${p.color}" stroke-width="18"
        stroke-dasharray="${Math.max(len - gap, 0.5)} ${C}" stroke-dashoffset="${-offset}" transform="rotate(-90 70 70)"><title>${escapeHtml(p.label)}: ${p.value}</title></circle>`;
      offset += len;
      return arc;
    }).join('');
    const row = (p) => `
      <span class="donut-dot" style="background:${p.color}"></span>
      <span class="donut-label">${escapeHtml(p.label)}</span>
      <span class="donut-num tabular">${p.value}</span>
      <span class="donut-pct tabular">${total ? Math.round((p.value / total) * 100) : 0}%</span>`;
    box.innerHTML = `
      <div class="donut-wrap">
        <svg class="donut" viewBox="0 0 140 140" role="img" aria-label="${escapeHtml(label)}, ${total} in total">
          <circle cx="70" cy="70" r="${R}" fill="none" stroke="var(--border, #E7E3DC)" stroke-width="18"></circle>
          ${arcs}
          <text x="70" y="68" text-anchor="middle" class="donut-total">${total}</text>
          <text x="70" y="86" text-anchor="middle" class="donut-caption">${escapeHtml(caption)}</text>
        </svg>
        <div class="donut-side">
          <ul class="donut-legend">
            ${parts.map((p) => (onPick
              ? `<li><button type="button" data-pick="${p.key}">${row(p)}</button></li>`
              : `<li><div class="donut-row">${row(p)}</div></li>`)).join('')}
          </ul>
          ${footer}
        </div>
      </div>`;
    if (onPick) box.querySelectorAll('[data-pick]').forEach((el) => el.addEventListener('click', () => onPick(el.dataset.pick)));
  }

  function renderDailyColumns(box, daily) {
    const byDay = new Map(daily.map((d) => [String(d.day), Number(d.enquiry_count || 0)]));
    // Ends on the "To" date when one is set, otherwise today; zero days are shown so gaps are visible.
    const endStr = $('dashDateTo').value || new Date().toISOString().slice(0, 10);
    const end = new Date(`${endStr}T00:00:00Z`);
    const days = [];
    for (let i = 13; i >= 0; i -= 1) {
      const d = new Date(end.getTime() - i * 86400000).toISOString().slice(0, 10);
      days.push({ day: d, value: byDay.get(d) || 0 });
    }
    const max = Math.max(1, ...days.map((d) => d.value));
    const total = days.reduce((n, d) => n + d.value, 0);
    const fmt = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
    box.innerHTML = `
      <div class="cols-summary"><strong class="tabular">${total}</strong> enquiries in these 14 days</div>
      <div class="cols" role="img" aria-label="Enquiries per day for the last 14 days">
        ${days.map((d, i) => `
          <button type="button" class="col" data-day="${d.day}" title="${fmt(d.day)}: ${d.value} ${d.value === 1 ? 'enquiry' : 'enquiries'}">
            <span class="col-plot">
              <span class="col-val tabular">${d.value || ''}</span>
              <span class="col-bar" style="height:${d.value ? Math.max(3, (d.value / max) * 85) : 0}%"></span>
            </span>
            <span class="col-day">${i % 2 === 1 ? fmt(d.day) : '&nbsp;'}</span>
          </button>`).join('')}
      </div>`;
    box.querySelectorAll('[data-day]').forEach((el) => el.addEventListener('click', () => drillToEnquiries({ dateFrom: el.dataset.day, dateTo: el.dataset.day })));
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

  // Opens Enquiries with the given filters. Exhibition and dates not given come from the dashboard's
  // filters; a caller that passes them (even empty, like Reports) gets exactly those.
  function drillToEnquiries(filters = {}) {
    const given = (key, fallback) => (key in filters ? String(filters[key] || '') : fallback);
    $('enqFilterSearch').value = '';
    $('enqFilterSalesperson').value = filters.salespersonId || '';
    $('enqFilterProduct').value = filters.productId || '';
    $('enqFilterExhibition').value = given('exhibitionId', $('dashExhibitionFilter').value || '');
    $('enqFilterFrom').value = given('dateFrom', $('dashDateFrom').value || '');
    $('enqFilterTo').value = given('dateTo', $('dashDateTo').value || '');
    $('enqFilterWelcome').value = filters.welcomeStatus || '';
    $('enqFilterStatus').value = filters.status || '';
    $('enqFilterScan').value = filters.scanMethod || '';
    state.enqPage = 1;
    switchView('enquiries');
  }

  $('kpiCardTotal').addEventListener('click', () => drillToEnquiries());
  $('kpiCardToday').addEventListener('click', () => {
    const t = new Date().toISOString().slice(0, 10);
    drillToEnquiries({ dateFrom: t, dateTo: t });
  });
  $('kpiCardConversations').addEventListener('click', () => switchView('inbox', 'whatsapp'));
  $('kpiCardWelcomeFailed').addEventListener('click', () => drillToEnquiries({ welcomeStatus: 'failed' }));

  // Long lists show the first BAR_LIMIT rows with a button for the rest, so one card cannot fill the page.
  const BAR_LIMIT = 8;
  function renderBars(container, items, showAll = false, opts = {}) {
    if (!items.length) {
      container.innerHTML = '<div class="empty-state" style="padding:18px;">No records available for this selection.</div>';
      return;
    }
    const maxVal = opts.relativeTo || Math.max(1, ...items.map((i) => i.value));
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
        <div class="bar-track"><div class="bar-fill" style="width:${pct}%;${item.color ? `background:${item.color};` : ''}"></div></div>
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
      more.addEventListener('click', () => renderBars(container, items, !showAll, opts));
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

  // Welcome message status on WhatsApp and email, as two small badges.
  function welcomeCellHtml(w) {
    const part = (label, st) => {
      const status = (st && st.status) || 'not_sent';
      const map = {
        sent: ['badge-green', 'sent'], delivered: ['badge-green', 'delivered'], read: ['badge-green', 'read'],
        failed: ['badge-soft-red', 'failed'], pending: ['badge-amber', 'sending'],
      };
      const [cls, text] = map[status] || ['badge-gray', 'not sent'];
      return `<span class="badge ${cls}" title="${label} welcome: ${text}${st && st.error ? ` (${escapeHtml(st.error)})` : ''}">${label} ${text}</span>`;
    };
    w = w || {};
    return `<div class="welcome-cell">${part('WA', w.whatsapp)}${part('Email', w.email)}</div>`;
  }

  // 2. ENQUIRIES
  function getEnquiryQueryString(includePaging = true) {
    const params = new URLSearchParams();
    if ($('enqFilterSearch').value.trim()) params.set('search', $('enqFilterSearch').value.trim());
    if ($('enqFilterSalesperson').value) params.set('salespersonId', $('enqFilterSalesperson').value);
    if ($('enqFilterProduct').value) params.set('productId', $('enqFilterProduct').value);
    if ($('enqFilterExhibition').value) params.set('exhibitionId', $('enqFilterExhibition').value);
    if ($('enqFilterWelcome').value) params.set('welcomeStatus', $('enqFilterWelcome').value);
    if ($('enqFilterScan').value) params.set('scanMethod', $('enqFilterScan').value);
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
            <td>${welcomeCellHtml(e.welcome)}</td>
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
  ['enqFilterSalesperson', 'enqFilterProduct', 'enqFilterExhibition', 'enqFilterWelcome', 'enqFilterStatus', 'enqFilterScan', 'enqFilterFrom', 'enqFilterTo'].forEach((id) => {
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
    ['enqFilterSearch', 'enqFilterSalesperson', 'enqFilterProduct', 'enqFilterExhibition', 'enqFilterWelcome', 'enqFilterStatus', 'enqFilterScan', 'enqFilterFrom', 'enqFilterTo'].forEach((id) => {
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
        <div class="prod-add-row" data-save-ignore>
          <select id="prodAddSelect" class="form-control" aria-label="Product to add">${options || '<option value="">No more products in the catalog</option>'}</select>
          <input type="number" id="prodAddQty" class="form-control" min="1" max="100000" step="1" value="1" aria-label="Quantity to add" />
          <button type="button" class="btn btn-secondary btn-sm" id="prodAddBtn">Add</button>
        </div>
        <div class="prod-total" id="prodLinesTotal"></div>
        <div style="display:flex; gap:8px; margin-top:10px;">
          <button type="submit" class="btn btn-primary btn-sm" id="saveProdLinesBtn">Save products</button>
          <button type="button" class="btn btn-secondary btn-sm" id="cancelProdLinesBtn" data-guard-close>Cancel</button>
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
    // The form is drawn again after every add / remove, so it says itself whether the lines differ.
    const linesKey = () => JSON.stringify(lines.map((l) => [l.product_id, Number(l.quantity), l.requirement_notes || '']));
    const startKey = linesKey();

    const render = () => {
      section.innerHTML = `
        <div class="section-head"><span>Edit products</span></div>
        ${productLineEditorHtml(lines)}`;
      $('prodLinesTotal').innerHTML = productLinesTotalText(lines);
      window.LiscoSaveState?.ready($('prodLinesForm'), linesKey() !== startKey);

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
    window.LiscoPanels.opening('enquiry', id);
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
        ${conversationsPanelHtml(e)}
        <div class="grid-2" style="margin-bottom:14px;">
          <div>
            <div class="form-label">Lead Status</div>
            <div style="display:flex; gap:8px;" data-save-root>
              <select id="detailStatusSelect" class="form-control">
                ${['new', 'contacted', 'qualified', 'closed'].map((s) => `<option value="${s}" ${e.status === s ? 'selected' : ''}>${s.toUpperCase()}</option>`).join('')}
              </select>
              <button type="button" class="btn btn-primary btn-sm" id="saveEnqStatusBtn" data-save-btn>Save</button>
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
    `, { key: 'enquiry', id: Number(id) });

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

    wireConversationsPanel(e, id);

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
    window.LiscoPanels.opening('salesperson', id);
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
    `, { key: 'salesperson', id: Number(id) });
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
        <div><span>WhatsApp welcome</span><b>${Number(ex.wa_welcome_enabled ?? 1) ? escapeHtml(ex.welcome_template_label || 'Default') : '<span class="welcome-off">Off</span>'}</b></div>
        <div><span>Welcome email</span><b>${Number(ex.email_welcome_enabled ?? 1) ? escapeHtml(ex.email_template_label || 'Default') : '<span class="welcome-off">Off</span>'}</b></div>
        <div><span>Enquiries captured</span><b class="tabular">${Number(ex.enquiry_count || 0)}</b></div>
      </div>
      <div class="section-head"><span>Assigned team (${reps.length})</span></div>
      ${cellListHtml(reps, (r) => `<span class="cell-chip">${escapeHtml(r.name)}</span>`, 8) || '<div class="cell-empty">No salespeople assigned yet.</div>'}
      <div style="display:flex; gap:8px; margin-top:18px; flex-wrap:wrap;">
        <button type="button" class="btn btn-primary btn-sm" id="exDrawerEditBtn">Edit exhibition</button>
        <button type="button" class="btn btn-secondary btn-sm" id="exDrawerEnqBtn">View its enquiries</button>
      </div>
    `, { key: 'exhibition', id: Number(ex.id) });
    $('exDrawerEditBtn').addEventListener('click', () => { closeDrawer(); openExhibitionModal(ex); });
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
    if (!state.etLoaded) {
      try {
        const res = await api('/api/channels/email-templates');
        state.emailTemplates = res.templates || [];
        state.emailFields = res.fields || {};
      } catch {
        state.emailTemplates = [];
      }
    }
    const isEdit = !!ex;
    const waOn = !ex || Number(ex.wa_welcome_enabled ?? 1) === 1;
    const emailOn = !ex || Number(ex.email_welcome_enabled ?? 1) === 1;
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
        <div class="ex-form-cols">
          <div class="ex-form-col">
            <h4 class="ex-form-heading">Exhibition details</h4>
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
              <label class="form-label">Assign Salespeople</label>
              <div style="padding:10px; border:1px solid var(--border-subtle); border-radius:var(--radius-sm); max-height:130px; overflow-y:auto;">${spChecks}</div>
            </div>
          </div>
          <div class="ex-form-col">
            <h4 class="ex-form-heading">Welcome messages</h4>
            <div class="welcome-switch-card${waOn ? '' : ' is-off'}" id="exWaCard">
              <div class="welcome-switch-head">
                <div>
                  <div class="welcome-switch-title">WhatsApp welcome</div>
                  <div class="welcome-switch-sub">Sent when a visitor who agreed to be contacted is saved.</div>
                </div>
                <button type="button" class="toggle-switch${waOn ? ' on' : ''}" id="exWaOn" role="switch" aria-checked="${waOn}" aria-label="Send WhatsApp welcome"><span></span></button>
              </div>
              <div class="welcome-switch-body">
                <label class="form-label" for="exWelcome">Message</label>
                <select id="exWelcome" class="form-control">${welcomeOptionsHtml(ex?.welcome_template_id)}</select>
                <p class="field-hint">Manage them under Templates → WhatsApp.</p>
              </div>
              <p class="welcome-switch-offnote">Off: visitors from this exhibition won't get a WhatsApp welcome.</p>
            </div>
            <div class="welcome-switch-card${emailOn ? '' : ' is-off'}" id="exEmailCard">
              <div class="welcome-switch-head">
                <div>
                  <div class="welcome-switch-title">Welcome email</div>
                  <div class="welcome-switch-sub">Sent to visitors who gave an email address.</div>
                </div>
                <button type="button" class="toggle-switch${emailOn ? ' on' : ''}" id="exEmailOn" role="switch" aria-checked="${emailOn}" aria-label="Send welcome email"><span></span></button>
              </div>
              <div class="welcome-switch-body">
                <label class="form-label" for="exEmailWelcome">Email</label>
                <select id="exEmailWelcome" class="form-control">${emailOptionsHtml(ex?.email_template_id)}</select>
                <p class="field-hint">Manage them under Templates → Email.</p>
              </div>
              <p class="welcome-switch-offnote">Off: visitors from this exhibition won't get a welcome email.</p>
            </div>
          </div>
        </div>
        <div class="ex-form-foot">
          <button type="button" class="btn btn-secondary" id="exCancelBtn" data-guard-close>Cancel</button>
          <button type="submit" id="exSubmitBtn" class="btn btn-primary">${isEdit ? 'Update Exhibition' : 'Create Exhibition'}</button>
        </div>
      </form>
    `, { size: 'wide' });
    $('exCancelBtn').addEventListener('click', closeModal);

    [['exWaOn', 'exWaCard'], ['exEmailOn', 'exEmailCard']].forEach(([btnId, cardId]) => {
      $(btnId).addEventListener('click', () => {
        const on = $(btnId).getAttribute('aria-checked') !== 'true';
        $(btnId).setAttribute('aria-checked', String(on));
        $(btnId).classList.toggle('on', on);
        $(cardId).classList.toggle('is-off', !on);
      });
    });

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
        email_template_id: $('exEmailWelcome').value || null,
        wa_welcome_enabled: $('exWaOn').getAttribute('aria-checked') === 'true',
        email_welcome_enabled: $('exEmailOn').getAttribute('aria-checked') === 'true',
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

  const prodLists = { products: null, categories: null };
  const priceOf = (p) => Number(p.unit_price || 0);

  async function loadProductsAndCategories() {
    await preloadLookups();
    renderProductsTable();
    renderCategoriesTable();
  }

  function renderProductsTable() {
    if (!prodLists.products) {
      prodLists.products = window.LiscoList.create($('productsList'), {
        searchId: 'adminProdSearch',
        tbodyId: 'productsTableBody',
        searchPlaceholder: 'Search products or SKU',
        filters: [
          { key: 'category', label: 'Category', type: 'select', options: () => [['', 'All categories'], ['none', 'Uncategorized'], ...state.categories.map((c) => [String(c.id), c.name])] },
          { key: 'status', label: 'Status', type: 'select', default: '', options: [['', 'Active and archived'], ['active', 'Active only'], ['archived', 'Archived only']] },
        ],
        exportName: 'products',
        actions: [
          { label: 'Import CSV', icon: 'upload', id: 'importProductsBtn', onClick: () => window.LiscoSalesAdmin.importWizard('products', loadProductsAndCategories) },
          { label: '+ Add product', primary: true, id: 'openNewProductBtn', onClick: () => openProductModal(null) },
        ],
        columns: [
          { label: 'Product', html: (p) => `<div class="fl-name"><img class="fl-thumb" src="${safeImgUrl(p.image_url)}" alt="" /><div><strong>${escapeHtml(p.name)}</strong><div class="cell-sub tabular">SKU: ${escapeHtml(p.sku)}</div></div></div>`,
            text: (p) => p.name, sort: (p) => p.name },
          { label: 'SKU', exportOnly: true, text: (p) => p.sku || '' },
          { label: 'Category', html: (p) => `<span class="badge badge-gray">${escapeHtml(p.category_name || 'Uncategorized')}</span>`, text: (p) => p.category_name || '', sort: (p) => p.category_name || '' },
          { label: 'HSN', cls: 'tabular', html: (p) => escapeHtml(p.hsn_code) || '<span class="cell-sub">&mdash;</span>', text: (p) => p.hsn_code || '', sort: (p) => p.hsn_code || '' },
          { label: 'GST', cls: 'num tabular', html: (p) => (p.gst_rate === null || p.gst_rate === undefined || p.gst_rate === '' ? '<span class="cell-sub">&mdash;</span>' : `${Number(p.gst_rate)}%`),
            text: (p) => p.gst_rate ?? '', sort: (p) => (p.gst_rate === null || p.gst_rate === undefined || p.gst_rate === '' ? '' : Number(p.gst_rate)) },
          { label: 'Price / Unit', cls: 'num tabular', html: (p) => `₹${priceOf(p).toLocaleString('en-IN')} / ${escapeHtml(p.unit_label || 'Unit')}`, text: priceOf, sort: priceOf },
          { label: 'Unit', exportOnly: true, text: (p) => p.unit_label || 'Unit' },
          { label: 'Status', html: (p) => `<span class="badge ${p.is_active ? 'badge-green' : 'badge-gray'}">${p.is_active ? 'Active' : 'Archived'}</span>`, text: (p) => (p.is_active ? 'Active' : 'Archived'), sort: (p) => (p.is_active ? 0 : 1) },
          { label: '', cls: 'num', html: (p) => `<div class="row-actions">
              <button type="button" class="btn btn-secondary btn-sm edit-prod-btn" data-id="${p.id}">Edit</button>
              ${p.is_active ? `<button type="button" class="btn btn-outline btn-sm del-prod-btn" data-id="${p.id}">Remove</button>` : ''}
            </div>` },
        ],
        rowAttrs: (p) => `class="row-open" data-row-id="${p.id}" tabindex="0" aria-label="Open product ${escapeHtml(p.name)}"`,
        load: (st) => {
          const q = st.search.toLowerCase();
          const f = st.active();
          return state.products.filter((p) => (!q || p.name.toLowerCase().includes(q) || (p.sku || '').toLowerCase().includes(q))
            && (!f.category || (f.category === 'none' ? !p.category_id : String(p.category_id) === f.category))
            && (!f.status || (f.status === 'active') === Boolean(p.is_active)));
        },
        empty: (st) => (st.search || Object.values(st.active()).some(Boolean) ? 'No products match.' : 'No products yet. Use <b>+ Add product</b> or <b>Import CSV</b>.'),
        onRender: (tbody) => wireRowClicks(tbody, openProductDrawer),
      });
      const tbody = prodLists.products.tbody;
      tbody.addEventListener('click', (e) => {
        const edit = e.target.closest('.edit-prod-btn');
        const del = e.target.closest('.del-prod-btn');
        const prod = (edit || del) && state.products.find((x) => x.id === Number((edit || del).dataset.id));
        if (!prod) return;
        if (edit) { openProductModal(prod); return; }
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
    }
    prodLists.products.reload();
  }

  async function openProductDrawer(id) {
    window.LiscoPanels.opening('product', id);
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
      `, { key: 'product', id: Number(id) });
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

  async function openProductModal(prod) {
    const isEdit = !!prod;
    let taxes = [];
    try { taxes = (await api('/api/sales-setup/taxes')).taxes.filter((t) => t.isActive || (prod && t.id === prod.tax_template_id)); } catch { /* fall back to plain rates */ }
    const currentTax = prod ? (taxes.find((t) => t.id === prod.tax_template_id) || taxes.find((t) => t.rate === Number(prod.gst_rate))) : taxes.find((t) => t.isDefault);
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
            <label class="form-label" for="pGst">GST rate</label>
            ${taxes.length
              ? `<select id="pGst" class="form-control" data-tax-select>${taxes.map((t) => `<option value="${t.id}" ${currentTax && currentTax.id === t.id ? 'selected' : ''}>${escapeHtml(t.name)}</option>`).join('')}</select>
                 <span class="form-help">Rates are managed in Settings &rsaquo; GST rates</span>`
              : `<select id="pGst" class="form-control">${[0, 0.25, 3, 5, 12, 18, 28, 40].map((r) => `<option value="${r}" ${Number(prod?.gst_rate ?? 18) === r ? 'selected' : ''}>${r}%</option>`).join('')}</select>`}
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
      if ($('pGst').hasAttribute('data-tax-select')) fd.append('tax_template_id', $('pGst').value);
      else fd.append('gst_rate', $('pGst').value);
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
    if (!prodLists.categories) {
      prodLists.categories = window.LiscoList.create($('categoriesList'), {
        tbodyId: 'categoriesTableBody',
        searchPlaceholder: 'Search categories',
        exportName: 'product-categories',
        actions: [{ label: '+ Add category', primary: true, id: 'openNewCategoryBtn', onClick: () => openCategoryModal(null) }],
        columns: [
          { label: 'Category', html: (c) => `<strong>${escapeHtml(c.name)}</strong>`, text: (c) => c.name, sort: (c) => c.name },
          { label: 'Description', html: (c) => escapeHtml(c.description || '') || '<span class="cell-sub">&mdash;</span>', text: (c) => c.description || '', sort: (c) => c.description || '' },
          { label: 'Products', cls: 'num tabular', html: (c) => String(Number(c.product_count || 0)), text: (c) => Number(c.product_count || 0), sort: (c) => Number(c.product_count || 0) },
          { label: '', cls: 'num', html: (c) => `<div class="row-actions">
              <button type="button" class="btn btn-secondary btn-sm edit-cat-btn" data-id="${c.id}">Edit</button>
              <button type="button" class="btn btn-outline btn-sm del-cat-btn" data-id="${c.id}">Delete</button>
            </div>` },
        ],
        load: (st) => {
          const q = st.search.toLowerCase();
          return state.categories.filter((c) => !q || c.name.toLowerCase().includes(q) || (c.description || '').toLowerCase().includes(q));
        },
        empty: (st) => (st.search ? 'No categories match.' : 'No categories yet. Group products so salespeople find them quickly at the stall.'),
      });
      prodLists.categories.tbody.addEventListener('click', (e) => {
        const edit = e.target.closest('.edit-cat-btn');
        const del = e.target.closest('.del-cat-btn');
        const c = (edit || del) && state.categories.find((x) => x.id === Number((edit || del).dataset.id));
        if (!c) return;
        if (edit) { openCategoryModal(c); return; }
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
    }
    prodLists.categories.reload();
  }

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

  // 6. CONVERSATIONS: built-in WhatsApp + email inbox, templates, saved replies, channel settings
  const inboxUi = { mounted: false, channel: '', liveBound: false };

  function setSideCount(id, n) {
    const el = $(id);
    if (!el) return;
    el.textContent = n > 99 ? '99+' : String(n || 0);
    el.classList.toggle('hidden', !n);
  }

  function renderConversationCounts(sum) {
    if (!sum) return;
    const by = sum.unreadByChannel || {};
    setSideCount('navConvUnread', Number(sum.unread || 0));
    setSideCount('navCountWa', by.whatsapp || 0);
    setSideCount('navCountEmail', by.email || 0);
  }

  function startConversations() {
    window.LiscoInbox.init({
      token: () => state.token,
      toast: (msg, isError) => showToast(msg, isError),
      user: state.user,
      onOpenEnquiry: (id) => openEnquiryDrawer(Number(id)),
      onNewDocument: (enquiryId) => window.LiscoDocs.openComposer({ type: 'quotation', enquiryId: Number(enquiryId) }),
    });
    if (!inboxUi.liveBound) {
      inboxUi.liveBound = true;
      window.LiscoInbox.live.on(renderConversationCounts);
    }
    window.LiscoInbox.live.connect();
    refreshChannelDot();
  }

  function stopConversations() {
    window.LiscoInbox.reset();
    inboxUi.mounted = false;
  }

  function loadInbox(channel) {
    const el = $('inboxMount');
    if (!inboxUi.mounted) {
      window.LiscoInbox.mount(el, {
        mode: 'admin', channel: channel || null, onOpenFromNotification: openConversation,
        onCurrentChange: (id) => { if (state.currentView === 'inbox') setUrl(routePath('inbox', state.inboxChannel, id), id ? 'push' : 'replace'); },
        onChannelChange: (ch, mode) => {
          const conv = mode === 'replace' ? window.LiscoInbox.current : null;
          switchView('inbox', ch, { url: mode, conv });
        },
      });
      inboxUi.mounted = true;
    } else {
      window.LiscoInbox.setChannel(channel || null);
    }
  }

  function openConversation(id) {
    closeDrawer();
    switchView('inbox', state.inboxChannel || 'whatsapp');
    window.LiscoInbox.open(Number(id));
  }

  // Welcome status of one visitor on one channel.
  const WELCOME_STATUS = {
    sent: ['badge-green', 'Sent'],
    delivered: ['badge-green', 'Delivered'],
    read: ['badge-green', 'Read'],
    failed: ['badge-soft-red', 'Failed'],
    pending: ['badge-amber', 'Sending'],
    skipped: ['badge-gray', 'Not sent'],
    not_sent: ['badge-gray', 'Not sent'],
  };
  const WELCOME_DONE = ['sent', 'delivered', 'read'];

  function conversationsPanelHtml(e) {
    const w = e.welcome || { whatsapp: { status: e.wa_status }, email: { status: e.email_status } };
    const convs = e.conversations || [];
    const row = (channel, label, iconName, contact, st) => {
      const status = st.status || 'not_sent';
      const [cls, text] = WELCOME_STATUS[status] || WELCOME_STATUS.not_sent;
      const conv = convs.find((c) => c.channel === channel);
      const canSend = contact && !WELCOME_DONE.includes(status) && status !== 'pending';
      return `
        <div class="conv-row">
          <div class="conv-row-main">
            <span class="conv-row-icon conv-row-${channel}">${window.LeadProIcon ? window.LeadProIcon(iconName) : ''}</span>
            <div class="conv-row-text">
              <div class="conv-row-title">${label} <span class="badge ${cls}">Welcome: ${escapeHtml(text)}</span></div>
              <div class="conv-row-sub ${status === 'failed' ? 'is-error' : ''}">${escapeHtml(status === 'failed' || status === 'skipped' ? (st.error || (contact ? '' : 'No address')) : (contact || `No ${channel === 'email' ? 'email address' : 'number'}`))}</div>
            </div>
          </div>
          <div class="conv-row-actions">
            ${contact ? `<button type="button" class="btn btn-primary btn-sm conv-open-btn" data-channel="${channel}">${conv ? 'Open chat' : 'Start chat'}</button>` : ''}
            ${canSend ? `<button type="button" class="btn btn-secondary btn-sm conv-welcome-btn" data-channel="${channel}">${status === 'failed' ? 'Retry welcome' : 'Send welcome'}</button>` : ''}
          </div>
        </div>`;
    };
    return `
      <div class="conv-panel">
        <div class="conv-panel-title">Conversations</div>
        ${row('whatsapp', 'WhatsApp', 'whatsapp', e.whatsapp_number || e.mobile || '', w.whatsapp || {})}
        ${row('email', 'Email', 'mail', e.email || '', w.email || {})}
      </div>`;
  }

  function wireConversationsPanel(e, id) {
    document.querySelectorAll('.conv-open-btn').forEach((btn) => btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const convId = await window.LiscoInbox.conversationForEnquiry(Number(id), btn.dataset.channel);
        openConversation(convId);
      } catch (err) {
        showToast(err.message, true);
        btn.disabled = false;
      }
    }));
    document.querySelectorAll('.conv-welcome-btn').forEach((btn) => btn.addEventListener('click', () => {
      const ch = btn.dataset.channel;
      const what = ch === 'email' ? 'welcome email' : 'WhatsApp welcome';
      confirmAction(`Send the ${what}?`, `${e.contact_name || 'This visitor'} gets the ${what} for their exhibition now.`, 'Send', async () => {
        btn.disabled = true;
        try {
          const res = await api(`/api/channels/enquiries/${id}/welcome`, { method: 'POST', body: JSON.stringify({ channel: ch }) });
          const st = res.welcome && res.welcome[ch];
          if (st && st.status === 'failed') showToast(st.error || 'It could not be sent', true);
          else if (st && st.status === 'skipped') showToast(st.error || 'Not sent', true);
          else showToast(ch === 'email' ? 'Welcome email sent' : 'WhatsApp welcome sent');
          openEnquiryDrawer(Number(id));
        } catch (err) {
          showToast(err.message, true);
          btn.disabled = false;
        }
      });
    }));
  }

  // Channel settings
  async function channelStatus() {
    return api('/api/channels/status');
  }

  async function refreshChannelDot() {
    try {
      const st = await channelStatus();
      $('navChannelDot').classList.toggle('hidden', Boolean(st.whatsapp.configured && st.email.canSend));
    } catch {
      // not important
    }
  }

  function kvHtml(rows) {
    return rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('');
  }

  async function loadIntegrations() {
    let st;
    try {
      st = await channelStatus();
    } catch (err) {
      showToast(err.message, true);
      return;
    }
    const wa = st.whatsapp || {};
    const waBadge = $('waStatusBadge');
    if (!wa.configured) { waBadge.className = 'badge badge-gray'; waBadge.textContent = 'Not set up'; }
    else if (wa.error) { waBadge.className = 'badge badge-soft-red'; waBadge.textContent = 'Not reachable'; }
    else if (wa.health === 'BLOCKED' || (wa.healthProblems && wa.healthProblems.length)) { waBadge.className = 'badge badge-amber'; waBadge.textContent = wa.health === 'BLOCKED' ? 'Blocked by Meta' : 'Limited'; }
    else { waBadge.className = 'badge badge-green'; waBadge.textContent = 'Connected'; }
    $('waStatusList').innerHTML = kvHtml(wa.configured ? [
      ['Number', wa.phone || wa.phoneNumberId || '—'],
      ['Business name', wa.name || '—'],
      ['Quality', wa.quality || '—'],
      ['Can send', wa.health || (wa.error ? 'Unknown' : '—')],
      ['Templates', `${wa.approvedCount || 0} approved of ${wa.templateCount || 0}`],
      ['Webhook (paste in Meta)', st.webhookUrl || 'Set PUBLIC_BASE_URL in .env first'],
      ['Webhook security', wa.webhookReady ? 'App secret and verify token set' : 'Set WHATSAPP_APP_SECRET and WHATSAPP_VERIFY_TOKEN'],
    ] : [
      ['Status', 'Add WHATSAPP_PHONE_NUMBER_ID and WHATSAPP_ACCESS_TOKEN to .env and restart LISCO'],
    ]);
    const problems = [...(wa.error ? [wa.error] : []), ...(wa.healthProblems || [])];
    $('waProblems').innerHTML = problems.map((p) => `<div>${escapeHtml(p)}</div>`).join('');
    $('waProblems').classList.toggle('hidden', !problems.length);
    $('waSyncTemplatesBtn').disabled = !wa.templatesEnabled;

    const em = st.email || {};
    const emBadge = $('emailStatusBadge');
    if (!em.canSend) { emBadge.className = 'badge badge-gray'; emBadge.textContent = 'Not set up'; }
    else if (em.lastError) { emBadge.className = 'badge badge-amber'; emBadge.textContent = 'Check settings'; }
    else { emBadge.className = 'badge badge-green'; emBadge.textContent = em.canReceive ? 'Sending and receiving' : 'Sending only'; }
    $('emailStatusList').innerHTML = kvHtml(em.canSend ? [
      ['Mailbox', em.address || '—'],
      ['Sender name', em.fromName || '—'],
      ['Sends with', em.smtpHost || '—'],
      ['Reads replies with', em.imapHost ? `${em.imapHost}, every ${em.pollSeconds}s` : 'Not set (EMAIL_IMAP_HOST): replies are not read'],
      ['Last check', em.lastPollAt ? new Date(em.lastPollAt).toLocaleString() : 'Not yet'],
      ...(em.lastError ? [['Last error', em.lastError]] : []),
    ] : [
      ['Status', 'Add EMAIL_SMTP_HOST, EMAIL_USER and EMAIL_PASSWORD to .env and restart LISCO'],
    ]);
    $('emailTestBtn').disabled = !em.canSend;
    $('emailPollBtn').disabled = !em.canReceive;
    if (!$('emailTestTo').value && state.user) $('emailTestTo').value = state.user.email || '';

    $('navChannelDot').classList.toggle('hidden', Boolean(wa.configured && em.canSend));
  }

  async function withBusy(btn, busyText, fn) {
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = busyText;
    try {
      await fn();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
  }

  $('waSyncTemplatesBtn').addEventListener('click', (ev) => withBusy(ev.currentTarget, 'Refreshing…', async () => {
    const res = await api('/api/channels/whatsapp/templates/sync', { method: 'POST' });
    window.LiscoInbox.invalidateTemplates();
    showToast(`${res.count} template${res.count === 1 ? '' : 's'} loaded from Meta`);
    await loadIntegrations();
  }));
  $('emailTestBtn').addEventListener('click', (ev) => withBusy(ev.currentTarget, 'Sending…', async () => {
    const res = await api('/api/channels/email/test', { method: 'POST', body: JSON.stringify({ to: $('emailTestTo').value.trim() }) });
    showToast(`Test email sent to ${res.to}`);
  }));
  $('emailPollBtn').addEventListener('click', (ev) => withBusy(ev.currentTarget, 'Checking…', async () => {
    const res = await api('/api/channels/email/poll', { method: 'POST' });
    showToast(res.imported ? `${res.imported} new email${res.imported === 1 ? '' : 's'}` : 'No new emails');
    await loadIntegrations();
  }));
  // Saved replies and labels
  async function loadCannedAndLabels() {
    const [c, l] = await Promise.all([api('/api/inbox/canned'), api('/api/inbox/labels')]);
    const nc = (c.canned || []).length;
    const nl = (l.labels || []).length;
    $('cannedCount').textContent = `${nc} saved repl${nc === 1 ? 'y' : 'ies'}`;
    $('labelCount').textContent = `${nl} label${nl === 1 ? '' : 's'}`;
    $('cannedTableBody').innerHTML = (c.canned || []).map((r) => `
      <tr>
        <td><code>/${escapeHtml(r.shortCode)}</code></td>
        <td><span class="clamp-2" title="${escapeHtml(r.content)}">${escapeHtml(r.content)}</span></td>
        <td><div style="display:flex; gap:6px; justify-content:flex-end;">
          <button type="button" class="btn btn-secondary btn-sm canned-edit" data-id="${r.id}">Edit</button>
          <button type="button" class="btn btn-outline btn-sm canned-del" data-id="${r.id}">Remove</button>
        </div></td>
      </tr>`).join('') || '<tr><td colspan="3" class="empty-state">No saved replies yet.</td></tr>';
    $('labelTableBody').innerHTML = (l.labels || []).map((r) => `
      <tr>
        <td><span class="label-pill" style="--label:${escapeHtml(r.color)}">${escapeHtml(r.name)}</span></td>
        <td class="tabular">${r.used} conversation${r.used === 1 ? '' : 's'}</td>
        <td><div style="display:flex; gap:6px; justify-content:flex-end;">
          <button type="button" class="btn btn-secondary btn-sm label-edit" data-id="${r.id}">Edit</button>
          <button type="button" class="btn btn-outline btn-sm label-del" data-id="${r.id}">Remove</button>
        </div></td>
      </tr>`).join('') || '<tr><td colspan="3" class="empty-state">No labels yet.</td></tr>';

    const byId = (list, id) => list.find((x) => x.id === Number(id));
    $('cannedTableBody').querySelectorAll('.canned-edit').forEach((b) => b.addEventListener('click', () => openCannedModal(byId(c.canned, b.dataset.id))));
    $('cannedTableBody').querySelectorAll('.canned-del').forEach((b) => b.addEventListener('click', () => {
      const r = byId(c.canned, b.dataset.id);
      confirmAction('Remove saved reply?', `/${r.shortCode} is removed for everyone.`, 'Remove', async () => {
        await api(`/api/inbox/canned/${r.id}`, { method: 'DELETE' });
        window.LiscoInbox.invalidateTemplates();
        showToast('Saved reply removed');
        loadCannedAndLabels();
      });
    }));
    $('labelTableBody').querySelectorAll('.label-edit').forEach((b) => b.addEventListener('click', () => openLabelModal(byId(l.labels, b.dataset.id))));
    $('labelTableBody').querySelectorAll('.label-del').forEach((b) => b.addEventListener('click', () => {
      const r = byId(l.labels, b.dataset.id);
      confirmAction('Remove label?', `"${r.name}" is taken off ${r.used} conversation${r.used === 1 ? '' : 's'}.`, 'Remove', async () => {
        await api(`/api/inbox/labels/${r.id}`, { method: 'DELETE' });
        window.LiscoInbox.reloadLabels();
        showToast('Label removed');
        loadCannedAndLabels();
      });
    }));
  }

  function openCannedModal(row) {
    openModal(row ? 'Edit saved reply' : 'Add saved reply', `
      <form id="cannedForm">
        <div class="form-group">
          <label class="form-label" for="cannedCode">Short code <span class="req">*</span></label>
          <input type="text" id="cannedCode" class="form-control" maxlength="40" required value="${escapeHtml(row?.shortCode || '')}" placeholder="e.g. address" />
          <p class="field-hint">Type /${escapeHtml(row?.shortCode || 'address')} in a reply to insert it. Letters, numbers, - and _.</p>
        </div>
        <div class="form-group">
          <label class="form-label" for="cannedText">Reply text <span class="req">*</span></label>
          <textarea id="cannedText" class="form-control" rows="6" maxlength="4000" required>${escapeHtml(row?.content || '')}</textarea>
        </div>
        <button type="submit" class="btn btn-primary btn-block" id="cannedSaveBtn">Save</button>
      </form>`);
    $('cannedForm').addEventListener('submit', (ev) => {
      ev.preventDefault();
      withBusy($('cannedSaveBtn'), 'Saving…', async () => {
        const body = JSON.stringify({ shortCode: $('cannedCode').value.trim(), content: $('cannedText').value.trim() });
        if (row) await api(`/api/inbox/canned/${row.id}`, { method: 'PUT', body });
        else await api('/api/inbox/canned', { method: 'POST', body });
        window.LiscoInbox.invalidateTemplates();
        closeModal();
        showToast('Saved reply saved');
        loadCannedAndLabels();
      });
    });
  }

  function openLabelModal(row) {
    openModal(row ? 'Edit label' : 'Add label', `
      <form id="labelForm">
        <div class="form-group">
          <label class="form-label" for="labelName">Name <span class="req">*</span></label>
          <input type="text" id="labelName" class="form-control" maxlength="40" required value="${escapeHtml(row?.name || '')}" placeholder="e.g. hot" />
        </div>
        <div class="form-group">
          <label class="form-label" for="labelColor">Colour</label>
          <input type="color" id="labelColor" class="form-control" style="height:40px; padding:4px;" value="${escapeHtml(row?.color || '#B3261E')}" />
        </div>
        <button type="submit" class="btn btn-primary btn-block" id="labelSaveBtn">Save</button>
      </form>`);
    $('labelForm').addEventListener('submit', (ev) => {
      ev.preventDefault();
      withBusy($('labelSaveBtn'), 'Saving…', async () => {
        const body = JSON.stringify({ name: $('labelName').value.trim(), color: $('labelColor').value });
        if (row) await api(`/api/inbox/labels/${row.id}`, { method: 'PUT', body });
        else await api('/api/inbox/labels', { method: 'POST', body });
        window.LiscoInbox.reloadLabels();
        closeModal();
        showToast('Label saved');
        loadCannedAndLabels();
      });
    });
  }

  $('cannedAddBtn').addEventListener('click', () => openCannedModal(null));
  $('labelAddBtn').addEventListener('click', () => openLabelModal(null));

  // Welcome emails
  state.emailTemplates = [];
  state.emailFields = {};

  const tplIcon = (n) => (window.LeadProIcon ? window.LeadProIcon(n) : '');

  async function loadEmailTemplates() {
    try {
      const res = await api('/api/channels/email-templates');
      state.emailTemplates = res.templates || [];
      state.emailFields = res.fields || {};
      state.etLoaded = true;
    } catch (err) {
      state.emailTemplates = [];
      showToast(err.message, true);
    }
    renderEmailTemplates();
  }

  function renderEmailTemplates() {
    const body = $('etTableBody');
    body.innerHTML = state.emailTemplates.map((t) => `
      <tr data-id="${t.id}" class="sa-click-row" title="Open the email">
        <td><span class="sa-name-cell"><strong>${escapeHtml(t.label)}</strong>${t.isDefault ? '<span class="badge badge-blue">Default</span>' : `<button type="button" class="sa-default-btn et-default" data-id="${t.id}" title="Use for every exhibition that has not chosen another">Set as default</button>`}</span></td>
        <td><span class="clamp-2">${escapeHtml(t.subject)}</span></td>
        <td class="tabular">${t.isDefault ? 'All other exhibitions' : `${t.exhibitionCount} exhibition${t.exhibitionCount === 1 ? '' : 's'}`}</td>
        <td class="num"><span class="sa-icon-actions">
          <button type="button" class="sa-icon-btn et-edit" data-id="${t.id}" title="Edit" aria-label="Edit ${escapeHtml(t.label)}">${tplIcon('edit')}</button>
          <button type="button" class="sa-icon-btn is-danger et-del" data-id="${t.id}" title="Delete" aria-label="Delete ${escapeHtml(t.label)}">${tplIcon('trash')}</button>
        </span></td>
      </tr>`).join('') || '<tr><td colspan="4" class="empty-state">No welcome emails yet. Click "+ Add welcome email".</td></tr>';
    const find = (id) => state.emailTemplates.find((x) => x.id === Number(id));
    body.querySelectorAll('tr[data-id]').forEach((tr) => tr.addEventListener('click', (e) => {
      if (!e.target.closest('button')) openEmailTemplateModal(find(tr.dataset.id));
    }));
    body.querySelectorAll('.et-edit').forEach((b) => b.addEventListener('click', () => openEmailTemplateModal(find(b.dataset.id))));
    body.querySelectorAll('.et-default').forEach((b) => b.addEventListener('click', async () => {
      try {
        const res = await api(`/api/channels/email-templates/${b.dataset.id}`, { method: 'PUT', body: JSON.stringify({ isDefault: true }) });
        state.emailTemplates = res.templates || [];
        renderEmailTemplates();
        showToast('Default welcome email changed');
      } catch (err) {
        showToast(err.message, true);
      }
    }));
    body.querySelectorAll('.et-del').forEach((b) => b.addEventListener('click', () => {
      const t = find(b.dataset.id);
      const note = t.exhibitionCount ? ` ${t.exhibitionCount} exhibition(s) using it will use the default instead.` : '';
      confirmAction(`Delete "${t.label}"?`, `This can't be undone.${note}`, 'Delete', async () => {
        const res = await api(`/api/channels/email-templates/${t.id}`, { method: 'DELETE' });
        state.emailTemplates = res.templates || [];
        renderEmailTemplates();
        showToast('Welcome email deleted');
      });
    }));
  }

  function openEmailTemplateModal(t) {
    const fieldButtons = Object.entries(state.emailFields).map(([k, v]) => `<button type="button" class="tpl-field et-insert" data-field="${k}">${escapeHtml(v)}</button>`).join('');
    openModal(t ? `Edit welcome email: ${t.label}` : 'Add welcome email', `
      <form id="etForm" class="tpl-split">
        <div class="tpl-split-form">
          <section class="tpl-sec">
            <h4 class="tpl-sec-title">Details</h4>
            <div class="form-group">
              <label class="form-label" for="etLabel">Name in LISCO <span class="req">*</span></label>
              <input type="text" id="etLabel" class="form-control" maxlength="120" required value="${escapeHtml(t?.label || '')}" placeholder="e.g. Pharma expo welcome" />
            </div>
            ${tplDefaultCheck('etDefault', t?.isDefault, 'welcome email')}
          </section>
          <section class="tpl-sec">
            <h4 class="tpl-sec-title">Email</h4>
            <div class="form-group">
              <label class="form-label" for="etSubject">Subject <span class="req">*</span></label>
              <input type="text" id="etSubject" class="form-control" maxlength="300" required value="${escapeHtml(t?.subject || 'Thank you for visiting {{company_name}} at {{exhibition_name}}')}" />
            </div>
            <div class="form-group">
              <label class="form-label" for="etBody">Email text <span class="req">*</span></label>
              <textarea id="etBody" class="form-control tpl-textarea" rows="12" maxlength="8000" required>${escapeHtml(t?.body || 'Dear {{customer_name}},\n\nThank you for visiting {{company_name}} at {{exhibition_name}}. {{salesperson_name}} will contact you shortly about {{products}}.\n\nYour enquiry number is {{enquiry_code}}.\n\nRegards,\n{{company_name}}')}</textarea>
            </div>
            <div class="tpl-fields"><span class="tpl-fields-label">Insert a field</span>${fieldButtons}</div>
            <p class="field-hint">The field goes where the cursor is, in the subject or the text. Each visitor gets their own details.</p>
          </section>
        </div>
        <div class="tpl-split-preview">
          <div class="tpl-preview-head"><span class="tpl-preview-label">Preview</span><span class="tpl-preview-note">Sample visitor: ${escapeHtml(WT_SAMPLE.customer_name)}</span></div>
          <div class="tpl-preview-stage"><div id="etPreview" class="email-preview"></div></div>
        </div>
        <div class="tpl-split-foot">
          <span class="form-actions-status" data-save-status aria-live="polite"></span>
          <button type="button" class="btn btn-secondary" data-modal-cancel data-guard-close>Cancel</button>
          <button type="submit" id="etSaveBtn" class="btn btn-primary">${t ? 'Save' : 'Add welcome email'}</button>
        </div>
      </form>`, { size: 'editor' });
    let lastFocus = $('etBody');
    const fill = (v) => v.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (m, f) => wtSample(f) || m);
    const preview = () => {
      const subject = fill($('etSubject').value).trim();
      const body = fill($('etBody').value).trim();
      $('etPreview').innerHTML = `
        <div class="email-preview-subject${subject ? '' : ' is-empty'}">${escapeHtml(subject || '(No subject)')}</div>
        <div class="email-preview-from">${tplAvatar()}<div><b>${escapeHtml(state.companyName || WT_SAMPLE.company_name)}</b><span>to ${escapeHtml(WT_SAMPLE.customer_name)}</span></div></div>
        <div class="email-preview-body${body ? '' : ' is-empty'}">${escapeHtml(body || 'Type the email text to see it here.')}</div>`;
    };
    ['etSubject', 'etBody'].forEach((id) => {
      $(id).addEventListener('input', preview);
      $(id).addEventListener('focus', () => { lastFocus = $(id); });
    });
    document.querySelectorAll('.et-insert').forEach((b) => b.addEventListener('click', () => {
      const ta = lastFocus;
      const token = `{{${b.dataset.field}}}`;
      const start = ta.selectionStart ?? ta.value.length;
      ta.value = ta.value.slice(0, start) + token + ta.value.slice(ta.selectionEnd ?? start);
      ta.focus();
      ta.selectionStart = ta.selectionEnd = start + token.length;
      preview();
    }));
    preview();
    $('etForm').addEventListener('submit', (ev) => {
      ev.preventDefault();
      withBusy($('etSaveBtn'), 'Saving…', async () => {
        const payload = { label: $('etLabel').value.trim(), subject: $('etSubject').value.trim(), body: $('etBody').value.trim(), isDefault: $('etDefault').checked };
        const res = t
          ? await api(`/api/channels/email-templates/${t.id}`, { method: 'PUT', body: JSON.stringify(payload) })
          : await api('/api/channels/email-templates', { method: 'POST', body: JSON.stringify(payload) });
        state.emailTemplates = res.templates || [];
        closeModal();
        renderEmailTemplates();
        showToast('Welcome email saved');
      });
    });
  }

  $('etAddBtn').addEventListener('click', () => openEmailTemplateModal(null));

  function emailOptionsHtml(selectedId) {
    const def = state.emailTemplates.find((t) => t.isDefault);
    const first = `<option value="">Default${def ? `: ${escapeHtml(def.label)}` : ' (none set yet)'}</option>`;
    return first + state.emailTemplates.filter((t) => !t.isDefault || Number(selectedId) === t.id)
      .map((t) => `<option value="${t.id}" ${Number(selectedId) === t.id ? 'selected' : ''}>${escapeHtml(t.label)}</option>`).join('');
  }

  // WhatsApp templates: the welcome library plus every template at Meta.
  state.waTemplates = [];

  async function reloadWaTemplates() {
    try {
      const res = await api('/api/inbox/templates?all=1');
      state.waTemplates = res.templates || [];
    } catch {
      // keep the old list
    }
  }

  function renderAllWaTemplates() {
    $('waAllTemplatesBody').innerHTML = state.waTemplates.map((t) => `
      <tr>
        <td><code>${escapeHtml(t.name)}</code></td>
        <td>${escapeHtml(t.language)}</td>
        <td>${escapeHtml((t.category || '').toLowerCase())}</td>
        <td>${metaStatusBadge(t)}</td>
        <td><span class="clamp-2" title="${escapeHtml(t.body)}">${escapeHtml(t.body || '(no text)')}</span></td>
      </tr>`).join('') || '<tr><td colspan="5" class="empty-state">No templates loaded yet. Click "Refresh from Meta".</td></tr>';
  }

  async function loadWaTemplatesView() {
    await Promise.all([loadWelcomeTemplates(), reloadWaTemplates()]);
    renderWelcomeTemplates();
    renderAllWaTemplates();
  }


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

  function metaTemplateFor(entry) {
    return state.waTemplates.find((t) => t.name === entry.templateName && String(t.language).toLowerCase() === String(entry.language).toLowerCase()) || null;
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
        <tr data-id="${w.id}" class="sa-click-row" title="Open the message">
          <td><span class="sa-name-cell"><strong>${escapeHtml(w.label)}</strong>${w.isDefault ? '<span class="badge badge-blue">Default</span>' : `<button type="button" class="sa-default-btn wt-default-btn" data-id="${w.id}" title="Use for every exhibition that has not chosen another">Set as default</button>`}</span></td>
          <td><code>${escapeHtml(w.templateName)}</code><div class="cell-empty">${escapeHtml(w.language)}</div></td>
          <td>${metaStatusBadge(t)}</td>
          <td class="tabular">${w.isDefault ? 'All other exhibitions' : `${w.exhibitionCount} exhibition${w.exhibitionCount === 1 ? '' : 's'}`}</td>
          <td class="num"><span class="sa-icon-actions">
            <button type="button" class="sa-icon-btn wt-edit-btn" data-id="${w.id}" title="Edit" aria-label="Edit ${escapeHtml(w.label)}">${tplIcon('edit')}</button>
            <button type="button" class="sa-icon-btn is-danger wt-del-btn" data-id="${w.id}" title="Delete" aria-label="Delete ${escapeHtml(w.label)}">${tplIcon('trash')}</button>
          </span></td>
        </tr>`;
    }).join('') || '<tr><td colspan="5" class="empty-state">No welcome messages yet. Click "+ Add welcome message".</td></tr>';
    body.querySelectorAll('tr[data-id]').forEach((tr) => tr.addEventListener('click', (e) => {
      const w = state.welcomeTemplates.find((x) => x.id === Number(tr.dataset.id));
      if (w && !e.target.closest('button')) openWelcomeTemplateModal(w);
    }));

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
      confirmAction(`Delete "${w.label}"?`, `It is removed from LISCO; the template stays at Meta.${note}`, 'Delete', async () => {
        try {
          const res = await api(`/api/welcome-templates/${w.id}`, { method: 'DELETE' });
          state.welcomeTemplates = res.templates || [];
          renderWelcomeTemplates();
          showToast('Welcome message deleted');
        } catch (err) {
          showToast(err.message, true);
        }
      });
    }));
  }

  function fieldOptions(selected) {
    return Object.entries(state.wtMeta.fields).map(([k, v]) => `<option value="${k}" ${k === selected ? 'selected' : ''}>${escapeHtml(v)}</option>`).join('');
  }

  // The 'Default' choice in the WhatsApp and Email editors.
  function tplDefaultCheck(id, isDefault, what) {
    return `<label class="tpl-check">
      <input type="checkbox" id="${id}" ${isDefault ? 'checked disabled' : ''} />
      <span><b>${isDefault ? `This is the default ${what}` : `Make this the default ${what}`}</b><small>Used for every exhibition that has not chosen another one.</small></span>
    </label>`;
  }
  // The company's logo (or its initials) in the previews.
  function tplAvatar() {
    const name = state.companyName || WT_SAMPLE.company_name;
    return `<span class="tpl-avatar">${state.logoUrl ? `<img src="${state.logoUrl}" alt="">` : escapeHtml(initials(name))}</span>`;
  }

  // Sample values for the WhatsApp-style preview.
  const WT_SAMPLE = {
    customer_name: 'Ravi Kumar', company_name: 'Your company', visitor_company: 'Kumar Engineering',
    exhibition_name: 'IND-TECH Expo 2026', salesperson_name: 'Rahul Sharma', enquiry_code: 'ENQ-2026-0001', products: 'Hydraulic pumps',
  };
  // The preview shows your real company name; the visitor's details are samples.
  const wtSample = (f) => (f === 'company_name' && state.companyName) || WT_SAMPLE[f];

  function openWelcomeTemplateModal(entry) {
    const isEdit = !!entry;
    const canWrite = state.wtMeta.metaEnabled && !isEdit;
    const order = { approved: 0, pending: 1 };
    const templates = [...state.waTemplates].sort((a, b) => (order[String(a.status).toLowerCase()] ?? 2) - (order[String(b.status).toLowerCase()] ?? 2));
    const fieldButtons = Object.entries(state.wtMeta.fields).map(([k, v]) => `<button type="button" class="tpl-field wt-insert" data-field="${k}">${escapeHtml(v)}</button>`).join('');

    openModal(isEdit ? `Edit welcome message: ${entry.label}` : 'Add welcome message', `
      <form id="wtForm" class="tpl-split">
        <div class="tpl-split-form">
          <section class="tpl-sec">
            <h4 class="tpl-sec-title">Details</h4>
            <div class="form-group">
              <label class="form-label" for="wtLabel">Name in LISCO <span class="req">*</span></label>
              <input type="text" id="wtLabel" class="form-control" maxlength="120" required value="${escapeHtml(entry?.label || '')}" placeholder="e.g. Pharma expo welcome" />
            </div>
            ${tplDefaultCheck('wtDefault', entry?.isDefault, 'welcome message')}
          </section>
          <section class="tpl-sec">
            <h4 class="tpl-sec-title">Message</h4>
            ${canWrite ? `
            <div class="tpl-seg" role="group" aria-label="Message source">
              <button type="button" class="filter-chip active" data-wtmode="existing" data-save-track>Use a template from Meta</button>
              <button type="button" class="filter-chip" data-wtmode="new" data-save-track>Write a new one</button>
            </div>` : ''}
            <div id="wtExisting">
              <div class="form-group">
                <label class="form-label" for="wtTemplate">Meta template <span class="req">*</span></label>
                <select id="wtTemplate" class="form-control">
                  ${templates.length ? '<option value="">Choose a template</option>' + templates.map((t) => {
                    const st = String(t.status || '').toLowerCase();
                    return `<option value="${escapeHtml(`${t.name}|${t.language}`)}">${escapeHtml(t.name)} · ${escapeHtml(t.language)}${st === 'approved' ? '' : ` (${escapeHtml(st || 'not approved')})`}</option>`;
                  }).join('') : '<option value="">No templates yet: click "Refresh from Meta"</option>'}
                </select>
                ${state.wtMeta.metaEnabled ? '' : '<p class="field-hint">Templates are made at Meta (WhatsApp Manager → Message templates). After making one, click "Refresh from Meta" on this page.</p>'}
              </div>
              <div id="wtParamsWrap" class="hidden">
                <div class="form-label">Fill the placeholders with</div>
                <div id="wtParamsList" class="params-list"></div>
              </div>
            </div>
            ${canWrite ? `
            <div id="wtNew" class="hidden">
              <div class="form-group">
                <label class="form-label" for="wtBody">Message <span class="req">*</span></label>
                <textarea id="wtBody" class="form-control tpl-textarea" rows="7" maxlength="1024" placeholder="Hello {{customer_name}}, thank you for visiting {{company_name}} at {{exhibition_name}}. Our team will contact you shortly."></textarea>
              </div>
              <div class="tpl-fields"><span class="tpl-fields-label">Insert a field</span>${fieldButtons}</div>
              <p class="field-hint">Each visitor gets their own details. Meta does not accept a message that starts or ends with a field.</p>
              <div class="grid-2 tpl-grid">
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
              <p class="field-hint">Meta reviews new templates, usually within minutes. Visitors get it once it is approved.</p>
            </div>` : ''}
          </section>
        </div>
        <div class="tpl-split-preview">
          <div class="tpl-preview-head"><span class="tpl-preview-label">Preview</span><span class="tpl-preview-note">Sample visitor: ${escapeHtml(WT_SAMPLE.customer_name)}</span></div>
          <div class="tpl-preview-stage">
            <div class="wa-phone">
              <div class="wa-phone-head">${tplAvatar()}<div><b>${escapeHtml(state.companyName || WT_SAMPLE.company_name)}</b><span>Business account</span></div></div>
              <div class="wa-preview-chat"><span class="wa-day">Today</span><div id="wtPreviewBubble" class="template-preview" data-time="10:24"></div></div>
            </div>
          </div>
        </div>
        <div class="tpl-split-foot">
          <span class="form-actions-status" data-save-status aria-live="polite"></span>
          <button type="button" class="btn btn-secondary" data-modal-cancel data-guard-close>Cancel</button>
          <button type="submit" id="wtSubmitBtn" class="btn btn-primary">${isEdit ? 'Save' : 'Add welcome message'}</button>
        </div>
      </form>
    `, { size: 'editor' });

    let mode = 'existing';
    const chosenTemplate = () => {
      const v = $('wtTemplate').value;
      if (!v) return null;
      const [name, language] = v.split('|');
      return state.waTemplates.find((t) => t.name === name && t.language === language) || null;
    };
    // The preview fills the placeholders with a sample visitor's details.
    const waPreview = () => {
      let text = '';
      let hint = 'Choose a template to see it here.';
      if (mode === 'new') {
        text = $('wtBody').value.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (m, f) => wtSample(f) || m);
        hint = 'Type a message to see it here.';
      } else {
        const t = chosenTemplate();
        if (t) {
          const fields = Array.from($('wtParamsList').querySelectorAll('select')).map((x) => x.value);
          text = (t.body || '').replace(/\{\{(\d+)\}\}/g, (m, n) => wtSample(fields[Number(n) - 1]) || m);
          hint = '(This template has no text.)';
        }
      }
      $('wtPreviewBubble').textContent = text || hint;
      $('wtPreviewBubble').classList.toggle('is-empty', !text);
    };
    const renderParams = (saved) => {
      const t = chosenTemplate();
      if (!t) {
        $('wtParamsWrap').classList.add('hidden');
        waPreview();
        return;
      }
      const defaults = ['customer_name', 'company_name', 'exhibition_name'];
      $('wtParamsList').innerHTML = Array.from({ length: t.variableCount }, (_, i) => `
        <label class="param-row"><code>{{${i + 1}}}</code><select class="form-control">${fieldOptions((saved && saved[i]) || defaults[i] || 'customer_name')}</select></label>`).join('');
      $('wtParamsWrap').classList.toggle('hidden', t.variableCount === 0);
      waPreview();
    };

    if (entry) {
      $('wtTemplate').value = `${entry.templateName}|${entry.language}`;
      if (!$('wtTemplate').value) {
        // The template is no longer listed (removed at Meta, or not synced yet): keep it selectable.
        $('wtTemplate').insertAdjacentHTML('beforeend', `<option value="${escapeHtml(`${entry.templateName}|${entry.language}`)}">${escapeHtml(entry.templateName)} · ${escapeHtml(entry.language)} (not found at Meta)</option>`);
        $('wtTemplate').value = `${entry.templateName}|${entry.language}`;
      }
    }
    renderParams(entry ? entry.params : null);
    $('wtTemplate').addEventListener('change', () => renderParams(null));
    $('wtParamsList').addEventListener('change', waPreview);

    if (canWrite) {
      document.querySelectorAll('[data-wtmode]').forEach((chip) => chip.addEventListener('click', () => {
        mode = chip.dataset.wtmode;
        document.querySelectorAll('[data-wtmode]').forEach((c) => c.classList.toggle('active', c === chip));
        $('wtExisting').classList.toggle('hidden', mode !== 'existing');
        $('wtNew').classList.toggle('hidden', mode !== 'new');
        waPreview();
      }));
      $('wtBody').addEventListener('input', waPreview);
      document.querySelectorAll('.wt-insert').forEach((b) => b.addEventListener('click', () => {
        const ta = $('wtBody');
        const token = `{{${b.dataset.field}}}`;
        const start = ta.selectionStart ?? ta.value.length;
        ta.value = ta.value.slice(0, start) + token + ta.value.slice(ta.selectionEnd ?? start);
        ta.focus();
        ta.selectionStart = ta.selectionEnd = start + token.length;
        waPreview();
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
          await reloadWaTemplates();
          renderAllWaTemplates();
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

  $('wtAddBtn').addEventListener('click', () => openWelcomeTemplateModal(null));
  $('wtRefreshBtn').addEventListener('click', async () => {
    const btn = $('wtRefreshBtn');
    btn.disabled = true;
    btn.textContent = 'Refreshing…';
    try {
      await api('/api/welcome-templates/refresh', { method: 'POST' });
      await reloadWaTemplates();
      window.LiscoInbox.invalidateTemplates();
      renderWelcomeTemplates();
      renderAllWaTemplates();
      showToast('Templates refreshed from Meta');
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Refresh from Meta';
    }
  });

  // 7. REPORTS & ANALYTICS
  // Five tabs, each with its own address. One filter bar for all of them, applied as soon as it
  // changes. The figures are fetched once per filter and reused while you switch tabs.
  const rupees = (n) => `\u20b9${Math.round(Number(n || 0)).toLocaleString('en-IN')}`;
  const plural = (n, one, many) => `${Number(n || 0).toLocaleString('en-IN')} ${Number(n) === 1 ? one : (many || `${one}s`)}`;
  const utcDay = (d) => d.toISOString().slice(0, 10);
  const dayAdd = (iso, n) => utcDay(new Date(new Date(`${iso}T00:00:00Z`).getTime() + n * 86400000));
  const fmtDay = (iso, year) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}), timeZone: 'UTC' });
  const fmtMonth = (ym, long) => new Date(`${ym}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: long ? 'long' : 'short', year: long ? 'numeric' : '2-digit', timeZone: 'UTC' });

  function periodRange(period) {
    const today = utcDay(new Date());
    const t = new Date(`${today}T00:00:00Z`);
    const y = t.getUTCFullYear();
    const m = t.getUTCMonth();
    const ymd = (yy, mm, dd) => utcDay(new Date(Date.UTC(yy, mm, dd)));
    switch (period) {
      case 'all': return ['', ''];
      case 'today': return [today, today];
      case '7d': return [dayAdd(today, -6), today];
      case '30d': return [dayAdd(today, -29), today];
      case 'month': return [ymd(y, m, 1), today];
      case 'lastmonth': return [ymd(y, m - 1, 1), ymd(y, m, 0)];
      case 'fy': return [ymd(m >= 3 ? y : y - 1, 3, 1), today]; // Indian financial year: 1 April to 31 March
      default: return null;
    }
  }
  function periodFor(from, to) {
    return ['all', 'today', '7d', '30d', 'month', 'lastmonth', 'fy'].find((p) => {
      const r = periodRange(p);
      return r[0] === from && r[1] === to;
    }) || 'custom';
  }
  function repFilters() {
    return { exhibitionId: $('repExhibitionFilter').value, dateFrom: $('repDateFrom').value, dateTo: $('repDateTo').value };
  }
  // Enquiries for what a report row or bar shows, with the report's exhibition and dates.
  function repDrill(extra = {}) {
    const f = repFilters();
    drillToEnquiries({ exhibitionId: f.exhibitionId, dateFrom: f.dateFrom, dateTo: f.dateTo, ...extra });
  }

  function showReportTab(tab) {
    const current = REPORT_TABS.includes(tab) ? tab : 'sales';
    document.querySelectorAll('[data-rep-tab]').forEach((b) => {
      const on = b.dataset.repTab === current;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
      b.tabIndex = on ? 0 : -1;
      // On a phone the tabs scroll sideways: keep the chosen one in view.
      const row = b.parentElement;
      if (on && row.scrollWidth > row.clientWidth) row.scrollLeft += b.getBoundingClientRect().left - row.getBoundingClientRect().left - 12;
    });
    document.querySelectorAll('[data-rep-panel]').forEach((p) => p.classList.toggle('hidden', p.dataset.repPanel !== current));
  }

  async function loadReports() {
    showReportTab(state.reportTab);
    const f = repFilters();
    $('repResetBtn').classList.toggle('hidden', !(f.exhibitionId || f.dateFrom || f.dateTo));
    if (rangeIsInverted('repDateFrom', 'repDateTo')) return;
    const key = JSON.stringify(f);
    if (rep.analytics && rep.key === key && Date.now() - rep.at < 120000) return;
    const seq = ++rep.seq;
    const aq = new URLSearchParams();
    const sq = new URLSearchParams();
    if (f.exhibitionId) { aq.set('exhibitionId', f.exhibitionId); sq.set('exhibitionId', f.exhibitionId); }
    if (f.dateFrom) { aq.set('dateFrom', f.dateFrom); sq.set('from', f.dateFrom); }
    if (f.dateTo) { aq.set('dateTo', f.dateTo); sq.set('to', f.dateTo); }
    $('view-reports').classList.add('rep-loading');
    try {
      const [analytics, sales] = await Promise.all([
        api(`/api/reports/analytics?${aq}`),
        api(`/api/reports/sales?${sq}`).catch((err) => ({ error: err.message })),
      ]);
      if (seq !== rep.seq) return;
      Object.assign(rep, { key, at: Date.now(), analytics, sales });
      renderReports();
    } catch (err) {
      if (seq === rep.seq) showToast(err.message, true);
    } finally {
      if (seq === rep.seq) $('view-reports').classList.remove('rep-loading');
    }
  }

  function renderReports() {
    renderSalesReport();
    renderEnquiryReport();
    renderSalespeopleReport();
    renderExhibitionReport();
    renderProductReport();
  }

  // A row of KPI tiles. Tiles with onClick open the matching list.
  function renderKpis(box, tiles) {
    box.innerHTML = tiles.map((t, i) => {
      const tag = t.onClick ? 'button' : 'div';
      return `<${tag} ${t.onClick ? 'type="button" ' : ''}class="kpi-card${t.onClick ? '' : ' kpi-static'}${t.alert ? ' kpi-alert has-value' : ''}" data-kpi="${i}"${t.title ? ` title="${escapeHtml(t.title)}"` : ''}>
        <span class="kpi-icon kpi-icon-${t.tone}">${window.LeadProIcon ? window.LeadProIcon(t.icon, 'icon') : ''}</span>
        <span class="kpi-text"><span class="kpi-label">${escapeHtml(t.label)}</span><span class="kpi-value">${escapeHtml(t.value)}</span><span class="kpi-hint">${t.hint}</span></span>
      </${tag}>`;
    }).join('');
    tiles.forEach((t, i) => { if (t.onClick) box.querySelector(`[data-kpi="${i}"]`).addEventListener('click', t.onClick); });
  }

  const repEmpty = (text) => `<div class="rep-empty">${escapeHtml(text)}</div>`;

  function renderSalesReport() {
    const s = rep.sales;
    if (!s || s.error) {
      $('repSalesKpis').innerHTML = repEmpty((s && s.error) || 'Could not load the sales figures.');
      $('repQuoteOutcome').innerHTML = '';
      $('repRejectReasons').innerHTML = '';
      return;
    }
    const t = s.totals;
    renderKpis($('repSalesKpis'), [
      { icon: 'file', tone: 'blue', label: 'Quoted', value: rupees(t.quoted), hint: plural(t.quotations, 'quotation'), onClick: () => switchView('documents', 'quotation') },
      { icon: 'check', tone: 'green', label: 'Won', value: rupees(t.acceptedValue), hint: t.winRate === null ? plural(t.accepted, 'accepted', 'accepted') : `${t.accepted} accepted &middot; ${t.winRate}%`, title: t.winRate === null ? '' : `Win rate ${t.winRate}%` },
      { icon: 'receipt', tone: 'violet', label: 'Invoiced', value: rupees(t.invoiced), hint: 'After credit notes', title: 'Tax invoices issued, less credit notes', onClick: () => switchView('documents', 'invoice') },
      { icon: 'wallet', tone: 'teal', label: 'Received', value: rupees(t.received), hint: 'Payments recorded', onClick: () => switchView('payments') },
      { icon: 'clock', tone: 'amber', label: 'Due', value: rupees(t.outstanding), hint: 'Still to collect', title: 'Unpaid on open proforma and tax invoices, whenever they were made', alert: t.outstanding > 0, onClick: () => switchView('payments') },
    ]);
    const decided = t.accepted + t.rejected + t.expired;
    renderDonut($('repQuoteOutcome'), [
      { key: 'accepted', label: 'Accepted', color: '#079455', value: t.accepted },
      { key: 'open', label: 'Open, waiting for an answer', color: 'var(--brand-600)', value: t.open },
      { key: 'rejected', label: 'Rejected', color: '#D92D20', value: t.rejected },
      { key: 'expired', label: 'Expired', color: '#A8A29E', value: t.expired },
    ], {
      caption: t.quotations === 1 ? 'quotation' : 'quotations',
      label: 'Quotations by result',
      empty: 'No quotations were made in this period.',
      footer: decided
        ? `<div class="rep-note">Win rate <strong>${t.winRate}%</strong>: ${t.accepted} of the ${decided} quotations that got an answer or expired were accepted.</div>`
        : '<div class="rep-note">No quotation has been accepted, rejected or expired yet, so there is no win rate.</div>',
    });
    const reasons = s.rejectionReasons || [];
    if (!reasons.length) {
      $('repRejectReasons').innerHTML = repEmpty(t.rejected ? 'Rejected quotations had no reason given.' : 'No quotation was rejected in this period.');
    } else {
      renderBars($('repRejectReasons'), reasons.map((r) => ({ label: r.reason, value: r.count, extra: plural(r.count, 'quotation'), color: '#D92D20' })));
    }
  }

  function renderEnquiryReport() {
    const a = rep.analytics;
    const f = repFilters();
    const k = a.kpis;
    const st = a.statusBreakdown || {};
    const fu = a.followupSummary || { total: 0, pending: 0, completed: 0 };
    const total = k.totalEnquiries;
    const pct = (n) => (total ? Math.round((n / total) * 100) : 0);
    let perDay = '';
    if (f.dateFrom && f.dateTo && total) {
      const days = Math.round((Date.parse(`${f.dateTo}T00:00:00Z`) - Date.parse(`${f.dateFrom}T00:00:00Z`)) / 86400000) + 1;
      perDay = `${(total / days).toLocaleString('en-IN', { maximumFractionDigits: 1 })} a day on average`;
    }
    renderKpis($('repEnqKpis'), [
      { icon: 'enquiries', tone: 'blue', label: 'Enquiries', value: total.toLocaleString('en-IN'), hint: perDay || 'Open the list', onClick: () => repDrill() },
      { icon: 'check', tone: 'green', label: 'Qualified leads', value: String(st.qualified || 0), hint: `${pct(st.qualified || 0)}% of enquiries`, onClick: () => repDrill({ status: 'qualified' }) },
      k.welcomeFailed > 0
        ? { icon: 'send', tone: 'red', label: 'Welcome message', value: String(k.welcomed), hint: `sent &middot; <strong>${k.welcomeFailed} not delivered</strong>`, alert: true, title: 'Show the enquiries whose welcome message was not delivered', onClick: () => repDrill({ welcomeStatus: 'failed' }) }
        : { icon: 'send', tone: 'teal', label: 'Welcome message sent', value: String(k.welcomed), hint: 'On WhatsApp or email', onClick: () => repDrill({ welcomeStatus: 'sent,delivered,read' }) },
      { icon: 'calendar', tone: 'amber', label: 'Follow-ups pending', value: String(fu.pending), hint: fu.total ? `${fu.completed} of ${fu.total} done` : 'None planned' },
    ]);
    renderTrend();
    renderDonut($('repCaptureChart'), CAPTURE_PARTS.map((p) => ({ ...p, value: Number((a.scanBreakdown || {})[p.key] || 0) })), {
      caption: 'leads', label: 'Leads by capture method', empty: 'No enquiries in this period.',
      onPick: (key) => repDrill({ scanMethod: key }),
    });
    const STATUS = [['new', 'New', 'var(--brand-600)'], ['contacted', 'Contacted', '#DC6803'], ['qualified', 'Qualified', '#079455'], ['closed', 'Closed', '#A8A29E']];
    if (!total) $('repStatusBars').innerHTML = repEmpty('No enquiries in this period.');
    else {
      renderBars($('repStatusBars'), STATUS.map(([key, label, color]) => ({
        label, value: Number(st[key] || 0), color, extra: `${Number(st[key] || 0)} \u00b7 ${pct(Number(st[key] || 0))}%`,
        onClick: () => repDrill({ status: key }),
      })), true, { relativeTo: total });
    }
  }

  // Enquiries per day or per month. Long ranges start by month; up to 60 days are shown by day.
  function renderTrend() {
    const a = rep.analytics;
    const f = repFilters();
    const today = utcDay(new Date());
    const daily = a.dailyStats || [];
    const end = f.dateTo || today;
    const start = f.dateFrom || (daily[0] && daily[0].day) || dayAdd(end, -13);
    const spanDays = Math.max(1, Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000) + 1);
    const mode = rep.trend || (spanDays > 62 ? 'month' : 'day');
    document.querySelectorAll('[data-rep-trend]').forEach((b) => b.classList.toggle('active', b.dataset.repTrend === mode));
    const box = $('repTrendChart');
    let points = [];
    let note = '';
    if (mode === 'day') {
      const byDay = new Map(daily.map((d) => [String(d.day), Number(d.enquiry_count || 0)]));
      const n = Math.min(spanDays, 60);
      if (spanDays > 60) note = 'Showing the last 60 days of this period. ';
      for (let i = n - 1; i >= 0; i -= 1) {
        const d = dayAdd(end, -i);
        points.push({ key: d, value: byDay.get(d) || 0, short: fmtDay(d), long: fmtDay(d, true), from: d, to: d });
      }
    } else {
      const byMonth = new Map((a.monthlyStats || []).map((m) => [String(m.month), Number(m.enquiry_count || 0)]));
      let y = Number(start.slice(0, 4));
      let m = Number(start.slice(5, 7));
      const endYm = end.slice(0, 7);
      const months = [];
      for (let guard = 0; guard < 240; guard += 1) {
        const ym = `${y}-${String(m).padStart(2, '0')}`;
        months.push(ym);
        if (ym >= endYm) break;
        m += 1;
        if (m > 12) { m = 1; y += 1; }
      }
      if (months.length > 24) note = 'Showing the last 24 months of this period. ';
      points = months.slice(-24).map((ym) => {
        const last = utcDay(new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)));
        const from = f.dateFrom && f.dateFrom > `${ym}-01` ? f.dateFrom : `${ym}-01`;
        const to = f.dateTo && f.dateTo < last ? f.dateTo : last;
        return { key: ym, value: byMonth.get(ym) || 0, short: fmtMonth(ym), long: fmtMonth(ym, true), from, to };
      });
    }
    const sum = points.reduce((n, p) => n + p.value, 0);
    $('repTrendSub').textContent = `${note}Click a bar to see those enquiries.`;
    if (!sum) {
      box.innerHTML = repEmpty('No enquiries in this period.');
      return;
    }
    const max = Math.max(1, ...points.map((p) => p.value));
    const best = points.reduce((b, p) => (p.value > b.value ? p : b), points[0]);
    const every = Math.ceil(points.length / 12);
    const unit = mode === 'day' ? 'day' : 'month';
    box.innerHTML = `
      <div class="cols-summary"><strong class="tabular">${sum.toLocaleString('en-IN')}</strong> ${sum === 1 ? 'enquiry' : 'enquiries'}
        &middot; busiest ${unit}: ${escapeHtml(best.long)} (${best.value})</div>
      <div class="cols rep-cols" style="grid-template-columns: repeat(${points.length}, minmax(0, 1fr))" role="img" aria-label="Enquiries per ${unit}">
        ${points.map((p, i) => `
          <button type="button" class="col" data-i="${i}" title="${escapeHtml(p.long)}: ${p.value} ${p.value === 1 ? 'enquiry' : 'enquiries'}">
            <span class="col-plot">
              ${points.length <= 31 ? `<span class="col-val tabular">${p.value || ''}</span>` : ''}
              <span class="col-bar" style="height:${p.value ? Math.max(3, (p.value / max) * 85) : 0}%"></span>
            </span>
            <span class="col-day">${(points.length - 1 - i) % every === 0 ? escapeHtml(p.short) : '&nbsp;'}</span>
          </button>`).join('')}
      </div>`;
    box.querySelectorAll('[data-i]').forEach((el) => el.addEventListener('click', () => {
      const p = points[Number(el.dataset.i)];
      repDrill({ dateFrom: p.from, dateTo: p.to });
    }));
  }

  const CAPTURE_SPLIT = [['qr', 'QR scan', 'var(--brand-600)'], ['ocr', 'Card photo', '#0E9384'], ['manual', 'Typed', '#A8A29E']];
  function captureSplit(qr, ocr, manual) {
    const n = qr + ocr + manual;
    if (!n) return '<span class="cell-sub">&mdash;</span>';
    const vals = { qr, ocr, manual };
    const title = CAPTURE_SPLIT.map(([k, label]) => `${label} ${vals[k]}`).join(' \u00b7 ');
    return `<span class="rep-split" title="${title}" aria-label="${title}">${CAPTURE_SPLIT.map(([k, , color]) => (vals[k] ? `<span style="width:${(vals[k] / n) * 100}%;background:${color}"></span>` : '')).join('')}</span>`;
  }
  const moneyCell = (n) => `<td class="num tabular" data-sort-value="${Number(n || 0)}">${Number(n || 0) ? rupees(n) : '<span class="cell-sub">&mdash;</span>'}</td>`;
  const dueCell = (n) => `<td class="num tabular" data-sort-value="${Number(n || 0)}">${Number(n || 0) > 0 ? `<b class="sa-due">${rupees(n)}</b>` : '<span class="cell-sub">&mdash;</span>'}</td>`;
  const countCell = (n) => `<td class="num tabular" data-sort-value="${n === null ? -1 : Number(n)}">${n === null ? '<span class="cell-sub">&mdash;</span>' : Number(n).toLocaleString('en-IN')}</td>`;

  function renderSalespeopleReport() {
    const a = rep.analytics;
    const s = rep.sales && !rep.sales.error ? rep.sales : null;
    const money = new Map((s ? s.bySalesperson : []).map((x) => [Number(x.id), x]));
    const rows = (a.bySalesperson || []).map((u) => ({
      id: Number(u.id), name: u.name, active: Number(u.is_active) === 1, enquiries: Number(u.enquiry_count || 0),
      qr: Number(u.qr_count || 0), ocr: Number(u.ocr_count || 0), manual: Number(u.manual_count || 0), m: money.get(Number(u.id)) || null,
    }));
    // Quotations for visitors an admin captured: listed too, so the money adds up.
    money.forEach((x, id) => { if (!rows.some((r) => r.id === id)) rows.push({ id, name: x.name, active: true, enquiries: null, qr: 0, ocr: 0, manual: 0, m: x, notSales: true }); });
    rows.sort((x, y) => (y.enquiries || 0) - (x.enquiries || 0) || ((y.m && y.m.quoted) || 0) - ((x.m && x.m.quoted) || 0) || x.name.localeCompare(y.name));
    const body = $('repSalesTableBody');
    if (!rows.length) {
      body.innerHTML = `<tr><td colspan="9">${repEmpty('No salespeople yet.')}</td></tr>`;
      $('repSalesTableFoot').innerHTML = '';
      return;
    }
    body.innerHTML = rows.map((r) => {
      const m = r.m || { quotations: 0, quoted: 0, acceptedValue: 0, winRate: null, received: 0, outstanding: 0 };
      const quiet = !r.enquiries && !m.quotations && !m.received && !m.outstanding;
      return `<tr data-row-id="${r.id}" tabindex="0" class="${quiet ? 'rep-muted' : ''}" aria-label="Show the enquiries of ${escapeHtml(r.name)}">
        <td><strong>${escapeHtml(r.name)}</strong>${r.active ? '' : ' <span class="badge badge-gray">Inactive</span>'}${r.notSales ? ' <span class="badge badge-gray">Admin</span>' : ''}</td>
        ${countCell(r.enquiries)}
        <td>${captureSplit(r.qr, r.ocr, r.manual)}</td>
        ${countCell(m.quotations)}${moneyCell(m.quoted)}${moneyCell(m.acceptedValue)}
        <td class="num tabular" data-sort-value="${m.winRate === null ? -1 : m.winRate}">${m.winRate === null ? '<span class="cell-sub">&mdash;</span>' : `${m.winRate}%`}</td>
        ${moneyCell(m.received)}${dueCell(m.outstanding)}
      </tr>`;
    }).join('');
    wireRowClicks(body, (id) => repDrill({ salespersonId: id }));
    const t = s ? s.totals : null;
    $('repSalesTableFoot').innerHTML = `<tr><td>Total</td><td class="num tabular">${a.kpis.totalEnquiries.toLocaleString('en-IN')}</td><td></td>
      <td class="num tabular">${t ? t.quotations : '&mdash;'}</td><td class="num tabular">${t ? rupees(t.quoted) : '&mdash;'}</td><td class="num tabular">${t ? rupees(t.acceptedValue) : '&mdash;'}</td>
      <td class="num tabular">${t && t.winRate !== null ? `${t.winRate}%` : '&mdash;'}</td><td class="num tabular">${t ? rupees(t.received) : '&mdash;'}</td><td class="num tabular">${t && t.outstanding > 0 ? rupees(t.outstanding) : '&mdash;'}</td></tr>`;
  }

  const EX_STATUS = { active: ['Active', 'badge-green'], upcoming: ['Upcoming', 'badge-blue'], completed: ['Completed', 'badge-gray'] };
  function exDates(start, end) {
    if (!start) return '';
    const s = String(start).slice(0, 10);
    const e = String(end || start).slice(0, 10);
    if (s === e) return fmtDay(s, true);
    return s.slice(0, 7) === e.slice(0, 7) ? `${Number(s.slice(8, 10))}\u2013${fmtDay(e, true)}` : `${fmtDay(s, s.slice(0, 4) !== e.slice(0, 4))} \u2013 ${fmtDay(e, true)}`;
  }
  function renderExhibitionReport() {
    const a = rep.analytics;
    const f = repFilters();
    const s = rep.sales && !rep.sales.error ? rep.sales : null;
    const money = new Map((s ? s.byExhibition : []).map((x) => [Number(x.id), x]));
    const rows = (a.byExhibition || []).filter((x) => !f.exhibitionId || Number(x.id) === Number(f.exhibitionId));
    const body = $('repExTableBody');
    if (!rows.length) {
      body.innerHTML = `<tr><td colspan="9">${repEmpty('No exhibitions yet.')}</td></tr>`;
      $('repExTableFoot').innerHTML = '';
      return;
    }
    body.innerHTML = rows.map((x) => {
      const m = money.get(Number(x.id)) || { quotations: 0, quoted: 0, acceptedValue: 0, received: 0, outstanding: 0 };
      const [label, cls] = EX_STATUS[x.status] || [x.status || '', 'badge-gray'];
      const sub = [x.city, exDates(x.start_date, x.end_date)].filter(Boolean).join(' \u00b7 ');
      const quiet = !Number(x.enquiry_count) && !m.quotations;
      return `<tr data-row-id="${Number(x.id)}" tabindex="0" class="${quiet ? 'rep-muted' : ''}" aria-label="Show the enquiries from ${escapeHtml(x.name)}">
        <td><strong>${escapeHtml(x.name)}</strong>${sub ? `<div class="cell-sub">${escapeHtml(sub)}</div>` : ''}</td>
        <td><span class="badge ${cls}">${escapeHtml(label)}</span></td>
        ${countCell(Number(x.active_reps || 0))}${countCell(Number(x.enquiry_count || 0))}${countCell(m.quotations)}
        ${moneyCell(m.quoted)}${moneyCell(m.acceptedValue)}${moneyCell(m.received)}${dueCell(m.outstanding)}
      </tr>`;
    }).join('');
    wireRowClicks(body, (id) => repDrill({ exhibitionId: id }));
    const sum = (k) => rows.reduce((n, x) => n + Number(((money.get(Number(x.id)) || {})[k]) || 0), 0);
    $('repExTableFoot').innerHTML = rows.length < 2 ? '' : `<tr><td>Total</td><td></td><td></td>
      <td class="num tabular">${rows.reduce((n, x) => n + Number(x.enquiry_count || 0), 0).toLocaleString('en-IN')}</td><td class="num tabular">${sum('quotations')}</td>
      <td class="num tabular">${rupees(sum('quoted'))}</td><td class="num tabular">${rupees(sum('acceptedValue'))}</td><td class="num tabular">${rupees(sum('received'))}</td>
      <td class="num tabular">${sum('outstanding') > 0 ? rupees(sum('outstanding')) : '&mdash;'}</td></tr>`;
  }

  function renderProductReport() {
    const a = rep.analytics;
    const all = a.byProduct || [];
    const sel = $('repProdCategory');
    const cats = [...new Set(all.map((p) => p.category_name || 'Uncategorized'))].sort((x, y) => x.localeCompare(y));
    const keep = sel.value;
    sel.innerHTML = `<option value="">All categories</option>${cats.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('')}`;
    sel.value = cats.includes(keep) ? keep : '';
    const q = $('repProdSearch').value.trim().toLowerCase();
    const rows = all.filter((p) => (!sel.value || (p.category_name || 'Uncategorized') === sel.value)
      && (!q || `${p.name} ${p.sku || ''}`.toLowerCase().includes(q)));
    const total = Number(a.kpis.totalEnquiries || 0);
    const asked = all.filter((p) => Number(p.enquiry_count) > 0).length;
    $('repProdSub').textContent = all.length
      ? `${asked} of ${plural(all.length, 'product')} were asked about in this period. Click a row to see the enquiries.`
      : 'Products visitors asked about.';
    const body = $('repProdTableBody');
    if (!rows.length) {
      body.innerHTML = `<tr><td colspan="5">${repEmpty(all.length ? 'No product matches this search.' : 'No products yet.')}</td></tr>`;
      return;
    }
    body.innerHTML = rows.map((p) => {
      const n = Number(p.enquiry_count || 0);
      const share = total ? Math.round((n / total) * 100) : 0;
      return `<tr data-row-id="${Number(p.id)}" tabindex="0" class="${n ? '' : 'rep-muted'}" aria-label="Show the enquiries for ${escapeHtml(p.name)}">
        <td><strong>${escapeHtml(p.name)}</strong>${p.sku ? `<div class="cell-sub">${escapeHtml(p.sku)}</div>` : ''}</td>
        <td>${escapeHtml(p.category_name || 'Uncategorized')}</td>
        ${countCell(n)}
        <td><span class="rep-share"><span class="rep-share-track"><span class="rep-share-fill" style="width:${share}%"></span></span><span class="rep-share-pct tabular">${share}%</span></span></td>
        ${countCell(Number(p.total_quantity || 0))}
      </tr>`;
    }).join('');
    wireRowClicks(body, (id) => repDrill({ productId: id }));
  }

  // Filters: a period choice fills the dates; changing a date picks the matching period (or Custom).
  $('repPeriod').addEventListener('change', () => {
    const r = periodRange($('repPeriod').value);
    if (!r) { $('repDateFrom').focus(); return; }
    $('repDateFrom').value = r[0];
    $('repDateTo').value = r[1];
    loadReports();
  });
  ['repDateFrom', 'repDateTo'].forEach((id) => $(id).addEventListener('change', () => {
    $('repPeriod').value = periodFor($('repDateFrom').value, $('repDateTo').value);
    loadReports();
  }));
  $('repExhibitionFilter').addEventListener('change', loadReports);
  $('repResetBtn').addEventListener('click', () => {
    $('repExhibitionFilter').value = '';
    $('repDateFrom').value = '';
    $('repDateTo').value = '';
    $('repPeriod').value = 'all';
    loadReports();
  });
  document.querySelectorAll('[data-rep-trend]').forEach((b) => b.addEventListener('click', () => {
    rep.trend = b.dataset.repTrend;
    if (rep.analytics) renderTrend();
  }));
  $('repProdSearch').addEventListener('input', () => { if (rep.analytics) renderProductReport(); });
  $('repProdCategory').addEventListener('change', () => { if (rep.analytics) renderProductReport(); });
  // Tabs: each one has its own address (Back returns to the previous tab); arrow keys move between them.
  document.querySelectorAll('[data-rep-tab]').forEach((b) => b.addEventListener('click', () => switchView('reports', b.dataset.repTab)));
  document.querySelector('#view-reports .rep-tabs').addEventListener('keydown', (ev) => {
    const tabs = Array.from(document.querySelectorAll('[data-rep-tab]'));
    const i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[ev.key];
    if (next === undefined) return;
    ev.preventDefault();
    const tab = tabs[(next + tabs.length) % tabs.length];
    tab.focus();
    tab.click();
  });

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
