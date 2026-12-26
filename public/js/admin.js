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

  // What a cell sorts by: its data-sort-value if it has one, else its text. Dates sort as dates
  // ('2026-12-25 09:30' as stored, or '25 Dec 2026, 3:00 pm' as shown), amounts and counts as
  // numbers: a count with words after it ("10 (0 today)", "2 reps") sorts by the count. Cells
  // with the same value are put in order by their whole text, read naturally ('3 Phase Motor 1HP'
  // before '3 Phase Motor 2HP', 'Item 2' before 'Item 10', small and capital letters alike).
  const SORT_MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  const naturalCompare = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
  function cellSortValue(td) {
    if (!td) return { kind: 'empty', value: '' };
    const raw = String(td.dataset.sortValue !== undefined ? td.dataset.sortValue : td.textContent).trim();
    if (!raw) return { kind: 'empty', value: '' };
    return { ...cellSortKind(raw), text: raw };
  }
  function cellSortKind(raw) {
    const dateMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
    if (dateMatch) {
      const t = Date.parse(`${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}T${dateMatch[4] || '00'}:${dateMatch[5] || '00'}:00`);
      if (!Number.isNaN(t)) return { kind: 'date', value: t };
    }
    const shown = raw.match(/^(\d{1,2}) ([A-Za-z]{3})[a-z]* (\d{4})(?:,?\s+(\d{1,2}):(\d{2})\s*([ap]m)?)?/i);
    if (shown && SORT_MONTHS[shown[2].toLowerCase()] !== undefined) {
      let h = Number(shown[4] || 0) % 12;
      if (shown[6] && shown[6].toLowerCase() === 'pm') h += 12;
      if (shown[4] && !shown[6]) h = Number(shown[4]);
      return { kind: 'date', value: Date.UTC(Number(shown[3]), SORT_MONTHS[shown[2].toLowerCase()], Number(shown[1]), h, Number(shown[5] || 0)) };
    }
    const numeric = raw.replace(/[^0-9.\-]/g, '');
    if (numeric && !/[a-z]/i.test(raw.replace(/[\u20B9$%\s]/g, ''))) {
      const n = Number(numeric);
      if (Number.isFinite(n)) return { kind: 'number', value: n };
    }
    const count = raw.match(/^[\u20B9$]?\s*(-?\d[\d,]*(?:\.\d+)?)(?=\s|$)/);
    if (count) {
      const n = Number(count[1].replace(/,/g, ''));
      if (Number.isFinite(n)) return { kind: 'number', value: n };
    }
    return { kind: 'text', value: raw.toLowerCase() };
  }

  function compareSortValues(a, b, dir) {
    if (a.kind === 'empty' && b.kind === 'empty') return 0;
    if (a.kind === 'empty') return 1;
    if (b.kind === 'empty') return -1;
    let res;
    if (a.kind === b.kind && a.kind !== 'text') {
      if (a.value < b.value) res = -1;
      else if (a.value > b.value) res = 1;
      else res = 0;
    } else {
      res = naturalCompare(a.value, b.value);
    }
    if (!res) res = naturalCompare(a.text, b.text); // the same count or date: by the whole text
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

  // ms: how long it stays (a longer message, e.g. a warning after a save, stays longer).
  function showToast(msg, isError = false, ms = 3500) {
    const box = $('toastContainer');
    box.querySelectorAll('.toast').forEach((t) => t.remove());
    const el = document.createElement('div');
    el.setAttribute('role', isError ? 'alert' : 'status');
    el.className = `toast ${isError ? 'error' : ''}`;
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => el.remove(), ms);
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

  const NOT_RESPONDING = 'LeadPro is not responding right now. Try again in a minute.';

  // The server says this sign-in has ended (a 401 to any request, here or in the chat and
  // follow-up modules): it is forgotten and the sign-in form shows.
  function endSession() {
    state.token = '';
    localStorage.removeItem(TOKEN_KEY);
    stopLiveSync();
    showLogin();
  }
  // For the modules (chats, follow-ups): only a sign-in still in use is ended (a second 401 changes
  // nothing); the server's own words, when the module passes them, show as for any other request.
  const onSessionEnded = (message) => {
    if (!state.token) return;
    endSession();
    if (typeof message === 'string' && message.trim()) showToast(message.trim(), true);
  };

  async function api(path, options = {}) {
    const headers = options.headers ? { ...options.headers } : {};
    const sentToken = state.token;
    if (sentToken) headers.Authorization = `Bearer ${sentToken}`;
    if (!(options.body instanceof FormData) && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const resp = await fetch(path, { ...options, headers });
    const data = await resp.json().catch(() => ({}));
    // Only the sign-in this request was sent with has ended: an old check that answers after a new
    // sign-in must not sign that one out. (A wrong current password when changing it is a 400.)
    if (resp.status === 401 && sentToken && sentToken === state.token && !path.includes('/api/auth/login')) {
      endSession();
      throw new Error(data.error || 'Session expired. Please sign in again.');
    }
    if (!resp.ok) {
      // The status and the whole answer go with the error (e.g. retry_after_seconds on a 429). An
      // answer that is not the server's own (a proxy's error page) gets a plain sentence, not a code.
      const err = new Error(data.error || (resp.status >= 500 ? NOT_RESPONDING : 'Something went wrong. Please try again.'));
      err.status = resp.status;
      err.data = data;
      throw err;
    }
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
    if (panel && panel.key === 'enquiry') refreshCalendarUnder();
  }

  // A button turned off while it saves loses the keyboard focus (it falls to the page). Once the
  // save is done the focus goes to what was saved (the field, the list) or back to the button, unless
  // the person has moved on meanwhile.
  function refocusAfterSave(btn, target) {
    const now = document.activeElement;
    if (now && now !== document.body && now !== btn) return;
    if (target && target.isConnected && !target.disabled) target.focus({ preventScroll: true });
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

  // Esc closes only the top layer. A pop-up opened over the drawer or the modal (follow-up,
  // quotation, a dialog, "Leave without saving?", the new-password form) closes itself on Esc; the
  // drawer or modal under it stays open with whatever was typed in it. Same rule as the phone app.
  const LAYER_ON_TOP = '.docs-overlay, .lx-dialog-backdrop, .unsaved-layer, #forcePasswordOverlay.open';
  const escForUs = (e) => e.key === 'Escape' && !e.defaultPrevented && !document.querySelector(LAYER_ON_TOP);
  document.addEventListener('keydown', (e) => {
    if (!escForUs(e)) return;
    const close = ($('modalBackdrop').classList.contains('open') && closeModal)
      || ($('drawerBackdrop').classList.contains('open') && closeDrawer);
    if (!close) return;
    e.preventDefault(); // one Esc, one layer: a menu still open under it waits for the next one
    close();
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

  // Auth Bootstrap. Only the server saying the session has ended (a 401, handled in api()) or a
  // non-admin account signs you out here. A refresh that cuts the check off, a dropped connection
  // or a busy server keeps the saved sign-in and tries again.
  const START_LIMIT = 12000; // boot.js shows the sign-in form after 15 s: give up and say why before then
  let startRun = 0; // a newer start, or a sign-in made meanwhile, stops an older one

  // A request that gives up after `ms` (also in browsers without AbortSignal.timeout).
  function apiWithin(ms, path) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    return api(path, { signal: ctrl.signal }).finally(() => clearTimeout(timer));
  }

  async function bootstrap() {
    const run = ++startRun;
    const stale = () => run !== startRun;
    injectSidebarIcons();
    $('adminBootNotice').classList.add('hidden');
    if (!state.token) {
      showLogin({ fresh: true });
      return;
    }
    // The start when the page opens counts from the page opening, as boot.js's 15 s do (the
    // scripts can be slow to arrive on a weak signal); a later one from now.
    const started = run === 1 ? 0 : performance.now();
    const left = () => START_LIMIT - (performance.now() - started);
    let data = null;
    for (let attempt = 0; !data; attempt += 1) {
      try {
        const me = await apiWithin(Math.max(1000, left()), '/api/auth/me');
        if (!me.user) throw new Error('The sign-in check was cut off');
        data = me;
      } catch {
        // A newer start or a sign-in took over, or the session really ended (api() showed the login).
        if (stale() || !state.token) return;
        if (left() <= 0) {
          showLogin();
          $('adminBootNotice').classList.remove('hidden');
          return;
        }
        await new Promise((resolve) => { setTimeout(resolve, Math.min([300, 800, 1500, 2500, 4000][Math.min(attempt, 4)], left())); });
        if (stale()) return;
      }
    }
    if (stale()) return;
    if (data.user.role !== 'admin') {
      state.token = '';
      localStorage.removeItem(TOKEN_KEY);
      showLogin();
      showToast('This account cannot open the admin. Sign in with an admin account.', true);
      return;
    }
    // The first sign-in's new password comes before anything else, also after a refresh.
    if (Number(data.user.must_change_password) === 1) {
      document.documentElement.classList.remove('auth-pending');
      showForcePasswordChange(async (note) => {
        data.user.must_change_password = false;
        if (await openAdmin(data)) showToast(`Password updated. Signed in to Admin Dashboard.${note}`);
      });
      return;
    }
    openAdmin(data);
  }

  // Resolves false when part of the page failed to load; you stay signed in.
  function openAdmin(data) {
    return onAuthenticated(data).then(() => true, (err) => {
      if (!state.token) return false;
      document.documentElement.classList.remove('auth-pending');
      showToast(err.message || 'Some data could not be loaded. Refresh to try again.', true);
      return false;
    });
  }

  // A spinner in place of the sign-in form while the admin opens; as in boot.js, never for long.
  let spinnerTimer = null;
  $('adminBootRetryBtn').addEventListener('click', () => {
    $('adminBootNotice').classList.add('hidden');
    document.documentElement.classList.add('auth-pending');
    clearTimeout(spinnerTimer);
    spinnerTimer = setTimeout(() => document.documentElement.classList.remove('auth-pending'), 15000);
    bootstrap();
  });

  // Signed out (by the person or because the sign-in ended): nothing opened for the old sign-in (a
  // quotation, the visitor drawer, a form pop-up, a confirm box) stays over the sign-in form, and the
  // panel leaves the address so it doesn't reopen for whoever signs in next.
  function dropOpenLayers() {
    panelState.open.clear();
    panelState.pending.clear();
    clearTimeout(panelState.timer);
    panelState.timer = null;
    document.querySelectorAll('.docs-overlay, .lx-dialog-backdrop, .lx-fpop-layer, .unsaved-layer').forEach((el) => el.remove());
    document.body.classList.remove('docs-open');
    state.drawerPanel = null;
    $('drawerBackdrop').classList.remove('open');
    $('drawerBody').innerHTML = '';
    $('modalBackdrop').classList.remove('open');
    $('modalBody').innerHTML = '';
    if (urlPanel()) window.history.replaceState(null, '', window.location.pathname + window.location.hash);
  }

  // opts.note: a short line over the form ("Signed out."). opts.fresh: the page has just opened
  // with nobody signed in, so what the browser filled in for the person is left alone. Any other
  // return to the form (Sign out, a session that ended) empties it and hides the password again.
  function showLogin(opts = {}) {
    stopLiveSync();
    closeTopPops();
    if (!opts.fresh) dropOpenLayers();
    clearTimeout(bell.timer);
    bell.items = [];
    bell.unread = 0;
    paintBellCount();
    if (window.LiscoInbox) stopConversations();
    if (!opts.fresh) resetLoginForm();
    setLoginNote(opts.note || '');
    $('adminLoginView').classList.remove('hidden');
    $('adminWorkspace').classList.add('hidden');
    document.documentElement.classList.remove('auth-pending');
  }

  // ---- The sign-in form -----------------------------------------------------------------------
  function setLoginError(msg) {
    const box = $('adminLoginError');
    box.textContent = msg || '';
    box.classList.toggle('hidden', !msg);
    ['adminUsername', 'adminPassword'].forEach((id) => {
      if (msg) $(id).setAttribute('aria-describedby', 'adminLoginError');
      else $(id).removeAttribute('aria-describedby');
    });
  }
  function setLoginNote(msg) {
    $('adminLoginNote').textContent = msg || '';
    $('adminLoginNote').classList.toggle('hidden', !msg);
  }
  function showPassword(on) {
    $('adminPassword').type = on ? 'text' : 'password';
    const t = $('adminPwToggle');
    t.textContent = on ? 'Hide' : 'Show';
    t.setAttribute('aria-pressed', String(on));
    t.setAttribute('aria-label', on ? 'Hide password' : 'Show password');
  }
  function resetLoginForm() {
    $('adminLoginForm').reset();
    showPassword(false);
    setLoginError('');
  }
  $('adminPwToggle').addEventListener('click', () => {
    showPassword($('adminPassword').type === 'password');
    $('adminPassword').focus();
  });
  // What went wrong, by the form. A wrong password is emptied so the next try starts clean, and
  // "too many tries" says until when to wait.
  function showLoginFailure(err) {
    let msg = err.message || 'Could not sign in. Please try again.';
    const secs = Number(err.data && err.data.retry_after_seconds) || 0;
    if (err.status === 429 && secs > 0) {
      const mins = Math.ceil(secs / 60);
      const first = (msg.match(/^[^.]*\./) || ['Too many wrong passwords.'])[0];
      msg = `${first} Try again in ${mins} minute${mins === 1 ? '' : 's'}, at ${window.LiscoTime.time(Date.now() + secs * 1000)}.`;
    }
    setLoginError(msg);
    if (err.status === 401 || err.status === 403 || err.status === 429) $('adminPassword').value = '';
    const blank = ['adminUsername', 'adminPassword'].find((id) => !$(id).value.trim());
    if (err.status === 403) $('adminUsername').focus();
    else $(blank || 'adminPassword').focus();
  }

  // "Password changed. You were signed out on 2 other devices."
  function signedOutElsewhere(res) {
    const n = Number(res && res.other_sessions_ended) || 0;
    return n > 0 ? ` You were signed out on ${n} other device${n === 1 ? '' : 's'}.` : '';
  }

  // Ends this sign-in (the server forgets the token) and shows the empty sign-in form.
  async function signOut() {
    const token = state.token;
    state.token = '';
    localStorage.removeItem(TOKEN_KEY);
    if (token) {
      try {
        await fetch('/api/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
      } catch { /* already ended, or offline: the token is forgotten here anyway */ }
    }
    showLogin({ note: 'Signed out.' });
    $('adminUsername').focus();
  }

  function showForcePasswordChange(onDone) {
    const overlay = $('forcePasswordOverlay');
    overlay.classList.add('open');
    $('forcePwError').classList.add('hidden');
    $('forcePwForm').reset();
    $('forcePwCurrent').focus();
    // Not your account, or not now: sign out instead (the new password is asked for next time).
    $('forcePwSignOut').onclick = () => {
      overlay.classList.remove('open');
      $('forcePwForm').reset();
      signOut();
    };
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
        const res = await api('/api/auth/change-password', {
          method: 'POST',
          body: JSON.stringify({ current_password: current, new_password: next }),
        });
        overlay.classList.remove('open');
        $('forcePwForm').reset(); // no password is left typed in the hidden form
        await onDone(signedOutElsewhere(res));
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
    $('adminBootNotice').classList.add('hidden');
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
    setLoginError('');
    setLoginNote('');
    startRun += 1; // a saved sign-in still being checked gives way to this one
    try {
      // portal: 'admin' makes the server refuse any other account before it starts a session.
      const data = await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          identifier: $('adminUsername').value.trim(),
          password: $('adminPassword').value,
          portal: 'admin',
        }),
      });
      if (data.user.role !== 'admin') {
        // An older server: end the session it started before saying no.
        fetch('/api/auth/logout', { method: 'POST', headers: { Authorization: `Bearer ${data.token}` } }).catch(() => {});
        const err = new Error('This portal requires an Admin account. Salespeople sign in to the stall app.');
        err.status = 403;
        err.data = { error: err.message }; // our own words, not a "not responding" answer
        throw err;
      }
      state.token = data.token;
      localStorage.setItem(TOKEN_KEY, data.token);
      resetLoginForm(); // nothing typed stays in the form behind the workspace
      if (data.user.must_change_password) {
        showForcePasswordChange(async (note) => {
          data.user.must_change_password = false;
          await onAuthenticated(data);
          showToast(`Password updated. Signed in to Admin Dashboard.${note}`);
        });
        return;
      }
      await onAuthenticated(data);
      showToast('Signed in to Admin Dashboard');
    } catch (err) {
      // No answer at all (offline, server down) rather than the browser's "Failed to fetch"; an
      // answer that is not the server's own (a proxy's 502 page) in plain words, not its code.
      if (!err.status && !state.token) err.message = 'Could not reach LeadPro. Check the connection and try again.';
      else if (err.status && !(err.data && err.data.error)) err.message = NOT_RESPONDING;
      showToast(err.message, true);
      if (!state.token) showLoginFailure(err);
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
    $('profileBtn').title = u.name || 'Your profile';
  }

  // The company logo (Settings > Company profile), shown in the template previews.
  async function loadCompanyLogo() {
    if (state.logoUrl) { URL.revokeObjectURL(state.logoUrl); state.logoUrl = ''; }
    try {
      const resp = await fetch('/api/documents/settings/branding/logo?optional=1', { headers: { Authorization: `Bearer ${state.token}` } });
      if (resp.status === 200) state.logoUrl = URL.createObjectURL(await resp.blob());
    } catch { /* no logo */ }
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
    if (!escForUs(e)) return;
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

  // The profile menu is a menu: arrow keys, Home and End move through its items.
  const profileItems = () => [...$('profileMenu').querySelectorAll('[role="menuitem"]')];
  $('profileBtn').addEventListener('click', () => {
    if (toggleTopPop('profileMenu')) profileItems()[0].focus();
  });
  $('profileBtn').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    if ($('profileMenu').classList.contains('hidden')) toggleTopPop('profileMenu');
    const items = profileItems();
    items[e.key === 'ArrowUp' ? items.length - 1 : 0].focus();
  });
  $('profileMenu').addEventListener('keydown', (e) => {
    const items = profileItems();
    const at = items.indexOf(document.activeElement);
    let next = -1;
    if (e.key === 'ArrowDown') next = (at + 1) % items.length;
    else if (e.key === 'ArrowUp') next = (at - 1 + items.length) % items.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    else if (e.key === 'Tab') { closeTopPops(); return; }
    if (next < 0) return;
    e.preventDefault();
    items[next].focus();
  });
  $('profileMenu').addEventListener('click', (e) => {
    if (e.target.closest('a[href="/app"]')) { closeTopPops(); return; } // opens in a new tab
    const b = e.target.closest('[data-pm]');
    if (!b) return;
    closeTopPops();
    // "My profile" and "Change password" both live on Settings > Company profile, under the
    // company's details: the page is scrolled to "Your account" or to the password form.
    const toPassword = b.dataset.pm === 'password';
    const go = () => {
      if (state.currentView !== 'company') switchView('company');
      setTimeout(() => {
        (toPassword ? $('pwForm') : $('cpAccount')).scrollIntoView({ behavior: 'smooth', block: 'start' });
        (toPassword ? $('pwCurrent') : $('acctName')).focus({ preventScroll: true });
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

  // How long ago, and from a week back the India date ('16 Dec'; with the year when it is not this year).
  function bellTime(iso) {
    const T = window.LiscoTime;
    const d = T.parse(iso);
    if (!d) return '';
    const mins = Math.round((Date.now() - d.getTime()) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins} min ago`;
    const hrs = Math.round(mins / 60);
    if (hrs < 24) return `${hrs} h ago`;
    const days = Math.round(hrs / 24);
    if (days < 7) return `${days} d ago`;
    const day = T.dayOf(d);
    return T.day(day, day.slice(0, 4) === T.today().slice(0, 4) ? { year: undefined } : {});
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
    // A chat's notification names its chat (data-conv, data-channel): clicking one about the chat on
    // screen is not leaving it, so the unsaved-changes guard keeps the reply without asking.
    const chatAttrs = (n) => (/^\d+$/.test(String(n.conversationId ?? ''))
      ? ` data-conv="${Number(n.conversationId)}"${n.channel === 'whatsapp' || n.channel === 'email' ? ` data-channel="${n.channel}"` : ''}` : '');
    $('notifList').innerHTML = list.length ? list.map((n) => `
      <button type="button" class="notif-item${n.read ? '' : ' unread'}" data-nid="${Number(n.id)}"${chatAttrs(n)}>
        <span class="notif-icon tone-${NOTE_TONE[n.type] || 'info'}">${window.LeadProIcon ? window.LeadProIcon(NOTE_ICONS[n.type] || 'bell', 'icon') : ''}</span>
        <span class="notif-text"><span class="notif-body">${escapeHtml(n.body)}</span><span class="notif-time" title="${escapeHtml(window.LiscoTime.dateTime(n.createdAt))}">${escapeHtml(bellTime(n.createdAt))}</span></span>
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
      // The live stream says when a notification arrives or is read (here, in another tab, or by
      // opening its chat), so the count and the open list change by themselves.
      window.LiscoInbox.live.onEvent((ev) => { if (ev && (ev.type === 'notification' || ev.type === 'read')) scheduleBell(); });
      // The unread count also comes with every summary, e.g. after the stream reconnects.
      window.LiscoInbox.live.on((sum) => { if (sum && Number.isFinite(Number(sum.notifications)) && Number(sum.notifications) !== bell.unread) scheduleBell(); });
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
    if (n.conversationId) {
      // Straight to the chat on its own channel's page: one step, so Back returns to this page (also
      // when another channel's chat is still open in the inbox: openConversation closes it first).
      openConversation(n.conversationId, n.channel);
      return;
    }
    if (n.link && n.link.startsWith('/admin')) {
      window.history.pushState(null, '', n.link);
      applyRoute();
    }
  });

  // ---- Your account and password (Settings > Company profile) -----------------------------------
  // '25 Dec 2026, 3:14 pm' in India time.
  const fmtAccountDate = (v) => (v ? window.LiscoTime.dateTime(v) || String(v) : '');

  function showFormError(form, msg) {
    const box = form.querySelector('[data-el="error"]');
    box.textContent = msg || '';
    box.classList.toggle('hidden', !msg);
  }

  function setPasswordNote(u) {
    $('pwSub').textContent = u.password_changed_at
      ? `Last changed ${fmtAccountDate(u.password_changed_at)}.${state.pwSignedOut || ''}`
      : `You stay signed in on this device.${state.pwSignedOut || ''}`;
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
    state.pwSignedOut = '';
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
      const res = await api('/api/auth/change-password', { method: 'POST', body: JSON.stringify({ current_password: cur, new_password: next }) });
      form.reset();
      window.LiscoSaveState?.reset(form);
      state.pwSignedOut = signedOutElsewhere(res);
      showToast(`Password changed.${state.pwSignedOut}`);
      setPasswordNote(state.user || {});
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

  $('adminLogoutBtn').addEventListener('click', () => signOut());

  // Navigation
  const viewMeta = {
    dashboard: ['Dashboard', 'Live enquiries from the stall, team activity and follow-up status'],
    enquiries: ['Enquiries', 'Search, filter and open every visitor captured at the stall'],
    calendar: ['Calendar', 'Follow-ups for each day: calls, meetings and to-dos for you and the team'],
    customers: ['Customers', 'Companies you quote and bill, with their GSTIN, addresses and what they owe'],
    documents: ['Quotes & invoices', 'Quotations, sales orders, proforma invoices, tax invoices and credit notes'],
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
    'tpl-sales-order': ['Sales order templates', 'How sales order PDFs look'],
    'tpl-proforma': ['Proforma invoice templates', 'How proforma invoice PDFs look'],
    'tpl-invoice': ['Tax invoice templates', 'How tax invoice PDFs look'],
    'tpl-credit-note': ['Credit note templates', 'How credit note PDFs look'],
  };

  // Pages with their own menu, in menu order. The sidebar has one link for each group, which opens
  // the page used last in that group.
  const SUBNAV_PAGES = {
    templates: ['wa-templates', 'email-templates', 'tpl-quotation', 'tpl-sales-order', 'tpl-proforma', 'tpl-invoice', 'tpl-credit-note'],
    settings: ['company', 'billing', 'taxes', 'currencies', 'doc-defaults', 'integrations', 'canned'],
  };
  // Templates > Quotation / Sales order / Proforma invoice / Tax invoice / Credit note: one page per document type.
  const TEMPLATE_DOC_TYPES = { 'tpl-quotation': 'quotation', 'tpl-sales-order': 'sales_order', 'tpl-proforma': 'proforma', 'tpl-invoice': 'invoice', 'tpl-credit-note': 'credit_note' };
  const subnavOf = (view) => Object.keys(SUBNAV_PAGES).find((g) => SUBNAV_PAGES[g].includes(view)) || '';

  // Sales documents: one page per type (the sidebar's Sales group), all drawn by the documents view.
  const DOC_PAGES = {
    quotation: { path: 'quotations', title: ['Quotations', 'Price offers to visitors, with revisions and whether they were accepted'] },
    sales_order: { path: 'sales-orders', title: ['Sales orders', 'Orders confirmed by customers, and whether they have been invoiced'] },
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
  // Calendar: /admin/calendar/<YYYY-MM> keeps the month shown across refresh and Back. A month that
  // doesn't exist (2027-13) shows this month in India and the address is corrected.
  const CAL_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

  // URL routing: every page has its own address under /admin, so refresh, Back and shared links
  // land on the same page. An open conversation adds its id; an open enquiry adds ?enquiry=<id>.
  const ROUTES = {
    dashboard: '', enquiries: 'enquiries', calendar: 'calendar', customers: 'customers', documents: 'quotations', payments: 'payments', inbox: 'conversations',
    salespeople: 'salespeople', exhibitions: 'exhibitions', products: 'products', reports: 'reports',
    company: 'settings/company', billing: 'settings/branches-banks', taxes: 'settings/gst', currencies: 'settings/currencies',
    'doc-defaults': 'settings/documents', integrations: 'settings/channels', canned: 'settings/saved-replies',
    'wa-templates': 'templates/whatsapp', 'email-templates': 'templates/email',
    'tpl-quotation': 'templates/quotation', 'tpl-sales-order': 'templates/sales-order', 'tpl-proforma': 'templates/proforma-invoice', 'tpl-invoice': 'templates/tax-invoice', 'tpl-credit-note': 'templates/credit-note',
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
    if (view === 'calendar') return `/admin/calendar${CAL_MONTH.test(channel || '') ? `/${channel}` : ''}`;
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
    } else if (parts[0] === 'calendar') {
      out.view = 'calendar';
      if (CAL_MONTH.test(parts[1] || '')) out.channel = parts[1];
      else if (parts[1]) out.channel = window.LiscoTime.today().slice(0, 7);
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
  // pending: panels that started opening and are still loading (key -> id). dropping: a panel that
  // finished loading after the person had already gone Back is being closed again, quietly.
  const panelState = { open: new Map(), pending: new Map(), timer: null, routing: false, selfBack: false, dropping: false };

  // On the document lists ?exhibition= and ?salesperson= are filters (the links from Reports), not
  // the Exhibition and Salesperson panels; on Payments ?exhibition= is.
  const LIST_PARAMS = { documents: ['exhibition', 'salesperson'], payments: ['exhibition'] };
  const listParamsHere = (loc) => LIST_PARAMS[parseRoute(loc).view] || [];
  function urlPanel(loc = window.location) {
    const params = new URLSearchParams(loc.search);
    const filters = listParamsHere(loc);
    for (const key of PANEL_KEYS) {
      const v = params.get(key);
      if (!filters.includes(key) && /^\d+$/.test(v || '')) return { key, id: Number(v) };
    }
    return null;
  }
  function urlWithPanel(panel) {
    const params = new URLSearchParams(window.location.search);
    const filters = listParamsHere(window.location);
    PANEL_KEYS.forEach((k) => { if (!filters.includes(k)) params.delete(k); });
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

  // The panel's step in the history: added once, when it starts opening.
  function pushPanel(key, id) {
    clearTimeout(panelState.timer);
    panelState.timer = null;
    if (panelState.routing) return;
    const cur = urlPanel();
    const next = { key, id: Number(id) };
    if (samePanel(cur, next)) return;
    window.history.pushState({ lxPanelUnder: cur }, '', urlWithPanel(next));
  }

  window.LiscoPanels = {
    // Called as soon as a panel starts opening (before its data loads), so a panel opened from
    // another one never loses the step in between.
    opening(key, id) {
      panelState.pending.set(key, Number(id));
      pushPanel(key, id);
    },
    // Called once the panel is drawn. If the person pressed Back (or went to another page) while it
    // was loading, the address no longer shows it: it is closed again at once and its step is not
    // added back, so Back really closes it and Forward can still reopen it. Returns false then.
    opened(key, id, close, el) {
      const wasPending = panelState.pending.get(key) === Number(id);
      panelState.pending.delete(key);
      if (wasPending && !panelState.routing && !samePanel(urlPanel(), { key, id: Number(id) })) {
        queueMicrotask(() => {
          panelState.dropping = true;
          try { close(); } finally { panelState.dropping = false; }
        });
        return false;
      }
      panelState.open.delete(key); // re-insert so it counts as the newest
      panelState.open.set(key, { id: Number(id), close, el });
      pushPanel(key, id);
      return true;
    },
    closed(key) {
      if (panelState.dropping) return;
      panelState.pending.delete(key);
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

  // A link to something that was deleted says so once, and the address drops it (a refresh then
  // shows the page without the message).
  const goneText = (what) => `That ${what} doesn't exist any more`;
  function openPanelFromRoute(p) {
    const fail = (err) => { window.LiscoPanels.closed(p.key); if (err) showToast(err.message, true); };
    if (p.key === 'enquiry') return openEnquiryDrawer(p.id).catch(fail);
    if (p.key === 'salesperson') return openSalespersonDrawer(p.id).catch(fail);
    if (p.key === 'product') return openProductDrawer(p.id);
    if (p.key === 'doc') return window.LiscoDocs.openDocument(p.id, { onChange: () => loadViewData(state.currentView) });
    if (p.key === 'customer') return window.LiscoSalesAdmin.openCustomer(p.id);
    if (p.key === 'exhibition') {
      window.LiscoPanels.opening('exhibition', p.id);
      return findExhibition(p.id).then((ex) => {
        if (ex) return openExhibitionDrawer(ex);
        throw new Error(goneText('exhibition'));
      }).catch(fail);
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
    else if (viewName === 'calendar') channel = CAL_MONTH.test(channel || '') ? channel : '';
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
    // A group folded by the person stays folded when they go to a page inside it (from a link,
    // Back, the address); its heading is lit instead.
    document.querySelectorAll('.nav-group[data-group]').forEach((g) => {
      const inGroup = Boolean(g.querySelector(`.side-sub [data-view="${navView}"]`));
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
    onSessionEnded,
    openSettings: () => { closeDrawer(); switchView('company'); },
    openEnquiry: (id) => openEnquiryDrawer(id),
    openCustomer: (id) => { closeDrawer(); window.LiscoSalesAdmin.openCustomer(id); },
  });

  window.LiscoFollowups.init({
    token: () => state.token,
    toast: (msg, isError) => showToast(msg, isError),
    isAdmin: true,
    userId: () => (state.user ? state.user.id : null),
    openEnquiry: (id) => openEnquiryDrawer(id),
    // One step in the history, on the chat's own channel (as from the enquiry panel).
    openChat: (id, channel) => openConversation(id, channel),
    // A 401 to a follow-up request signs out the same way as one to any other request.
    onSessionEnded,
  });

  // Calendar page: built once, then only told which month to show.
  let calendarUi = null;
  function loadCalendar() {
    const month = parseRoute(window.location).channel;
    if (!calendarUi) {
      calendarUi = window.LiscoFollowups.mountCalendar($('calendarMount'), {
        month,
        onMonth: (m) => { if (state.currentView === 'calendar') setUrl(routePath('calendar', m), 'replace'); },
      });
    } else {
      calendarUi.setMonth(month);
    }
  }

  // Someone typing, or with changes not saved yet: the page is not drawn again under them.
  function typingSomewhere() {
    const a = document.activeElement;
    const field = a && (a.isContentEditable || a.tagName === 'TEXTAREA'
      || (a.tagName === 'INPUT' && !/^(button|checkbox|radio|submit|reset|file|range|color|image)$/i.test(a.type)));
    return Boolean(field) || Boolean(window.LiscoUnsaved && window.LiscoUnsaved.isDirty());
  }

  // Drawing the calendar again replaces its buttons: afterwards the keyboard is back on the same
  // follow-up, or on its day when it has gone.
  async function redrawKeepingFocus(root, redraw) {
    const was = document.activeElement;
    const sels = [];
    if (was && was !== document.body && root.contains(was)) {
      const area = was.closest('[data-el]');
      const pre = area ? `[data-el="${area.dataset.el}"] ` : '';
      const item = was.closest('[data-fu]');
      const day = was.closest('[data-day]');
      if (item) sels.push(`${pre}[data-fu="${item.dataset.fu}"] ${was.matches('[data-fu-toggle]') ? '[data-fu-toggle]' : '[data-fu-open]'}`);
      else if (was.dataset.chip) sels.push(`${pre}[data-chip="${was.dataset.chip}"]`);
      if (day) sels.push(`${pre}[data-day="${day.dataset.day}"]`);
    }
    await redraw();
    const now = document.activeElement;
    if (!sels.length || was.isConnected || (now && now !== document.body)) return;
    const again = sels.map((s) => root.querySelector(s)).find(Boolean);
    if (again) again.focus({ preventScroll: true });
  }

  // An enquiry opened from the calendar may have changed its follow-ups (done, moved, added): the
  // calendar shows that once the enquiry closes. Back/Forward draw the page again anyway.
  function refreshCalendarUnder() {
    if (!calendarUi || state.currentView !== 'calendar' || panelState.routing || typingSomewhere()) return;
    redrawKeepingFocus($('calendarMount'), () => calendarUi.reload());
  }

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

  // The phone menu: the Menu button, a tap outside it or Escape opens and closes it. Escape gives
  // the keyboard back to the Menu button.
  function setPhoneMenu(open) {
    $('adminSidebar').classList.toggle('open', open);
    $('sidebarOverlay').classList.toggle('open', open);
    $('mobileMenuBtn').setAttribute('aria-expanded', String(open));
  }
  $('mobileMenuBtn').addEventListener('click', () => {
    const open = !$('adminSidebar').classList.contains('open');
    setPhoneMenu(open);
    if (open) {
      const here = $('adminSidebar').querySelector('.side-link.active') || $('adminSidebar').querySelector('.side-link');
      if (here && here.offsetParent) here.focus({ preventScroll: true });
    }
  });
  $('sidebarOverlay').addEventListener('click', () => setPhoneMenu(false));
  document.addEventListener('keydown', (e) => {
    if (!escForUs(e) || !$('adminSidebar').classList.contains('open')) return;
    if ($('modalBackdrop').classList.contains('open') || $('drawerBackdrop').classList.contains('open')) return;
    e.preventDefault();
    setPhoneMenu(false);
    $('mobileMenuBtn').focus();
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
  // The dashboard's Export Excel: the visitors the dashboard is showing (its exhibition and dates).
  $('qaExportExcelBtn').addEventListener('click', () => {
    if (typingDate('dashDateFrom', 'dashDateTo') || dashReversed()) { $('dashDateFrom').focus(); return; }
    const params = new URLSearchParams();
    if ($('dashExhibitionFilter').value) params.set('exhibitionId', $('dashExhibitionFilter').value);
    if ($('dashDateFrom').value) params.set('dateFrom', $('dashDateFrom').value);
    if ($('dashDateTo').value) params.set('dateTo', $('dashDateTo').value);
    const qs = params.toString();
    downloadFile(`/api/enquiries/export/excel${qs ? `?${qs}` : ''}`, `exhibition-enquiries-${window.LiscoTime.fileDay()}.xlsx`);
  });

  // The lists behind the filters too. state.exhibitions leaves archived exhibitions out (the
  // Exhibitions page, its count, the forms); state.filterExhibitions adds them after the others, so
  // their enquiries can still be picked out. state.filterPeople is everyone who can have enquiries:
  // every salesperson, and an admin who captured some (GET /api/reports/people).
  async function preloadLookups() {
    const [exRes, spRes, catRes, prodRes, peopleRes] = await Promise.all([
      api('/api/exhibitions?includeArchived=1'),
      api('/api/salespeople'),
      api('/api/categories'),
      api('/api/products'),
      api('/api/reports/people').catch(() => null), // without it, the filters list the salespeople alone
    ]);
    const allExhibitions = exRes.exhibitions || [];
    state.exhibitions = allExhibitions.filter((x) => !x.archived);
    state.filterExhibitions = [...state.exhibitions, ...allExhibitions.filter((x) => x.archived)];
    state.salespeople = spRes.salespeople || [];
    state.filterPeople = (peopleRes && peopleRes.people) || state.salespeople;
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

  // Every Exhibition filter lists archived exhibitions last, marked "(archived)"; the Salesperson
  // filter marks an admin who captured enquiries "(admin)".
  function populateFilterDropdowns() {
    const fillSelect = (el, items, defaultLabel, label = (i) => i.name) => {
      if (!el) return;
      const current = el.value;
      el.innerHTML = `<option value="">${defaultLabel}</option>` +
        items.map((i) => `<option value="${i.id}">${escapeHtml(label(i))}</option>`).join('');
      if (current) el.value = current;
      if (el.value !== current) el.value = ''; // its option has gone
    };
    const exhibitions = state.filterExhibitions || state.exhibitions;
    const exhibitionLabel = (x) => (x.archived ? `${x.name} (archived)` : x.name);
    const personLabel = (p) => (p.role === 'admin' ? `${p.name} (admin)` : p.name);

    fillSelect($('dashExhibitionFilter'), exhibitions, 'All exhibitions', exhibitionLabel);
    fillSelect($('enqFilterSalesperson'), state.filterPeople || state.salespeople, 'All salespeople', personLabel);
    fillSelect($('enqFilterProduct'), state.products, 'All products');
    fillSelect($('enqFilterExhibition'), exhibitions, 'All exhibitions', exhibitionLabel);
    fillSelect($('repExhibitionFilter'), exhibitions, 'All exhibitions', exhibitionLabel);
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
    if (view === 'dashboard') return loadDashboard({ fromUrl: true });
    if (view === 'enquiries') return loadEnquiries();
    if (view === 'calendar') return loadCalendar();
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
    if (view === 'reports') return loadReports({ fromUrl: true });
  }

  // SALES DOCUMENTS: one list page per type (Quotations, Proforma invoices, Tax invoices, Credit notes),
  // all drawn by this one list. Opening a row shows the usual document panel. truncated: the server
  // sent only its first 500.
  const docState = { list: null, type: '', byId: new Map(), truncated: false };
  const DOC_STAGES = {
    quotation: [['open', 'Open'], ['accepted', 'Accepted'], ['rejected', 'Rejected'], ['expired', 'Expired'], ['revised', 'Revised']],
    sales_order: [['open', 'Open'], ['invoiced', 'Invoiced'], ['revised', 'Revised'], ['cancelled', 'Cancelled']],
    proforma: [['open', 'Open'], ['invoiced', 'Invoiced'], ['revised', 'Revised'], ['cancelled', 'Cancelled']],
    invoice: [['issued', 'Issued'], ['cancelled', 'Cancelled']],
    credit_note: [['issued', 'Issued'], ['cancelled', 'Cancelled']],
  };
  // Types that can be started from a visitor; a credit note is made from its tax invoice.
  const NEW_DOC = { quotation: 'quotation', sales_order: 'sales order', proforma: 'proforma invoice', invoice: 'tax invoice' };
  const docPayable = () => state.docType === 'proforma' || state.docType === 'invoice';

  function loadDocuments() {
    if (!docState.list) {
      const D = window.LiscoDocs;
      const reload = () => docState.list.reload();
      const customerOf = (d) => d.customer.company || d.customer.name || '';
      const enquiryLink = (d) => `<button type="button" class="link-btn nowrap" data-open-enquiry="${d.enquiryId}">${escapeHtml(d.enquiryCode || '')}</button>`;
      docState.list = window.LiscoList.create($('docsList'), {
        searchPlaceholder: 'Search number, company, contact, enquiry ID, PO',
        searchChip: true,
        // strict: a value in the address that is not one of the choices (?stage=bogus, ?exhibition=abc,
        // an exhibition or person that is gone) is left out: no chip, and not sent to the server.
        // The lookups behind the exhibition and salesperson choices load before any page shows.
        filters: [
          { key: 'stage', label: 'Stage', type: 'select', strict: true, options: () => [['', 'Any stage'], ...DOC_STAGES[state.docType]] },
          { key: 'payment', label: 'Payment', type: 'select', strict: true, visible: docPayable,
            options: [['', 'Any payment'], ['due', 'Money due'], ['unpaid', 'Unpaid'], ['partial', 'Part paid'], ['paid', 'Paid'], ['credited', 'Credited']] },
          { key: 'delivery', label: 'Delivery', type: 'select', strict: true,
            options: [['', 'Any delivery'], ['created', 'Not sent'], ['sent', 'Sent'], ['delivered', 'Delivered'], ['read', 'Read'], ['failed', 'Not delivered']] },
          // Archived exhibitions and admins who captured enquiries too (the shared filter lookups).
          { key: 'exhibition', label: 'Exhibition', type: 'select', strict: true,
            options: () => [['', 'All exhibitions'], ...(state.filterExhibitions || state.exhibitions || []).map((x) => [String(x.id), `${x.name}${x.archived ? ' (archived)' : ''}`])] },
          { key: 'salesperson', label: 'Salesperson', type: 'select', strict: true,
            options: () => [['', 'All salespeople'], ...(state.filterPeople || state.salespeople || []).map((u) => [String(u.id), `${u.name}${u.role === 'admin' ? ' (admin)' : ''}`])] },
          { key: 'from', label: 'Made on or after', type: 'date', chip: (v) => `From ${window.LiscoTime.day(v)}` },
          { key: 'to', label: 'Made on or before', type: 'date', chip: (v) => `To ${window.LiscoTime.day(v)}` },
          { key: 'current', label: 'Latest revisions only', offLabel: 'All revisions', type: 'check', default: true, visible: () => ['quotation', 'sales_order', 'proforma'].includes(state.docType) },
        ],
        // The address keeps the search, filters and sort (a refresh, Back, and links from Reports):
        // ?q=, stage, status (delivery), payment, exhibition, salesperson, from, to (India days), current=0, sort.
        url: {
          path: () => `/admin/${DOC_PAGES[state.docType].path}`,
          params: { stage: 'stage', payment: 'payment', delivery: 'status', exhibition: 'exhibition', salesperson: 'salesperson', from: 'from', to: 'to', current: 'current' },
        },
        exportName: () => DOC_PAGES[state.docType].path,
        actions: [{ label: () => `+ New ${NEW_DOC[state.docType] || ''}`, primary: true, visible: () => Boolean(NEW_DOC[state.docType]), onClick: () => newDocumentFor(state.docType) }],
        // From 1365 px down, the Enquiry and Salesperson columns fold into a line under the customer,
        // and from 1100 px down Delivery folds under the stage (admin.css), so Total, Stage and
        // Delivery stay in view beside the pinned Date and buttons. On a phone each row is a small
        // card (number and total, customer and stage, date and buttons). The docs-c-* classes name
        // the cells for that.
        columns: () => [
          // The customer's PO (sales orders, and the invoices made from one) under the number.
          { key: 'number', label: 'Number', cls: 'nowrap docs-c-number', html: (d) => `<b>${escapeHtml(d.number)}</b>${d.poNumber ? `<div class="cell-sub" title="Customer PO">PO ${escapeHtml(d.poNumber)}</div>` : ''}`, text: (d) => d.number, sort: (d) => d.number },
          ...(['sales_order', 'proforma', 'invoice'].includes(state.docType) ? [{ label: 'Customer PO', exportOnly: true, text: (d) => d.poNumber || '' }, { label: 'PO date', exportOnly: true, text: (d) => d.poDate || '' }] : []),
          { key: 'customer', label: 'Customer', cls: 'fl-wide docs-c-customer', text: customerOf, sort: customerOf,
            html: (d) => `${escapeHtml(customerOf(d))}<div class="cell-sub">${escapeHtml(d.customer.company ? d.customer.name : '')}</div>`
              + `<div class="cell-sub docs-fold">${enquiryLink(d)}${d.salespersonName ? ` &middot; ${escapeHtml(d.salespersonName)}` : ''}</div>` },
          { label: 'Contact', exportOnly: true, text: (d) => (d.customer.company ? d.customer.name : '') },
          { key: 'enquiry', label: 'Enquiry', cls: 'docs-col-fold', html: enquiryLink, text: (d) => d.enquiryCode || '', sort: (d) => d.enquiryCode || '' },
          { key: 'salesperson', label: 'Salesperson', cls: 'docs-col-fold', html: (d) => escapeHtml(d.salespersonName || ''), text: (d) => d.salespersonName || '', sort: (d) => d.salespersonName || '' },
          // Sorted in rupees, so $1,000 comes after ₹50,000; a foreign total shows its rupee value under it.
          { key: 'total', label: 'Total', cls: 'num tabular nowrap docs-c-total', html: (d) => `${D.money(d.totals.grand, d.currency)}${d.currency && d.currency !== 'INR' && d.totals.grandInr != null ? `<div class="cell-sub">≈ ${D.money(d.totals.grandInr, 'INR')}</div>` : ''}${d.balance && d.balance.balance > 0 && d.balance.paid > 0 ? `<div class="cell-sub">${D.money(d.balance.balance, d.currency)} due</div>` : ''}`,
            text: (d) => d.totals.grand, sort: (d) => Number(d.totals.grandInr ?? d.totals.grand) },
          { label: 'Currency', exportOnly: true, text: (d) => d.currency },
          ...(docPayable() ? [{ label: 'Due', exportOnly: true, text: (d) => (d.balance ? d.balance.balance : '') }] : []),
          { key: 'stage', label: 'Stage', cls: 'docs-c-stage', html: (d) => `<div class="docs-badges">${D.stageBadge(d)}</div><div class="docs-fold-delivery">${D.statusBadge(d)}</div>`, text: (d) => d.stageLabel || d.stage, sort: (d) => d.stageLabel || d.stage },
          { key: 'delivery', label: 'Delivery', cls: 'docs-c-delivery', html: (d) => D.statusBadge(d), text: (d) => d.status || '', sort: (d) => d.status || '' },
          { key: 'date', label: 'Date', cls: 'nowrap docs-c-date', html: (d) => escapeHtml(D.fmtDate(d.createdAt)), text: (d) => (d.createdAt || '').slice(0, 10), sort: (d) => d.createdAt || '' },
          { label: '', cls: 'num docs-c-actions', html: (d) => D.rowActions(d) },
        ],
        rowAttrs: (d) => `class="row-click" data-doc-row="${d.id}"`,
        load: async (st) => {
          const f = st.active();
          if (f.from && f.to && f.from > f.to) throw new Error('The "made on or after" date is later than the "made on or before" date. Change one of them.');
          const params = new URLSearchParams({ type: state.docType });
          if (f.stage) params.set('stage', f.stage);
          if (f.payment) params.set('paymentStatus', f.payment);
          if (f.delivery) params.set('status', f.delivery);
          if (/^\d+$/.test(f.exhibition || '')) params.set('exhibitionId', f.exhibition);
          if (/^\d+$/.test(f.salesperson || '')) params.set('salespersonId', f.salesperson);
          if (f.from) params.set('from', f.from);
          if (f.to) params.set('to', f.to);
          if (f.current && !f.stage) params.set('current', '1');
          if (st.search) params.set('search', st.search);
          const data = await api(`/api/documents?${params}`);
          const list = data.documents || [];
          docState.truncated = Boolean(data.truncated);
          docState.byId.clear();
          list.forEach((d) => docState.byId.set(d.id, d));
          return list;
        },
        summary: () => (docState.truncated ? '&middot; Showing the first 500. Search or filter to see the rest.' : ''),
        empty: (st) => {
          const name = DOC_PAGES[state.docType].title[0].toLowerCase();
          if (st.search || Object.values(st.active()).some((v) => v && v !== true)) return `No ${name} match.`;
          if (state.docType === 'credit_note') return 'No credit notes yet. Open an issued tax invoice and use <b>Credit note</b> to make one.';
          if (state.docType === 'sales_order') return 'No sales orders yet. Use <b>+ New sales order</b>, or open a quotation the customer accepted and use <b>Make sales order</b>.';
          return `No ${name} yet. Use <b>+ New ${NEW_DOC[state.docType]}</b>, or open an enquiry and go to <b>Quotes &amp; invoices</b>.`;
        },
      });
      D.bindActions(docState.list.tbody, docState.byId, reload);
      docState.list.tbody.addEventListener('click', (ev) => {
        const link = ev.target.closest('[data-open-enquiry]');
        if (link) openEnquiryDrawer(Number(link.dataset.openEnquiry));
      });
    }
    // Each document type is its own page: a fresh list when the type changes. The address then says
    // which search, filters and sort to show (a plain address: the whole list, newest first).
    if (docState.type !== state.docType) {
      docState.type = state.docType;
      docState.list.reset();
    }
    docState.list.fromUrl();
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
    Object.values(CP_FIELDS).forEach((id) => cpFieldError($(id), ''));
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

  // A refusal about one field (the server names it: err.data.field) shows under that field, which
  // gets the focus; the message goes as soon as that field is typed in. Anything else shows in the
  // box at the top of the form.
  function cpFieldError(input, message) {
    setFieldError(input, message);
    const box = message && $(`${input.id}Error`);
    if (box && box.previousElementSibling !== input) input.after(box); // right under the field
  }
  $('companyProfileForm').addEventListener('input', (e) => {
    if (e.target.id && $(`${e.target.id}Error`) && e.target.closest('#companyProfileForm')) cpFieldError(e.target, '');
  });

  $('companyProfileForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const form = ev.currentTarget;
    const errBox = form.querySelector('[data-el="error"]');
    const btn = $('cpSaveBtn');
    errBox.classList.add('hidden');
    Object.values(CP_FIELDS).forEach((id) => cpFieldError($(id), '')); // notes from the last try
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
      const field = err.data && CP_FIELDS[err.data.field] ? $(CP_FIELDS[err.data.field]) : null;
      if (field) {
        cpFieldError(field, err.message);
        field.focus();
      } else {
        errBox.textContent = err.message;
        errBox.classList.remove('hidden');
      }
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
  // The exhibition and dates are kept in the address (/admin?exhibitionId=2&from=…&to=…, India days),
  // replaced rather than added, so a refresh, Back or a shared link shows the same figures. A plain
  // /admin (the menu) keeps the filters as they were.
  // The address is read only when the page is entered (the menu, a link, a refresh, Back and
  // Forward), never by a load that a change of the filters starts: the fields on screen are what the
  // person is typing.
  const DASH_URL = [['exhibitionId', 'dashExhibitionFilter'], ['from', 'dashDateFrom'], ['to', 'dashDateTo']];
  const dash = { today: '', seq: 0, loaded: false, open: { whatsapp: 0, email: 0, total: 0 } };
  const onDashboardPage = () => window.location.pathname.replace(/\/+$/, '') === '/admin';

  function dashFromUrl() {
    if (!onDashboardPage()) return;
    const p = new URLSearchParams(window.location.search);
    if (!DASH_URL.some(([k]) => p.has(k))) return;
    DASH_URL.forEach(([k, id]) => {
      const v = p.get(k) || '';
      // An exhibition the list does not have, or a date that is not real, leaves that filter empty.
      $(id).value = k === 'exhibitionId' ? (/^\d+$/.test(v) ? v : '') : (window.LiscoTime.isFullDay(v) ? v : '');
    });
  }

  // A date being typed with the keyboard: the field reads '0002-12-15', then '0020-12-15' and
  // '0202-12-15', while the year 2026 goes in. Such a date is not finished: nothing loads, nothing
  // is said and the field is left alone until the year is.
  const typingDate = (...ids) => ids.some((id) => {
    const v = $(id).value;
    return window.LiscoTime.isDay(v) && v < '1900-01-01';
  });
  // Left unfinished (15/12/26 typed, then Tab or a click elsewhere): the box is marked and a message
  // says what is wrong (by the dates; a toast on Enquiries, as for its other date message) instead of
  // the old figures silently staying. Fixing the year loads as usual and clears it.
  const SHORT_YEAR = 'Type the full year (e.g. 2026).';
  [['dashDateFrom', 'dashDateTo', 'dashRangeError'], ['repDateFrom', 'repDateTo', 'repRangeError'], ['enqFilterFrom', 'enqFilterTo', '']].forEach(([fromId, toId, errorId]) => {
    [fromId, toId].forEach((id) => $(id).addEventListener('blur', () => {
      if (!typingDate(id)) return;
      $(id).setAttribute('aria-invalid', 'true');
      if (!errorId) { showToast(SHORT_YEAR, true); return; }
      $(errorId).textContent = SHORT_YEAR;
      $(errorId).classList.remove('hidden');
    }));
  });

  // Writes filters into the address of the page on screen (replacing it), keeping anything else in it.
  function filtersToUrl(pairs) {
    const p = new URLSearchParams(window.location.search);
    pairs.forEach(([k, v]) => { if (v) p.set(k, v); else p.delete(k); });
    const q = p.toString();
    const url = `${window.location.pathname}${q ? `?${q}` : ''}${window.location.hash}`;
    if (url !== window.location.pathname + window.location.search + window.location.hash) window.history.replaceState(window.history.state, '', url);
  }
  function dashToUrl() {
    if (onDashboardPage()) filtersToUrl(DASH_URL.map(([k, id]) => [k, $(id).value]));
  }

  // A From date after the To date: a message by the dates, and the figures (still those of the dates
  // before, if any were loaded) greyed out and out of reach until it is fixed. True while the dates
  // are the wrong way round.
  function datesReversed(fromId, toId, errorId, figures, loaded) {
    const from = $(fromId).value;
    const to = $(toId).value;
    const bad = Boolean(from && to && from > to);
    [fromId, toId].forEach((id) => $(id).setAttribute('aria-invalid', bad ? 'true' : 'false'));
    // Opened reversed (a refresh, a shared link): nothing was ever loaded, so there is nothing "before".
    if (bad) $(errorId).textContent = `The From date is after the To date. ${loaded ? 'The figures below are still for the dates you had before.' : 'Fix the dates to see the figures.'}`;
    $(errorId).classList.toggle('hidden', !bad);
    figures.forEach((el) => {
      el.inert = bad;
      el.style.opacity = bad ? '0.4' : '';
    });
    return bad;
  }
  function dashReversed() {
    return datesReversed('dashDateFrom', 'dashDateTo', 'dashRangeError', document.querySelectorAll('#view-dashboard [data-dash-figures]'), dash.loaded);
  }

  // fromUrl: the page is being entered, so the address says which filters to show first.
  async function loadDashboard({ fromUrl = false } = {}) {
    if (fromUrl) dashFromUrl();
    if (typingDate('dashDateFrom', 'dashDateTo')) return;
    dashToUrl();
    const seq = ++dash.seq;
    if (dashReversed()) return;
    const params = new URLSearchParams();
    if ($('dashExhibitionFilter').value) params.set('exhibitionId', $('dashExhibitionFilter').value);
    if ($('dashDateFrom').value) params.set('dateFrom', $('dashDateFrom').value);
    if ($('dashDateTo').value) params.set('dateTo', $('dashDateTo').value);
    const qs = params.toString();

    const data = await api(`/api/reports/dashboard${qs ? '?' + qs : ''}`);
    if (seq !== dash.seq) return; // newer filters are already on their way
    const k = data.kpis;
    dash.today = data.today || window.LiscoTime.today(); // the India day the Today tile counts
    // "Today" is today in India (for the chosen exhibition) whatever the From and To dates: the
    // server counts it so, and the tile opens exactly that list.
    const todayCount = k.todayEnquiries;
    dash.loaded = true;
    $('kpiTotalEnquiries').textContent = k.totalEnquiries;
    $('kpiTodayEnquiries').textContent = todayCount;
    // Open conversations of the visitors the filters pick, per channel.
    const open = k.openConversationsByChannel || { whatsapp: 0, email: 0, total: Number(k.openConversations || 0) };
    dash.open = open;
    $('kpiOpenConversations').textContent = open.total;
    $('kpiOpenWa').textContent = open.whatsapp;
    $('kpiOpenEmail').textContent = open.email;
    $('kpiAwaitingReply').textContent = k.awaitingReply || 0;
    const waiting = k.awaitingReplyByChannel;
    $('kpiAwaitingReply').parentElement.title = waiting ? `Waiting for a reply: ${waiting.whatsapp} on WhatsApp, ${waiting.email} by email` : '';
    $('kpiWelcomeFailed').textContent = k.welcomeFailed || 0;
    // Highlighted only when something actually failed; a red zero reads as an alarm.
    $('kpiCardWelcomeFailed').classList.toggle('has-value', Number(k.welcomeFailed || 0) > 0);

    renderCaptureDonut($('dashCaptureChart'), data.scanBreakdown || {});
    renderDailyColumns($('dashDailyChart'), data.last14Days || []);

    // Latest visitors: a row opens that enquiry (click, or Enter on the row).
    const tbody = $('dashRecentTableBody');
    // On a phone the time shows as two short lines ('25 Dec' over '4:25 pm'; the year only when it
    // is not this year), so the pinned Date column leaves room for the company.
    const shortWhen = (v) => {
      const s = window.LiscoTime.shortDateTime(v);
      const cut = s.lastIndexOf(', ');
      return cut < 0 ? escapeHtml(s) : `<span>${escapeHtml(s.slice(0, cut))}</span><span>${escapeHtml(s.slice(cut + 2))}</span>`;
    };
    tbody.innerHTML = (data.recentEnquiries || [])
      .map((e) => `
        <tr class="row-open" data-row-id="${Number(e.id)}" tabindex="0" aria-label="Open enquiry ${escapeHtml(e.enquiry_code)} for ${escapeHtml(e.company_name)}">
          <td class="tabular"><span class="badge badge-code">${escapeHtml(e.enquiry_code)}</span></td>
          <td><strong class="clamp-2" style="color:var(--text-primary);" title="${escapeHtml(e.company_name)}">${escapeHtml(e.company_name)}</strong><div class="clamp-2" style="font-size:12px; color:var(--text-muted);">${escapeHtml(e.contact_name)}</div></td>
          <td>${escapeHtml(e.exhibition_name)}</td>
          <td>${escapeHtml(e.salesperson_name)}</td>
          <td class="tabular dash-when" style="font-size:12px; color:var(--text-muted);" data-sort-value="${escapeHtml(e.created_at || '')}" title="${escapeHtml(window.LiscoTime.dateTime(e.created_at))}"><span class="when-long">${escapeHtml(window.LiscoTime.dateTime(e.created_at))}</span><span class="when-short">${shortWhen(e.created_at)}</span></td>
        </tr>
      `)
      .join('') || '<tr><td colspan="5" class="empty-state">No enquiries captured for the selected filters.</td></tr>';
    wireRowClicks(tbody, (id) => openEnquiryDrawer(id).catch((err) => {
      window.LiscoPanels.closed('enquiry');
      showToast(err.message, true);
    }));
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

  // A column chart's label sits centred under its bar and may run wider than the bar (on a phone),
  // without widening that column or running past the card's edge.
  const COL_LABEL_STYLE = 'display:flex;justify-content:center;min-width:0';

  // The server's 14 India days, ending on the "To" date when one is set, otherwise today; days with
  // no enquiries are included so gaps are visible.
  function renderDailyColumns(box, last14) {
    const days = last14.map((d) => ({ day: String(d.day), value: Number(d.enquiry_count || 0) }));
    const max = Math.max(1, ...days.map((d) => d.value));
    const total = days.reduce((n, d) => n + d.value, 0);
    const fmt = (d) => window.LiscoTime.day(d, { year: undefined });
    box.innerHTML = `
      <div class="cols-summary"><strong class="tabular">${total}</strong> enquiries in these 14 days</div>
      <div class="cols" role="img" aria-label="Enquiries per day for the last 14 days">
        ${days.map((d, i) => `
          <button type="button" class="col" data-day="${d.day}" title="${fmt(d.day)}: ${d.value} ${d.value === 1 ? 'enquiry' : 'enquiries'}">
            <span class="col-plot">
              <span class="col-val tabular">${d.value || ''}</span>
              <span class="col-bar" style="height:${d.value ? Math.max(3, (d.value / max) * 85) : 0}%"></span>
            </span>
            <span class="col-day" style="${COL_LABEL_STYLE}">${i % 2 === 1 ? fmt(d.day) : '&nbsp;'}</span>
          </button>`).join('')}
      </div>`;
    box.querySelectorAll('[data-day]').forEach((el) => el.addEventListener('click', () => drillToEnquiries({ dateFrom: el.dataset.day, dateTo: el.dataset.day })));
  }

  // A filter change goes into the address (loadDashboard writes it), then the figures load for it.
  ['dashExhibitionFilter', 'dashDateFrom', 'dashDateTo'].forEach((id) => {
    $(id).addEventListener('change', () => { loadDashboard().catch((err) => showToast(err.message, true)); });
  });
  $('dashResetFilterBtn').addEventListener('click', () => {
    $('dashExhibitionFilter').value = '';
    $('dashDateFrom').value = '';
    $('dashDateTo').value = '';
    loadDashboard().catch((err) => showToast(err.message, true));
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
    const t = dash.today || window.LiscoTime.today(); // the India day the tile counted
    drillToEnquiries({ dateFrom: t, dateTo: t });
  });

  // Open conversations: WhatsApp and Email each open their page; a click elsewhere on the tile opens
  // the one with open chats. The list opens on the open chats of the dashboard's exhibition, also
  // when the inbox already shows that channel (left on Resolved, or with other filters):
  // LiscoInbox.showList sets that list (and saves it where the list keeps its settings). An inbox
  // without it reads each channel's settings from this tab's sessionStorage, written here instead.
  function openConversationsList(channel) {
    const exhibition = $('dashExhibitionFilter').value || '';
    if (window.LiscoInbox && typeof window.LiscoInbox.showList === 'function') {
      window.LiscoInbox.showList({ channel, status: 'open', tab: 'all', exhibition });
    } else if (!inboxUi.mounted || state.inboxChannel !== channel) {
      const list = { tab: 'all', status: 'open', q: '', label: '', exhibition, unreadOnly: false, assignee: '' };
      try {
        window.sessionStorage.setItem(`lisco.inbox.list.${state.user ? state.user.id : 'anon'}.admin.${channel}`, JSON.stringify(list));
      } catch { /* storage off: the list opens as it was */ }
    }
    switchView('inbox', channel);
  }
  $('kpiCardConversations').addEventListener('click', (e) => {
    const pick = e.target.closest('[data-conv-channel]');
    const open = dash.open;
    openConversationsList(pick ? pick.dataset.convChannel : (open.whatsapp > 0 || !open.email ? 'whatsapp' : 'email'));
  });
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
  // Each filter: its name in the address, its control, its name in the API. Every filter applies as
  // soon as it changes (the search as you type, or at once with Enter).
  const ENQ_FILTERS = [
    ['q', 'enqFilterSearch', 'search'],
    ['salespersonId', 'enqFilterSalesperson', 'salespersonId'],
    ['productId', 'enqFilterProduct', 'productId'],
    ['exhibitionId', 'enqFilterExhibition', 'exhibitionId'],
    ['welcome', 'enqFilterWelcome', 'welcomeStatus'],
    ['status', 'enqFilterStatus', 'status'],
    ['scan', 'enqFilterScan', 'scanMethod'],
    ['from', 'enqFilterFrom', 'dateFrom'],
    ['to', 'enqFilterTo', 'dateTo'],
  ];
  const ENQ_SORT_DEFAULT = { by: 'created_at', dir: 'DESC' };
  const ENQ_LIMIT_DEFAULT = 15;
  const enqFilterValue = (id) => (id === 'enqFilterSearch' ? $(id).value.trim() : $(id).value);

  // The list as the API takes it. The exports get the same filters and the order on screen.
  function getEnquiryQueryString(includePaging = true) {
    const params = new URLSearchParams();
    ENQ_FILTERS.forEach(([, id, apiName]) => {
      const v = enqFilterValue(id);
      if (v) params.set(apiName, v);
    });
    if (includePaging) {
      params.set('page', String(state.enqPage));
      params.set('limit', String(state.enqLimit));
    }
    params.set('sortBy', state.enqSortBy);
    params.set('sortDir', state.enqSortDir);
    return params.toString();
  }

  // --- The list in the address ---
  // Filters, search, sort and page are kept in the address (?status=new&q=acme&sort=company_name-desc
  // &page=2; only what differs from the default), written with replaceState as the list changes, so
  // a refresh, Back / Forward and a shared link show the same list. An open enquiry (?enquiry=) and
  // the rest of the address are left alone. The address wins on a refresh, a link and Back / Forward;
  // the filters on screen win when they were just changed (by the person, a dashboard tile or a
  // report row). The sidebar's Enquiries and the Dashboard's "All enquiries" show the whole list.
  const ENQ_URL_KEYS = [...ENQ_FILTERS.map(([key]) => key), 'sort', 'page', 'limit'];
  const ENQ_URL_MARK = 'lxEnquiryList'; // on history entries this list has written
  let enqUrlShown = ''; // the list's part of the address when the list was last loaded
  let enqShowAll = false;

  function enqListParams() {
    const p = new URLSearchParams();
    ENQ_FILTERS.forEach(([key, id]) => {
      const v = enqFilterValue(id);
      if (v) p.set(key, v);
    });
    if (state.enqSortBy !== ENQ_SORT_DEFAULT.by || state.enqSortDir !== ENQ_SORT_DEFAULT.dir) {
      p.set('sort', `${state.enqSortBy}${state.enqSortDir === 'DESC' ? '-desc' : ''}`);
    }
    if (state.enqPage > 1) p.set('page', String(state.enqPage));
    if (state.enqLimit !== ENQ_LIMIT_DEFAULT) p.set('limit', String(state.enqLimit));
    return p;
  }
  const enqUrlText = (p) => ENQ_URL_KEYS.filter((k) => p.get(k)).map((k) => `${k}=${p.get(k)}`).join('&');

  function enqListFromUrl(p) {
    ENQ_FILTERS.forEach(([key, id]) => {
      const el = $(id);
      let v = (p.get(key) || '').trim();
      if (el.type === 'date' && v && !window.LiscoTime.isFullDay(v)) v = '';
      el.value = v;
      if (el.value !== v) el.value = ''; // not one of the choices
    });
    const m = /^([a-z_]+?)(-desc)?$/.exec(p.get('sort') || '');
    const known = m && (m[1] === ENQ_SORT_DEFAULT.by || document.querySelector(`#enquiriesTable .sort-btn[data-sort="${m[1]}"]`));
    state.enqSortBy = known ? m[1] : ENQ_SORT_DEFAULT.by;
    state.enqSortDir = known ? (m[2] ? 'DESC' : 'ASC') : ENQ_SORT_DEFAULT.dir;
    state.enqPage = Math.max(1, Number.parseInt(p.get('page') || '1', 10) || 1);
    const size = $('enqPageSizeSelect');
    size.value = p.get('limit') || String(ENQ_LIMIT_DEFAULT);
    if (!size.value) size.value = String(ENQ_LIMIT_DEFAULT);
    state.enqLimit = Number(size.value) || ENQ_LIMIT_DEFAULT;
  }

  function resetEnquiryFilters() {
    ENQ_FILTERS.forEach(([, id]) => { $(id).value = ''; });
    state.enqPage = 1;
  }

  // Which wins before a load: the address or what is on screen.
  function enqListFollowsUrl() {
    const showAll = enqShowAll;
    enqShowAll = false;
    if (state.currentView !== 'enquiries' || parseRoute(window.location).view !== 'enquiries') return;
    const inUrl = new URLSearchParams(window.location.search);
    const text = enqUrlText(inUrl);
    const st = window.history.state;
    const written = Boolean(st && st[ENQ_URL_MARK]);
    if (showAll) resetEnquiryFilters();
    // A bare /admin/enquiries that this list never wrote is a new step to the page (a dashboard tile
    // or report row has just set the filters): what is on screen stands.
    else if (text !== enqUrlShown && (text || written)) enqListFromUrl(inUrl);
  }

  function enqListToUrl() {
    if (state.currentView !== 'enquiries' || parseRoute(window.location).view !== 'enquiries') return;
    const mine = enqListParams();
    const rest = new URLSearchParams(window.location.search);
    ENQ_URL_KEYS.forEach((k) => rest.delete(k));
    rest.forEach((v, k) => mine.append(k, v));
    const qs = mine.toString().replace(/%2C/gi, ',');
    const url = `${window.location.pathname}${qs ? `?${qs}` : ''}${window.location.hash}`;
    const st = window.history.state;
    if (url !== window.location.pathname + window.location.search + window.location.hash || !(st && st[ENQ_URL_MARK])) {
      window.history.replaceState({ ...(st && typeof st === 'object' ? st : {}), [ENQ_URL_MARK]: true }, '', url);
    }
    enqUrlShown = enqUrlText(enqListParams());
  }

  // The sidebar's Enquiries (a click the unsaved-changes guard let through) and the Dashboard's
  // "All enquiries" (window.adminNav) open the whole list.
  document.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('.side-link[data-view="enquiries"]')) enqShowAll = true;
  }, true);
  const adminNavTo = window.adminNav;
  window.adminNav = (view, ...rest) => {
    if (view === 'enquiries') enqShowAll = true;
    return adminNavTo(view, ...rest);
  };

  // Quick chips: presets for the Status and date filters (the other filters stay). The chip lit is
  // the one that describes the list, whoever set the filters.
  function enquiryChipNow() {
    const status = $('enqFilterStatus').value;
    const from = $('enqFilterFrom').value;
    const to = $('enqFilterTo').value;
    if (!from && !to) return status === '' ? 'all' : status;
    return !status && from === to && from === window.LiscoTime.today() ? 'today' : '';
  }
  function syncEnquiryChips() {
    const on = enquiryChipNow();
    document.querySelectorAll('#enqQuickChips .filter-chip').forEach((c) => {
      c.classList.toggle('active', c.dataset.chip === on);
      c.setAttribute('aria-pressed', String(c.dataset.chip === on));
    });
  }

  const LEAD_STATUSES = [['new', 'New'], ['contacted', 'Contacted'], ['qualified', 'Qualified'], ['closed', 'Closed']];
  const leadStatusLabel = (s) => (LEAD_STATUSES.find(([v]) => v === s) || LEAD_STATUSES[0])[1];

  let enqLoadSeq = 0;
  async function loadEnquiries() {
    enqListFollowsUrl();
    syncEnquiryChips();
    // A date whose year is still being typed ('0202-12-15'): nothing loads until it is finished.
    if (typingDate('enqFilterFrom', 'enqFilterTo')) return;
    if (rangeIsInverted('enqFilterFrom', 'enqFilterTo')) return;
    enqListToUrl();
    const seq = ++enqLoadSeq;
    const qs = getEnquiryQueryString(true);
    const data = await api(`/api/enquiries?${qs}`);
    if (seq !== enqLoadSeq) return; // a newer load is on its way
    const pg = data.pagination || { total: (data.enquiries || []).length, page: 1, limit: state.enqLimit, totalPages: 1 };
    // A page that no longer exists (an old link, fewer visitors now): the last one.
    if (pg.page > pg.totalPages && state.enqPage > 1) {
      state.enqPage = pg.totalPages;
      return loadEnquiries();
    }
    state.enquiries = data.enquiries || [];
    state.enqTotalPages = pg.totalPages;

    $('enqResultCountBadge').textContent = `${pg.total} ${pg.total === 1 ? 'result' : 'results'}`;
    $('enqPaginationInfo').textContent = `Page ${pg.page} of ${pg.totalPages} (${pg.total} total)`;
    $('enqPrevPageBtn').disabled = pg.page <= 1;
    $('enqNextPageBtn').disabled = pg.page >= pg.totalPages;

    const tbody = $('enquiriesTableBody');
    // The row (or its View button) that an open drawer gives the focus back to is drawn again below.
    const back = state.lastFocusedEl;
    const backTo = back && tbody.contains(back) ? (back.matches('tr[data-row-id]') ? `tr[data-row-id="${back.dataset.rowId}"]` : (back.matches('.view-enq-btn') ? `.view-enq-btn[data-id="${back.dataset.id}"]` : '')) : '';
    tbody.innerHTML = state.enquiries
      .map((e) => {
        const prods = cellListHtml(e.products, (p) => `<span class="cell-chip" title="${escapeHtml(p.product_name)} × ${Number(p.quantity)}"><span class="cell-chip-name">${escapeHtml(p.product_name)}</span><b>${Number(p.quantity)}</b></span>`, 1);
        return `
          <tr class="row-open" data-row-id="${e.id}" tabindex="0" aria-label="Open enquiry ${escapeHtml(e.enquiry_code)} for ${escapeHtml(e.company_name)}">
            <td class="tabular"><strong style="color:var(--text-primary);">${escapeHtml(e.enquiry_code)}</strong><div style="font-size:11.5px; color:var(--text-muted); white-space:normal;">${escapeHtml(window.LiscoTime.dateTime(e.created_at))}</div></td>
            <td><strong class="clamp-2" style="color:var(--text-primary);" title="${escapeHtml(e.company_name)}">${escapeHtml(e.company_name)}</strong><div class="clamp-2" style="font-size:12px; color:var(--text-muted);">${escapeHtml(e.contact_name)}${e.designation ? ` / ${escapeHtml(e.designation)}` : ''}</div></td>
            <td class="tabular" style="font-size:12px;">${escapeHtml(e.mobile)}<div style="color:var(--text-muted);">${escapeHtml(e.email || '')}</div></td>
            <td style="font-size:12px;">${prods ? `<span class="cell-count" title="This column sorts by number of product lines">${e.products.length} line${e.products.length === 1 ? '' : 's'}</span>${prods}` : '<span class="cell-empty">None</span>'}</td>
            <td>${escapeHtml(e.salesperson_name)}</td>
            <td style="font-size:12px;"><span class="clamp-2">${escapeHtml(e.exhibition_name)}</span></td>
            <td>${welcomeCellHtml(e.welcome)}</td>
            <td><span class="badge ${leadStatusBadgeClass(e.status)}">${escapeHtml(leadStatusLabel(e.status || 'new'))}</span></td>
            <td><button type="button" class="btn btn-secondary btn-sm view-enq-btn" data-id="${e.id}" aria-label="View enquiry ${escapeHtml(e.enquiry_code)}">View</button></td>
          </tr>
        `;
      })
      .join('') || '<tr><td colspan="9" class="empty-state">No enquiries match your active filters.</td></tr>';

    tbody.querySelectorAll('.view-enq-btn').forEach((btn) => {
      btn.addEventListener('click', () => openEnquiryDrawer(Number(btn.dataset.id)));
    });
    wireRowClicks(tbody, openEnquiryDrawer);
    if (backTo && tbody.querySelector(backTo)) state.lastFocusedEl = tbody.querySelector(backTo);
    // The headers say the order only once the rows are in it (not while they load, nor after a
    // load that failed or was not made).
    syncEnquirySortIndicators();
  }

  let enqSearchTimer = null;
  $('enqFilterSearch').addEventListener('input', () => {
    state.enqPage = 1;
    clearTimeout(enqSearchTimer);
    enqSearchTimer = setTimeout(loadEnquiries, 220);
  });
  // Enter searches at once.
  $('enqFilterSearch').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    clearTimeout(enqSearchTimer);
    state.enqPage = 1;
    loadEnquiries();
  });
  ['enqFilterSalesperson', 'enqFilterProduct', 'enqFilterExhibition', 'enqFilterWelcome', 'enqFilterStatus', 'enqFilterScan', 'enqFilterFrom', 'enqFilterTo'].forEach((id) => {
    $(id).addEventListener('change', () => {
      state.enqPage = 1;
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

  // A chip sets the Status and date filters (today is the India day).
  document.querySelectorAll('#enqQuickChips .filter-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const today = window.LiscoTime.today();
      const preset = { all: ['', '', ''], today: ['', today, today], new: ['new', '', ''], qualified: ['qualified', '', ''] }[chip.dataset.chip];
      if (!preset) return;
      [$('enqFilterStatus').value, $('enqFilterFrom').value, $('enqFilterTo').value] = preset;
      state.enqPage = 1;
      loadEnquiries();
    });
  });

  $('resetEnqFiltersBtn').addEventListener('click', () => {
    resetEnquiryFilters();
    loadEnquiries();
  });

  // The files hold the list as filtered and sorted on screen, all pages; named with the India date.
  $('exportEnquiriesExcelBtn').addEventListener('click', () => {
    downloadFile(`/api/enquiries/export/excel?${getEnquiryQueryString(false)}`, `exhibition-enquiries-${window.LiscoTime.fileDay()}.xlsx`);
  });

  $('exportEnquiriesCsvBtn').addEventListener('click', () => {
    downloadFile(`/api/enquiries/export/csv?${getEnquiryQueryString(false)}`, `exhibition-enquiries-${window.LiscoTime.fileDay()}.csv`);
  });


  // ---- Product lines on an enquiry: add, remove, change quantity ----
  const QTY_MAX = 100000;
  // What is wrong with a quantity as typed ('' when it is fine): a whole number from 1 to 100,000.
  function quantityProblem(raw, badInput) {
    const text = String(raw ?? '').trim();
    if (badInput) return 'Use a whole number from 1 to 100,000 for the quantity.';
    if (!text) return 'Enter a quantity from 1 to 100,000.';
    const n = Number(text);
    if (!Number.isFinite(n) || !Number.isInteger(n)) return 'Use a whole number from 1 to 100,000 for the quantity.';
    if (n < 1) return 'The quantity must be at least 1.';
    if (n > QTY_MAX) return 'The quantity can be 100,000 at most.';
    return '';
  }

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
                <div class="field-error prod-line-error" id="prodQtyError${i}"${l.qtyProblem ? '' : ' hidden'}>${escapeHtml(l.qtyProblem || '')}</div>
              </div>
              <div class="prod-line-side">
                <label class="prod-line-qty-label" for="prodQty${i}">Qty</label>
                <input type="number" id="prodQty${i}" class="form-control prod-line-qty${l.qtyProblem ? ' is-invalid' : ''}" data-idx="${i}" min="1" max="${QTY_MAX}" step="1" inputmode="numeric" value="${escapeHtml(l.qtyText)}" aria-invalid="${l.qtyProblem ? 'true' : 'false'}" aria-describedby="prodQtyError${i}" />
                <button type="button" class="btn btn-outline btn-sm prod-line-remove" data-idx="${i}">Remove</button>
              </div>
            </div>`).join('') : '<div class="cell-empty">No products on this enquiry yet. Add one below.</div>'}
        </div>
        <div class="prod-add-row" data-save-ignore>
          <select id="prodAddSelect" class="form-control" aria-label="Product to add">${options || '<option value="">No more products in the catalog</option>'}</select>
          <input type="number" id="prodAddQty" class="form-control" min="1" max="${QTY_MAX}" step="1" inputmode="numeric" value="1" aria-label="Quantity to add" aria-describedby="prodAddError" />
          <button type="button" class="btn btn-secondary btn-sm" id="prodAddBtn">Add</button>
        </div>
        <div class="field-error" id="prodAddError" role="alert" hidden></div>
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

  // The products of enquiry `en` as a form in the drawer. A quantity that is not a whole number from
  // 1 to 100,000 shows a message by its line and stops Save; nothing else is kept in its place.
  // opts.onCancel() draws the products again as they were; opts.onSaved() after a save.
  function openProductLineEditor(en, opts = {}) {
    const section = $('drawerProductsSection');
    if (!section) return;
    const lines = (en.products || []).map((p) => ({
      product_id: Number(p.product_id),
      product_name: p.product_name,
      sku: p.sku,
      unit_price: Number(p.unit_price || 0),
      unit_label: p.unit_label,
      quantity: Number(p.quantity),
      qtyText: String(Number(p.quantity)),
      qtyProblem: '',
      requirement_notes: p.requirement_notes || '',
    }));
    // The form is drawn again after every add / remove, so it says itself whether the lines differ.
    const linesKey = () => JSON.stringify(lines.map((l) => [l.product_id, l.qtyText.trim(), l.requirement_notes || '']));
    const startKey = linesKey();
    const showQtyProblem = (i) => {
      const l = lines[i];
      const input = $(`prodQty${i}`);
      const msg = $(`prodQtyError${i}`);
      if (!l || !input || !msg) return;
      input.classList.toggle('is-invalid', Boolean(l.qtyProblem));
      input.setAttribute('aria-invalid', l.qtyProblem ? 'true' : 'false');
      msg.textContent = l.qtyProblem;
      msg.hidden = !l.qtyProblem;
    };

    const render = () => {
      section.innerHTML = `
        <div class="section-head"><span>Edit products</span></div>
        ${productLineEditorHtml(lines)}`;
      $('prodLinesTotal').innerHTML = productLinesTotalText(lines);
      window.LiscoSaveState?.ready($('prodLinesForm'), linesKey() !== startKey);

      $('prodLinesList').addEventListener('input', (ev) => {
        const qty = ev.target.closest('.prod-line-qty');
        if (qty) {
          const i = Number(qty.dataset.idx);
          const line = lines[i];
          if (line) {
            line.qtyText = qty.value;
            line.qtyProblem = quantityProblem(qty.value, qty.validity && qty.validity.badInput);
            line.quantity = line.qtyProblem ? 0 : Number(qty.value);
            showQtyProblem(i);
            $('prodLinesError').classList.add('hidden');
          }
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

      const addError = (text) => {
        const box = $('prodAddError');
        box.textContent = text;
        box.hidden = !text;
        $('prodAddQty').setAttribute('aria-invalid', text ? 'true' : 'false');
      };
      $('prodAddQty').addEventListener('input', () => addError(''));
      $('prodAddBtn').addEventListener('click', () => {
        addError('');
        const prodId = Number($('prodAddSelect').value);
        const prod = state.products.find((p) => Number(p.id) === prodId);
        if (!prod) {
          addError('Pick a product from the list first.');
          return;
        }
        const qtyBox = $('prodAddQty');
        const problem = quantityProblem(qtyBox.value, qtyBox.validity && qtyBox.validity.badInput);
        if (problem) {
          addError(problem);
          qtyBox.focus();
          return;
        }
        lines.push({
          product_id: prodId,
          product_name: prod.name,
          sku: prod.sku,
          unit_price: Number(prod.unit_price || 0),
          unit_label: prod.unit_label || 'Unit',
          quantity: Number(qtyBox.value),
          qtyText: String(Number(qtyBox.value)),
          qtyProblem: '',
          requirement_notes: '',
        });
        render();
      });

      $('cancelProdLinesBtn').addEventListener('click', () => (opts.onCancel ? opts.onCancel() : openEnquiryDrawer(en.id)));

      $('prodLinesForm').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const errBox = $('prodLinesError');
        errBox.classList.add('hidden');
        if (!lines.length) {
          errBox.textContent = 'An enquiry needs at least one product.';
          errBox.classList.remove('hidden');
          return;
        }
        // The boxes as they are now (a value the browser could not read counts as wrong).
        lines.forEach((l, i) => {
          const input = $(`prodQty${i}`);
          if (input) l.qtyProblem = quantityProblem(input.value, input.validity && input.validity.badInput);
          showQtyProblem(i);
        });
        const bad = lines.filter((l) => l.qtyProblem);
        if (bad.length) {
          errBox.textContent = bad.length === 1 ? `Check the quantity for ${bad[0].product_name}.` : `Check the quantity of ${bad.length} products.`;
          errBox.classList.remove('hidden');
          const first = $(`prodQty${lines.indexOf(bad[0])}`);
          if (first) first.focus();
          return;
        }
        const btn = $('saveProdLinesBtn');
        btn.disabled = true;
        btn.textContent = 'Saving...';
        try {
          const res = await api(`/api/enquiries/${en.id}/products`, {
            method: 'PUT',
            body: JSON.stringify({
              products: lines.map((l) => ({
                product_id: l.product_id,
                quantity: Number(l.qtyText),
                requirement_notes: l.requirement_notes || '',
              })),
            }),
          });
          if (opts.onSaved) await opts.onSaved(res && res.enquiry);
          else await openEnquiryDrawer(en.id);
          showToast('Products updated');
        } catch (err) {
          if (!$('prodLinesForm')) return showToast(err.message, true);
          errBox.textContent = err.message;
          errBox.classList.remove('hidden');
          btn.disabled = false;
          btn.textContent = 'Save products';
        }
      });
    };

    render();
  }

  // ---- The enquiry drawer ----
  // Every date and time in it is India time. Saving the status, the details, the products or a note
  // draws only the parts that changed: the tab on screen and anything typed elsewhere stay.
  const CAPTURE_LABELS = { qr: 'QR scan', ocr: 'Card photo (OCR)', manual: 'Typed by hand' };
  const NOTE_MAX = 2000;
  // The edit form: field, what the server calls it, its longest length (as the server allows).
  const ENQ_EDIT_FIELDS = [
    ['edCompany', 'company_name', 160], ['edContact', 'contact_name', 120], ['edMobile', 'mobile', 32],
    ['edWhatsapp', 'whatsapp_number', 32], ['edEmail', 'email', 254], ['edDesig', 'designation', 120],
    ['edWeb', 'website', 300], ['edAddr', 'address', 400], ['edCity', 'city', 80], ['edState', 'state', 80],
    ['edPincode', 'pincode', 20],
  ];
  // The same phone written two ways (+91 98765 43210 and 9876543210).
  function samePhoneNumber(a, b) {
    const x = String(a || '').replace(/\D/g, '');
    const y = String(b || '').replace(/\D/g, '');
    return Boolean(x && y) && (x === y || (x.length >= 10 && y.length >= 10 && x.slice(-10) === y.slice(-10)));
  }
  let enqDrawerSeq = 0;
  const drawerShowsEnquiry = (id) => Boolean($('drawerBackdrop').classList.contains('open')
    && state.drawerPanel && state.drawerPanel.key === 'enquiry' && Number(state.drawerPanel.id) === Number(id));

  function enquiryNotesHtml(e) {
    const list = e.notes_list || [];
    if (!list.length) return '<div style="font-size:12.5px; color:var(--text-muted);">No internal notes added.</div>';
    return list.map((n) => `
      <div style="padding:8px 10px; border-left:3px solid var(--brand-600); background:var(--bg-canvas); margin-bottom:8px;">
        <div style="font-size:13px; white-space:pre-wrap; overflow-wrap:anywhere;">${escapeHtml(n.note)}</div>
        <div style="font-size:11px; color:var(--text-muted); margin-top:3px;">${escapeHtml(n.user_name || 'Someone')} &bull; ${escapeHtml(window.LiscoTime.dateTime(n.created_at))}</div>
      </div>`).join('');
  }

  // Each entry: the server's plain sentence, who did it and when. A quotation or invoice of the
  // visitor shows its number as a link that opens it.
  function enquiryHistoryHtml(e) {
    const list = e.edit_history || [];
    if (!list.length) return '<div style="font-size:12.5px; color:var(--text-muted);">No edit history recorded.</div>';
    return list.map((h) => {
      const words = h.text || String(h.action || '').replace(/[._]+/g, ' ').trim().replace(/^./, (c) => c.toUpperCase());
      let text = escapeHtml(words);
      if (h.document_id && h.document_number) {
        const num = escapeHtml(h.document_number);
        const link = `<button type="button" class="link-btn" data-open-doc="${Number(h.document_id)}">${num}</button>`;
        text = text.includes(num) ? text.replace(num, () => link) : `${text} (${link})`;
      }
      return `
        <div style="padding:7px 0; border-bottom:1px solid var(--border-subtle); font-size:12.5px;">
          <div style="color:var(--text-primary); overflow-wrap:anywhere;">${text}</div>
          <div class="tabular" style="font-size:11px; color:var(--text-muted); margin-top:2px;">${h.actor_name ? `${escapeHtml(h.actor_name)} &middot; ` : ''}${escapeHtml(window.LiscoTime.dateTime(h.created_at))}</div>
        </div>`;
    }).join('');
  }

  function enquiryProductsHtml(e) {
    const products = e.products || [];
    const prodHtml = products
      .map((p) => `<div style="padding:8px 10px; border:1px solid var(--border-subtle); border-radius:var(--radius-sm); margin-bottom:6px; background:var(--bg-canvas);">
        <div style="display:flex; justify-content:space-between; gap:8px;">
          <strong style="color:var(--text-primary);">${escapeHtml(p.product_name)}</strong>
          <span class="badge badge-gray tabular">Qty: ${Number(p.quantity)}</span>
        </div>
        <div style="font-size:11.5px; color:var(--text-muted);">SKU: ${escapeHtml(p.sku)} &bull; Price when captured: ₹${Number(p.unit_price || 0).toLocaleString()} / ${escapeHtml(p.unit_label || 'Unit')}</div>
        ${p.requirement_notes ? `<div style="font-size:12px; color:var(--text-secondary); margin-top:4px;">Requirement: ${escapeHtml(p.requirement_notes)}</div>` : ''}
      </div>`)
      .join('');
    return `
      <div class="section-head">
        <span>Selected Products (${products.length})</span>
        <div style="display:flex; gap:6px;">
          ${products.length > 6 ? `<button type="button" class="btn btn-outline btn-sm" id="toggleProductsBtn" aria-expanded="false" aria-controls="drawerProducts">Show all ${products.length}</button>` : ''}
          <button type="button" class="btn btn-secondary btn-sm" id="editProductsBtn">Edit products</button>
        </div>
      </div>
      <div id="drawerProducts" class="product-list${products.length > 6 ? ' is-collapsed' : ''}">${prodHtml || '<div class="cell-empty">No products recorded.</div>'}</div>
      <div class="prod-total" id="drawerProductsTotal">${Number(e.products_total_quantity || 0)} units &middot; &#8377;${Number(e.products_total_value || 0).toLocaleString()} catalog value</div>`;
  }

  async function openEnquiryDrawer(id) {
    id = Number(id);
    const seq = ++enqDrawerSeq;
    window.LiscoPanels.opening('enquiry', id);
    const data = await api(`/api/enquiries/${id}`);
    // Opened again, or another enquiry opened, while this one loaded: the later one wins. (Back or
    // another page while it loaded: LiscoPanels.opened() closes it again.)
    if (seq !== enqDrawerSeq) return;
    const cur = { e: data.enquiry }; // what the drawer shows, as of the last save
    const e = cur.e;

    const dupBanner = (e.duplicates && e.duplicates.length)
      ? `<div class="badge badge-amber" style="display:block; padding:8px 12px; margin-bottom:12px; text-transform:none;">
          Possible duplicate visitor at this exhibition: ${e.duplicates.map((d) => escapeHtml(d.enquiry_code)).join(', ')}
        </div>`
      : '';
    const pendingCount = (list) => list.filter((f) => f.status === 'pending').length;
    let fuPending = pendingCount(e.followups || []);
    const crmTabHtml = () => `Follow-ups (${fuPending}) &amp; Notes (${(cur.e.notes_list || []).length})`;
    const field = (fid, label, type = 'text', extra = '') => {
      const [, key, max] = ENQ_EDIT_FIELDS.find(([f]) => f === fid);
      return `
            <div class="form-group">
              <label class="form-label" for="${fid}">${label}</label>
              <input type="${type}" id="${fid}" class="form-control" value="${escapeHtml(e[key] || '')}" maxlength="${max}" ${extra} />
            </div>`;
    };

    openDrawer(`Enquiry ${e.enquiry_code}`, `${e.company_name} • Captured by ${e.salesperson_name}`, `
      ${dupBanner}
      <div class="drawer-tabs">
        <button type="button" class="drawer-tab active" data-dtab="overview">Overview &amp; Edit</button>
        <button type="button" class="drawer-tab" data-dtab="crm" id="drawerCrmTab">${crmTabHtml()}</button>
        <button type="button" class="drawer-tab" data-dtab="docs">Quotes &amp; invoices</button>
        <button type="button" class="drawer-tab" data-dtab="history">History</button>
      </div>

      <div id="dtab-overview">
        <div class="drawer-fu" id="drawerNextFu" data-no-guard></div>
        <div id="drawerConvPanel">${conversationsPanelHtml(e)}</div>
        <div class="grid-2" style="margin-bottom:14px;">
          <div>
            <label class="form-label" for="detailStatusSelect">Lead status</label>
            <div style="display:flex; gap:8px;" data-save-root>
              <select id="detailStatusSelect" class="form-control">
                ${LEAD_STATUSES.map(([s, label]) => `<option value="${s}" ${e.status === s ? 'selected' : ''}>${label}</option>`).join('')}
              </select>
              <button type="button" class="btn btn-primary btn-sm" id="saveEnqStatusBtn" data-save-btn>Save</button>
            </div>
          </div>
          <div style="font-size:12.5px; color:var(--text-secondary);">
            <div><strong>Exhibition:</strong> ${escapeHtml(e.exhibition_name)}</div>
            <div><strong>Source:</strong> ${escapeHtml(CAPTURE_LABELS[e.scan_method] || CAPTURE_LABELS.manual)}</div>
            <div><strong>Submitted:</strong> <span class="tabular">${escapeHtml(window.LiscoTime.dateTime(e.created_at))}</span></div>
          </div>
        </div>

        ${e.notes ? `<div id="drawerStallNote" style="margin-bottom:14px; padding:10px 12px; border:1px solid var(--border-subtle); border-radius:var(--radius-md); background:var(--bg-canvas);">
          <div style="font-size:12px; font-weight:700; color:var(--text-muted); margin-bottom:4px;">Note from the stall${e.salesperson_name ? ` by ${escapeHtml(e.salesperson_name)}` : ''}</div>
          <div style="font-size:13px; color:var(--text-primary); white-space:pre-wrap; overflow-wrap:anywhere;">${escapeHtml(e.notes)}</div>
        </div>` : ''}

        <form id="editEnquiryForm" style="margin-bottom:16px; padding:12px; border:1px solid var(--border-subtle); border-radius:var(--radius-md);">
          <div style="font-size:12px; font-weight:700;  color:var(--text-muted); margin-bottom:10px;">Visitor and company details</div>
          <div class="grid-2">
            ${field('edCompany', 'Company name', 'text', 'required')}
            ${field('edContact', 'Contact person', 'text', 'required')}
            ${field('edMobile', 'Mobile', 'text', 'required inputmode="tel" autocomplete="off"')}
            ${field('edWhatsapp', 'WhatsApp number', 'text', 'inputmode="tel" autocomplete="off" placeholder="Same as mobile"')}
            ${field('edEmail', 'Email', 'email')}
            ${field('edDesig', 'Designation')}
            ${field('edWeb', 'Website')}
          </div>
          ${field('edAddr', 'Address')}
          <div class="grid-3">
            ${field('edCity', 'City')}
            ${field('edState', 'State')}
            ${field('edPincode', 'PIN code', 'text', 'inputmode="numeric"')}
          </div>
          <button type="submit" class="btn btn-secondary btn-sm" id="saveEnqDetailsBtn">Save visitor details</button>
        </form>

        <div style="margin-bottom:16px;" id="drawerProductsSection">${enquiryProductsHtml(e)}</div>

      </div>

      <div id="dtab-crm" class="hidden">
        <div id="drawerFollowups" class="drawer-fu-section"></div>

        <form id="addNoteForm" style="padding:12px; border:1px solid var(--border-subtle); border-radius:var(--radius-md); margin-bottom:12px;">
          <label for="noteText" style="display:block; font-size:12px; font-weight:700; color:var(--text-muted); margin-bottom:8px;">Add internal note</label>
          <textarea id="noteText" class="form-control" rows="3" maxlength="${NOTE_MAX}" placeholder="Internal team note..." required data-save-ignore aria-describedby="noteError noteCount"></textarea>
          <span id="noteTextValue" data-save-value="" hidden></span>
          <div id="noteError" class="field-error" role="alert" hidden></div>
          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; margin-top:8px;">
            <span id="noteCount" class="field-hint" style="margin:0;" aria-live="polite"></span>
            <button type="submit" class="btn btn-secondary btn-sm">Add</button>
          </div>
        </form>
        <div id="drawerNotesList">${enquiryNotesHtml(e)}</div>
      </div>

      <div id="dtab-docs" class="hidden"></div>

      <div id="dtab-history" class="hidden">${enquiryHistoryHtml(e)}</div>
    `, { key: 'enquiry', id });

    const body = $('drawerBody');
    body.dataset.enquiryView = String(seq);
    const stillHere = () => drawerShowsEnquiry(id) && body.dataset.enquiryView === String(seq);
    const listBehind = () => { if (state.currentView === 'enquiries') loadEnquiries(); };

    // Parts drawn again from the enquiry as the server has it now (after a save elsewhere in the
    // drawer). Nothing typed is in them.
    const redraw = async (parts) => {
      let fresh;
      try {
        fresh = (await api(`/api/enquiries/${id}`)).enquiry;
      } catch (_) {
        return; // what was saved is saved; these parts stay as they were
      }
      if (!stillHere()) return;
      cur.e = fresh;
      if (parts.includes('head')) $('drawerSubtitle').textContent = `${fresh.company_name} • Captured by ${fresh.salesperson_name}`;
      if (parts.includes('conv')) {
        $('drawerConvPanel').innerHTML = conversationsPanelHtml(fresh);
        wireConversationsPanel(fresh, id, $('drawerConvPanel'), redraw);
      }
      if (parts.includes('notes')) {
        $('drawerNotesList').innerHTML = enquiryNotesHtml(fresh);
        $('drawerCrmTab').innerHTML = crmTabHtml();
      }
      if (parts.includes('history')) $('dtab-history').innerHTML = enquiryHistoryHtml(fresh);
    };

    // Products: shown, or edited in place (Cancel and Save show them again).
    const showProducts = () => {
      const section = $('drawerProductsSection');
      if (!section || !stillHere()) return;
      section.innerHTML = enquiryProductsHtml(cur.e);
      $('editProductsBtn').addEventListener('click', () => openProductLineEditor(cur.e, {
        onCancel: showProducts,
        onSaved: (saved) => {
          if (saved) cur.e = { ...cur.e, ...saved };
          showProducts();
          redraw(['history']);
          listBehind();
        },
      }));
      const toggle = $('toggleProductsBtn');
      if (toggle) {
        toggle.addEventListener('click', () => {
          const collapsed = $('drawerProducts').classList.toggle('is-collapsed');
          toggle.setAttribute('aria-expanded', String(!collapsed));
          toggle.textContent = collapsed ? `Show all ${(cur.e.products || []).length}` : 'Show first 6';
        });
      }
    };
    showProducts();

    wireConversationsPanel(e, id, $('drawerConvPanel'), redraw);

    const tabs = Array.from(body.querySelectorAll('.drawer-tab'));
    tabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        tabs.forEach((t) => t.classList.toggle('active', t === tab));
        ['overview', 'crm', 'docs', 'history'].forEach((k) => {
          $(`dtab-${k}`).classList.toggle('hidden', tab.dataset.dtab !== k);
        });
        tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        if (tab.dataset.dtab === 'docs' && !$('dtab-docs').dataset.loaded) {
          $('dtab-docs').dataset.loaded = '1';
          window.LiscoDocs.renderEnquiryPanel($('dtab-docs'), id);
        }
      });
    });

    // A quotation or invoice named in the History opens over the drawer; Back or closing it returns here.
    $('dtab-history').addEventListener('click', (ev) => {
      const link = ev.target.closest('[data-open-doc]');
      if (!link) return;
      window.LiscoDocs.openDocument(Number(link.dataset.openDoc), {
        onChange: () => {
          redraw(['history']);
          if (stillHere() && $('dtab-docs').dataset.loaded) window.LiscoDocs.renderEnquiryPanel($('dtab-docs'), id);
        },
      });
    });

    // Saving the status keeps the drawer open; the list behind shows the new status.
    $('saveEnqStatusBtn').addEventListener('click', async () => {
      const btn = $('saveEnqStatusBtn');
      const select = $('detailStatusSelect');
      const status = select.value;
      btn.disabled = true;
      try {
        await api(`/api/enquiries/${id}/status`, {
          method: 'PATCH',
          body: JSON.stringify({ status }),
        });
        cur.e = { ...cur.e, status };
        if (select.value === status) window.LiscoSaveState?.reset(select);
        else btn.disabled = false;
        showToast('Enquiry status updated');
        refocusAfterSave(btn, select);
        redraw(['history']);
        listBehind();
      } catch (err) {
        showToast(err.message, true);
        btn.disabled = false;
        refocusAfterSave(btn, btn);
      }
    });

    // Visitor details. A WhatsApp number that is a copy of the mobile follows it as the mobile is
    // typed, and the server moves it too; so it is sent only when the person typed in it.
    const form = $('editEnquiryForm');
    const mobileBox = $('edMobile');
    const waBox = $('edWhatsapp');
    let waTyped = false;
    // The field last used, where the keyboard goes back to after a save.
    let lastDetailsField = null;
    form.addEventListener('focusin', (ev) => { if (ev.target.matches('input')) lastDetailsField = ev.target; });
    waBox.addEventListener('input', () => { waTyped = true; });
    mobileBox.addEventListener('input', () => {
      if (waTyped || !samePhoneNumber(cur.e.whatsapp_number, cur.e.mobile)) return;
      waBox.value = mobileBox.value;
      window.LiscoSaveState?.refresh(form);
    });
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = form.querySelector('#saveEnqDetailsBtn');
      const values = {};
      ENQ_EDIT_FIELDS.forEach(([fid, key]) => { values[key] = form.querySelector(`#${fid}`).value.trim(); });
      const { whatsapp_number: wa, ...changes } = values;
      const mobileChanged = values.mobile !== String(cur.e.mobile || '').trim();
      if (waTyped && (wa !== String(cur.e.whatsapp_number || '').trim() || mobileChanged)) changes.whatsapp_number = wa || values.mobile;
      btn.disabled = true;
      try {
        const res = await api(`/api/enquiries/${id}`, { method: 'PUT', body: JSON.stringify(changes) });
        const saved = (res && res.enquiry) || {};
        cur.e = { ...cur.e, ...saved };
        // The form shows what was stored (trimmed; a WhatsApp number moved with the mobile).
        ENQ_EDIT_FIELDS.forEach(([fid, key]) => {
          if (key in saved) form.querySelector(`#${fid}`).value = saved[key] == null ? '' : String(saved[key]);
        });
        waTyped = false;
        window.LiscoSaveState?.reset(form);
        showToast('Visitor details saved');
        refocusAfterSave(btn, lastDetailsField || $('edCompany'));
        redraw(['head', 'conv', 'history']);
        listBehind();
      } catch (err) {
        showToast(err.message, true);
        btn.disabled = false;
        refocusAfterSave(btn, btn);
      }
    });

    // Follow-ups: the list on the Follow-ups tab, and the next one on Overview.
    const fuEnquiry = { id: Number(e.id), code: e.enquiry_code, name: e.contact_name || '', company: e.company_name || '', salesperson_id: Number(e.salesperson_id) || null };
    const drawNextFollowup = (list) => {
      const box = $('drawerNextFu');
      if (!box) return;
      const F = window.LiscoFollowups;
      const next = list.filter((f) => f.status === 'pending' && f.date).sort((a, b) => `${a.date} ${a.time || '99'}`.localeCompare(`${b.date} ${b.time || '99'}`))[0];
      const late = next && F.isOverdue(next);
      box.innerHTML = `
        <span class="drawer-fu-icon${late ? ' is-late' : ''}">${window.LeadProIcon ? window.LeadProIcon('calendar') : ''}</span>
        <div class="drawer-fu-text">
          <div class="drawer-fu-label">${next ? (late ? 'Overdue follow-up' : 'Next follow-up') : 'Follow-up'}</div>
          <div class="drawer-fu-what">${next ? `${escapeHtml(next.title)} <span>${escapeHtml(F.relDay(next.date))}${next.time ? `, ${escapeHtml(F.fmtTime(next.time))}` : ''}${next.assignee_name ? `&nbsp;· ${escapeHtml(next.assignee_name)}` : ''}</span>` : '<span>Nothing planned</span>'}</div>
        </div>
        <div class="drawer-fu-actions">
          ${list.length ? '<button type="button" class="btn btn-ghost btn-sm" data-fu-all>See all</button>' : ''}
          <button type="button" class="btn btn-secondary btn-sm" data-fu-new>Add follow-up</button>
        </div>`;
      box.classList.toggle('is-late', Boolean(late));
    };
    let fuSeen = null;
    const fuSection = window.LiscoFollowups.renderSection($('drawerFollowups'), {
      enquiry: fuEnquiry,
      onChange: (list) => {
        if (!stillHere()) return;
        fuPending = pendingCount(list);
        const tab = $('drawerCrmTab');
        if (tab) tab.innerHTML = crmTabHtml();
        drawNextFollowup(list);
        // A follow-up added, changed or done shows in the History too.
        const seen = JSON.stringify(list.map((f) => [f.id, f.status, f.date, f.time, f.title, f.assigned_to]));
        if (fuSeen !== null && seen !== fuSeen) redraw(['history']);
        fuSeen = seen;
      },
    });
    drawNextFollowup(e.followups || []);
    $('drawerNextFu').addEventListener('click', (ev) => {
      if (ev.target.closest('[data-fu-new]')) window.LiscoFollowups.openEditor({ enquiry: fuEnquiry, onSaved: () => fuSection.reload() });
      if (ev.target.closest('[data-fu-all]')) body.querySelector('.drawer-tab[data-dtab="crm"]')?.click();
    });

    // Internal notes: Add stays off until there is text (spaces alone are not a note), at most
    // NOTE_MAX characters with a count near the limit, and a refusal shows under the box. The tab
    // stays open after adding.
    const noteForm = $('addNoteForm');
    const noteBox = $('noteText');
    const noteValue = $('noteTextValue');
    const noteCount = $('noteCount');
    const noteError = $('noteError');
    const showNoteError = (text) => {
      noteError.textContent = text;
      noteError.hidden = !text;
      noteBox.setAttribute('aria-invalid', text ? 'true' : 'false');
      noteBox.classList.toggle('is-invalid', Boolean(text));
    };
    const noteTyped = () => {
      noteValue.setAttribute('data-save-value', noteBox.value.trim());
      window.LiscoSaveState?.refresh(noteForm);
      const n = noteBox.value.length;
      noteCount.textContent = n >= NOTE_MAX - 200 ? `${n.toLocaleString('en-IN')} of ${NOTE_MAX.toLocaleString('en-IN')} characters` : '';
    };
    noteBox.addEventListener('input', () => {
      showNoteError('');
      noteTyped();
    });
    noteBox.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
        ev.preventDefault();
        noteForm.requestSubmit();
      }
    });
    noteForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const note = noteBox.value.trim();
      if (!note) {
        showNoteError('Type the note first.');
        noteBox.focus();
        return;
      }
      const btn = noteForm.querySelector('button[type="submit"]');
      btn.disabled = true;
      try {
        await api(`/api/enquiries/${id}/notes`, {
          method: 'POST',
          body: JSON.stringify({ note }),
        });
        noteBox.value = '';
        noteTyped();
        window.LiscoSaveState?.reset(noteForm);
        showToast('Internal note added');
        refocusAfterSave(btn, noteBox); // ready for the next note
        await redraw(['notes', 'history']);
      } catch (err) {
        showNoteError(err.message);
        btn.disabled = false;
        refocusAfterSave(btn, noteBox);
      }
    });
  }

  // 3. SALESPEOPLE
  $('spSearchInput').addEventListener('input', renderSalespeopleTable);
  $('spStatusFilter').addEventListener('change', renderSalespeopleTable);

  async function loadSalespeople() {
    await preloadLookups();
    renderSalespeopleTable();
  }

  // Compact row buttons: an icon with its name for screen readers and on hover.
  const iconBtn = (cls, id, icon, label) => `<button type="button" class="btn btn-secondary btn-sm btn-icon ${cls}" data-id="${id}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">${window.LeadProIcon ? window.LeadProIcon(icon, 'icon') : ''}<span class="sr-only">${escapeHtml(label)}</span></button>`;
  // An email that can wrap after the @ instead of anywhere.
  const wrapEmail = (email) => escapeHtml(email).replace('@', '@<wbr>');

  function renderSalespeopleTable() {
    const q = $('spSearchInput').value.trim().toLowerCase();
    const status = $('spStatusFilter').value;
    const filtered = state.salespeople.filter((sp) => (!q ||
      sp.name.toLowerCase().includes(q) ||
      sp.username.toLowerCase().includes(q) ||
      sp.email.toLowerCase().includes(q))
      && (!status || (status === 'active') === Boolean(sp.is_active))
    );

    const tbody = $('salespeopleTableBody');
    tbody.innerHTML = filtered
      .map((sp) => {
        const mainId = Number(sp.assigned_exhibition_id) || 0;
        const exs = [...(sp.exhibitions || [])].sort((a, b) => (b.id === mainId) - (a.id === mainId));
        const exNames = cellListHtml(exs, (ex) => `<span class="cell-chip" title="${escapeHtml(ex.name)}${ex.id === mainId && exs.length > 1 ? ' (main exhibition)' : ''}">${escapeHtml(ex.name)}</span>`, 2) || '<span class="cell-empty">None</span>';
        const total = Number(sp.total_enquiries || 0);
        return `
          <tr class="row-open" data-row-id="${sp.id}" tabindex="0" aria-label="Open salesperson ${escapeHtml(sp.name)}">
            <td class="sp-name-cell"><strong style="color:var(--text-primary);">${escapeHtml(sp.name)}</strong><div style="font-size:12px; color:var(--text-muted);">${escapeHtml(sp.phone || '')}</div></td>
            <td><code>${escapeHtml(sp.username)}</code><div class="sp-email">${wrapEmail(sp.email)}</div></td>
            <td>${exNames}</td>
            <td class="tabular" data-sort-value="${total}"><strong>${total}</strong> <span class="sp-today">(${Number(sp.today_enquiries || 0)} today)</span></td>
            <td class="tabular sp-login" data-sort-value="${escapeHtml(sp.last_login_at || '')}">${sp.last_login_at ? escapeHtml(window.LiscoTime.dateTime(sp.last_login_at)) : 'Never'}</td>
            <td><span class="badge ${sp.is_active ? 'badge-green' : 'badge-gray'}">${sp.is_active ? 'Active' : 'Inactive'}</span></td>
            <td>
              <div class="row-actions">
                ${iconBtn('perf-sp-btn', sp.id, 'clock', `Activity of ${sp.name}`)}
                ${iconBtn('edit-sp-btn', sp.id, 'edit', `Edit ${sp.name}`)}
                <button type="button" class="btn btn-outline btn-sm toggle-sp-btn" data-id="${sp.id}">${sp.is_active ? 'Deactivate' : 'Activate'}</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join('') || `<tr><td colspan="7" class="empty-state">${q || status ? 'No matching salespeople found.' : 'No salespeople yet. Use <b>+ Add salesperson</b>.'}</td></tr>`;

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
          `${actionLabel} salesperson`,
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

  // The Activity panel in words. Each log code has a plain sentence; a few say which record.
  const ACTIVITY_WORDS = {
    'auth.login': 'Signed in', 'auth.logout': 'Signed out', 'auth.password_change': 'Changed their password',
    'profile.update': 'Changed their profile', 'consent.recorded': "Recorded a visitor's answer about messages",
    'enquiry.create': 'Captured an enquiry', 'enquiry.update': 'Edited an enquiry', 'enquiry.status_change': "Changed an enquiry's status",
    'enquiry.note_added': 'Added a note to an enquiry', 'enquiry.products.update': 'Changed the products of an enquiry',
    'enquiry.followup_added': 'Added a follow-up', 'followup.added': 'Added a follow-up', 'followup.updated': 'Changed a follow-up',
    'followup.completed': 'Marked a follow-up done', 'followup.cancelled': 'Cancelled a follow-up', 'followup.pending': 'Reopened a follow-up',
    'followup.deleted': 'Deleted a follow-up', 'welcome.send': 'Sent a welcome message again',
    'conversation.start': 'Started a conversation', 'conversation.assign': 'Assigned a conversation',
    document_created: 'Made a quotation or invoice', document_revised: 'Revised a quotation or invoice', document_sent: 'Sent a quotation or invoice',
    document_accepted: 'Marked a quotation accepted', document_rejected: 'Marked a quotation rejected',
    document_invoiced: 'Invoiced a sales order', document_reopened: 'Reopened a quotation or invoice', document_cancelled: 'Cancelled a quotation or invoice',
    payment_recorded: 'Recorded a payment', payment_deleted: 'Removed a payment',
    customer_created: 'Added a customer', customer_updated: 'Edited a customer', customer_deleted: 'Deleted a customer',
  };
  const DOC_ACTIVITY = {
    document_created: (n) => `Made ${n}`, document_revised: (n) => `Revised ${n}`, document_sent: (n) => `Sent ${n}`,
    document_accepted: (n) => `Marked ${n} accepted`, document_rejected: (n) => `Marked ${n} rejected`,
    document_invoiced: (n) => `Invoiced ${n}`, document_reopened: (n) => `Reopened ${n}`, document_cancelled: (n) => `Cancelled ${n}`,
  };
  const ENQUIRY_STATUS_WORDS = { new: 'New', contacted: 'Contacted', qualified: 'Qualified', closed: 'Closed' };
  function activityText(a) {
    if (a.text) return a.text;
    let d = {};
    try { d = JSON.parse(a.details_json || '{}') || {}; } catch { d = {}; }
    const code = String(a.action || '');
    if (code === 'enquiry.create' && d.enquiry_code) return `Captured enquiry ${d.enquiry_code}`;
    if (code === 'enquiry.status_change' && ENQUIRY_STATUS_WORDS[d.status]) return `Changed an enquiry's status to ${ENQUIRY_STATUS_WORDS[d.status]}`;
    if (code === 'auth.password_change' && Number(d.other_sessions_ended) > 0) {
      const n = Number(d.other_sessions_ended);
      return `Changed their password (signed out on ${n} other device${n === 1 ? '' : 's'})`;
    }
    if (d.number && DOC_ACTIVITY[code]) return DOC_ACTIVITY[code](d.number);
    if (ACTIVITY_WORDS[code]) return ACTIVITY_WORDS[code];
    const words = code.replace(/[._]+/g, ' ').trim();
    return words ? words.charAt(0).toUpperCase() + words.slice(1) : 'Did something';
  }

  async function openSalespersonDrawer(id) {
    window.LiscoPanels.opening('salesperson', id);
    const data = await api(`/api/salespeople/${id}`);
    const sp = data.salesperson;
    const p = sp.performance || {};
    const mainId = Number(sp.assigned_exhibition_id) || 0;
    openDrawer(sp.name, `${sp.username} • ${sp.email}`, `
      <div style="display:grid; grid-template-columns:repeat(3,1fr); gap:10px; margin-bottom:16px;">
        <div class="card"><div class="card-body" style="padding:12px;"><div class="kpi-label">Total</div><div class="kpi-value">${p.total_enquiries}</div></div></div>
        <div class="card"><div class="card-body" style="padding:12px;"><div class="kpi-label">Today</div><div class="kpi-value">${p.today_enquiries}</div></div></div>
        <div class="card"><div class="card-body" style="padding:12px;"><div class="kpi-label">Qualified</div><div class="kpi-value">${p.qualified_count}</div></div></div>
      </div>
      <div style="margin-bottom:16px; font-size:12.5px;">
        <strong>How enquiries were captured:</strong> QR ${p.qr_count} &bull; Card photo ${p.ocr_count} &bull; Typed ${p.manual_count}<br>
        <strong>Last sign-in:</strong> <span class="tabular">${sp.last_login_at ? escapeHtml(window.LiscoTime.dateTime(sp.last_login_at)) : 'Never'}</span>
      </div>
      <div style="margin-bottom:16px;">
        <div class="form-label">Assigned exhibitions</div>
        <div style="display:flex; flex-wrap:wrap; gap:6px;">
          ${(sp.exhibitions || []).map((ex) => `<span class="cell-chip" title="${escapeHtml(ex.name)}">${escapeHtml(ex.name)}${ex.id === mainId && sp.exhibitions.length > 1 ? ' <b>Main</b>' : ''}</span>`).join('') || '<span class="cell-empty">None assigned</span>'}
        </div>
      </div>
      <div style="margin-bottom:16px;">
        <div class="form-label">Recent enquiries</div>
        ${(sp.recentEnquiries || []).map((e) => `<div style="padding:6px 0; border-bottom:1px solid var(--border-subtle); font-size:12.5px;"><strong>${escapeHtml(e.enquiry_code)}</strong> — ${escapeHtml(e.company_name)} (${escapeHtml(e.exhibition_name)})</div>`).join('') || '<div style="color:var(--text-muted); font-size:12.5px;">No enquiries yet.</div>'}
      </div>
      <div>
        <div class="form-label">Activity</div>
        ${(sp.activity || []).map((a) => `<div class="sp-activity-row"><span>${escapeHtml(activityText(a))}</span> <span class="tabular sp-activity-when">${escapeHtml(window.LiscoTime.dateTime(a.created_at) || '')}</span></div>`).join('') || '<div style="color:var(--text-muted); font-size:12.5px;">No activity yet.</div>'}
      </div>
    `, { key: 'salesperson', id: Number(id) });
  }
  $('openNewSalespersonBtn').addEventListener('click', () => openSalespersonModal(null));

  // Errors by the field: the message under the field, the field marked, and read out with it.
  function setFieldError(input, message) {
    if (!input) return;
    const boxId = `${input.id}Error`;
    let box = document.getElementById(boxId);
    const described = (input.getAttribute('aria-describedby') || '').split(/\s+/).filter((x) => x && x !== boxId);
    if (!message) {
      if (box) box.remove();
      input.removeAttribute('aria-invalid');
      if (described.length) input.setAttribute('aria-describedby', described.join(' '));
      else input.removeAttribute('aria-describedby');
      return;
    }
    if (!box) {
      box = document.createElement('div');
      box.id = boxId;
      box.className = 'field-error';
      box.setAttribute('role', 'alert');
      (input.closest('.form-group') || input.parentElement).appendChild(box);
    }
    box.textContent = message;
    input.setAttribute('aria-invalid', 'true');
    input.setAttribute('aria-describedby', [...described, boxId].join(' '));
  }
  // A message from the server goes by the field it is about: rules are [pattern, field id] pairs, the
  // first match wins. Returns whether a field took it.
  function fieldErrorFrom(form, message, rules) {
    const hit = rules.find(([re]) => re.test(String(message || '')));
    const input = hit ? form.querySelector(`#${hit[1]}`) : null;
    if (!input) return false;
    setFieldError(input, message);
    input.focus();
    return true;
  }
  // Changing a marked field takes its message away.
  function watchFieldErrors(form) {
    const clear = (e) => { if (e.target.id && e.target.getAttribute('aria-invalid') === 'true') setFieldError(e.target, ''); };
    form.addEventListener('input', clear);
    form.addEventListener('change', clear);
  }

  // Puts a {{field}} where the cursor is, with a space before it (and after it) when it would
  // otherwise stick to a word. Right after '=', '/' or ':' it goes in without a space, so a link
  // stays whole ('https://wa.me/{{phone}}', '?ref={{enquiry_code}}').
  function insertField(input, token) {
    if (!input) return;
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    const before = input.value.slice(0, start);
    const after = input.value.slice(end);
    const text = `${before && !/[\s(\[=/:]$/.test(before) ? ' ' : ''}${token}${/^[\p{L}\p{N}]/u.test(after) ? ' ' : ''}`;
    input.value = before + text + after;
    input.focus();
    input.selectionStart = input.selectionEnd = start + text.length;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  const EX_STATUS_WORDS = { active: 'Active', upcoming: 'Upcoming', completed: 'Completed', cancelled: 'Cancelled' };
  function exStatusWord(status) {
    const s = String(status || '');
    return EX_STATUS_WORDS[s] || (s ? s.charAt(0).toUpperCase() + s.slice(1) : '');
  }

  const SP_FIELD_RULES = [[/username/i, 'spUsername'], [/email/i, 'spEmail'], [/password/i, 'spPassword'], [/phone|digits|number/i, 'spPhone'], [/^name\b/i, 'spName']];

  function openSalespersonModal(sp) {
    const isEdit = !!sp;
    const assignedIds = new Set((sp?.exhibitions || []).map((e) => e.id));
    const exCheckboxes = state.exhibitions
      .map((ex) => `
        <label class="sp-ex-option">
          <input type="checkbox" class="sp-ex-cb" value="${ex.id}" data-name="${escapeHtml(ex.name)}" ${assignedIds.has(ex.id) ? 'checked' : ''} />
          <span>${escapeHtml(ex.name)} <span class="sp-ex-status">(${escapeHtml(exStatusWord(ex.status))})</span></span>
        </label>
      `)
      .join('');

    openModal(isEdit ? `Edit salesperson: ${sp.name}` : 'Add salesperson', `
      <form id="spForm">
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label" for="spName">Full name <span class="req">*</span></label>
            <input type="text" id="spName" class="form-control" value="${escapeHtml(sp?.name || '')}" required autocomplete="off" />
          </div>
          <div class="form-group">
            <label class="form-label" for="spUsername">Username <span class="req">*</span></label>
            <input type="text" id="spUsername" class="form-control" value="${escapeHtml(sp?.username || '')}" required autocomplete="off" autocapitalize="none" spellcheck="false" />
          </div>
        </div>
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label" for="spEmail">Email <span class="req">*</span></label>
            <input type="email" id="spEmail" class="form-control" value="${escapeHtml(sp?.email || '')}" required autocomplete="off" />
          </div>
          <div class="form-group">
            <label class="form-label" for="spPhone">Phone</label>
            <input type="tel" id="spPhone" class="form-control" value="${escapeHtml(sp?.phone || '')}" autocomplete="off" />
          </div>
        </div>
        <div class="form-group">
          <label class="form-label" for="spPassword">${isEdit ? 'New password (leave blank to keep the current one)' : 'Password <span class="req">*</span>'}</label>
          <input type="password" id="spPassword" class="form-control" minlength="10" maxlength="200" autocomplete="new-password" aria-describedby="spPasswordHint" ${isEdit ? '' : 'required'} />
          <div class="field-hint" id="spPasswordHint">At least 10 characters, with a letter and a number.</div>
        </div>
        <fieldset class="form-group sp-ex-fieldset">
          <legend class="form-label">Exhibitions</legend>
          <div class="sp-ex-list">
            ${exCheckboxes || '<div class="cell-empty">No exhibitions yet.</div>'}
          </div>
        </fieldset>
        <div class="form-group" id="spMainGroup">
          <label class="form-label" for="spMain">Main exhibition</label>
          <select id="spMain" class="form-control" aria-describedby="spMainHint"></select>
          <div class="field-hint" id="spMainHint">The stall app opens on this exhibition.</div>
        </div>
        <div class="ex-form-foot">
          <button type="button" class="btn btn-secondary" data-modal-cancel>Cancel</button>
          <button type="submit" id="spSubmitBtn" class="btn btn-primary">${isEdit ? 'Save changes' : 'Create salesperson'}</button>
        </div>
      </form>
    `);

    // The main exhibition is one of the ticked ones: the salesperson's own while it stays ticked,
    // else the first ticked. With nothing ticked there is none.
    const mainSelect = $('spMain');
    const fillMain = (keep) => {
      const ticked = Array.from(document.querySelectorAll('.sp-ex-cb:checked'));
      const ids = ticked.map((c) => Number(c.value));
      const pick = ids.includes(Number(keep)) ? Number(keep) : (ids[0] || 0);
      mainSelect.innerHTML = ticked.map((c) => `<option value="${c.value}" ${Number(c.value) === pick ? 'selected' : ''}>${escapeHtml(c.dataset.name)}</option>`).join('');
      $('spMainGroup').classList.toggle('hidden', !ids.length);
    };
    let chosenMain = Number(sp?.assigned_exhibition_id) || 0;
    fillMain(chosenMain);
    mainSelect.addEventListener('change', () => { chosenMain = Number(mainSelect.value) || 0; });
    document.querySelectorAll('.sp-ex-cb').forEach((cb) => cb.addEventListener('change', () => fillMain(chosenMain)));

    const form = $('spForm');
    watchFieldErrors(form);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = $('spSubmitBtn');
      btn.disabled = true;
      const exIds = Array.from(document.querySelectorAll('.sp-ex-cb:checked')).map((c) => Number(c.value));
      const main = Number(mainSelect.value) || 0;
      const payload = {
        name: $('spName').value.trim(),
        username: $('spUsername').value.trim(),
        email: $('spEmail').value.trim(),
        phone: $('spPhone').value.trim(),
        password: $('spPassword').value,
        exhibition_ids: exIds,
        assigned_exhibition_id: exIds.includes(main) ? main : (exIds[0] || null),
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
        fieldErrorFrom(form, err.message, SP_FIELD_RULES);
        showToast(err.message, true);
        btn.disabled = false;
      }
    });
  }

  // 4. EXHIBITIONS
  // The list has a search, a status filter and "Show archived". Archived exhibitions come from
  // GET /api/exhibitions?archivedOnly=1: each keeps its own status, shows the day it was archived and
  // has a Restore button.
  const exView = { archived: false, archivedRows: [] };
  $('exSearchInput').addEventListener('input', renderExhibitionsTable);
  $('exStatusFilter').addEventListener('change', renderExhibitionsTable);
  $('exShowArchived').addEventListener('click', () => {
    const on = $('exShowArchived').getAttribute('aria-checked') !== 'true';
    $('exShowArchived').setAttribute('aria-checked', String(on));
    $('exShowArchived').classList.toggle('on', on);
    exView.archived = on;
    loadExhibitions();
  });

  async function loadArchivedExhibitions() {
    const res = await api('/api/exhibitions?archivedOnly=1');
    exView.archivedRows = res.exhibitions || [];
    return exView.archivedRows;
  }

  async function loadExhibitions() {
    await preloadLookups();
    if (exView.archived) {
      try {
        await loadArchivedExhibitions();
      } catch (err) {
        exView.archivedRows = [];
        showToast(err.message, true);
      }
    }
    renderExhibitionsTable();
  }

  // An exhibition by id, archived ones too (a link to one).
  async function findExhibition(id) {
    const n = Number(id);
    const known = (state.filterExhibitions || state.exhibitions).find((x) => x.id === n) || exView.archivedRows.find((x) => x.id === n);
    if (known) return known;
    return (await loadArchivedExhibitions()).find((x) => x.id === n) || null;
  }

  const exStatusBadge = (status) => `<span class="badge ${status === 'active' ? 'badge-green' : (status === 'cancelled' ? 'badge-soft-red' : 'badge-gray')}">${escapeHtml(exStatusWord(status))}</span>`;
  const repsText = (n) => `${n} rep${n === 1 ? '' : 's'}`;
  // An exhibition's days, e.g. "20 Dec – 24 Dec 2026" (calendar days: never moved by time zones).
  function exDatesText(ex) {
    const T = window.LiscoTime;
    const start = String(ex.start_date || '');
    const end = String(ex.end_date || '');
    if (!T.isDay(start)) return start;
    if (!T.isDay(end) || end === start) return T.day(start);
    return `${T.day(start, start.slice(0, 4) === end.slice(0, 4) ? { year: undefined } : undefined)} – ${T.day(end)}`;
  }

  function renderExhibitionsTable() {
    const q = $('exSearchInput').value.trim().toLowerCase();
    const status = $('exStatusFilter').value;
    const archived = exView.archived;
    const rows = (archived ? exView.archivedRows : state.exhibitions).filter((ex) => (!q ||
      [ex.name, ex.code, ex.venue, ex.city, ex.hall_stall].some((v) => String(v || '').toLowerCase().includes(q)))
      && (!status || ex.status === status));
    const tbody = $('exhibitionsTableBody');
    const emptyText = q || status ? 'No matching exhibitions.'
      : (archived ? 'No archived exhibitions.' : 'No exhibitions yet. Use <b>+ New exhibition</b>.');
    tbody.innerHTML = rows
      .map((ex) => {
        const reps = Number(ex.salesperson_count || 0);
        const actions = archived
          ? `<button type="button" class="btn btn-secondary btn-sm restore-ex-btn" data-id="${ex.id}">Restore</button>`
          : `${iconBtn('edit-ex-btn', ex.id, 'edit', `Edit ${ex.name}`)}
              <button type="button" class="btn btn-outline btn-sm arch-ex-btn" data-id="${ex.id}">Archive</button>`;
        return `
        <tr class="row-open" data-row-id="${ex.id}" tabindex="0" aria-label="Open exhibition ${escapeHtml(ex.name)}">
          <td class="ex-name-cell"><strong style="color:var(--text-primary);">${escapeHtml(ex.name)}</strong><div style="font-size:12px; color:var(--brand-600);">${escapeHtml(ex.code)}</div></td>
          <td>${escapeHtml(ex.venue)}<div style="font-size:12px; color:var(--text-muted);">${[ex.city, ex.country, ex.hall_stall].filter(Boolean).map(escapeHtml).join(' • ')}</div></td>
          <td class="tabular ex-dates" data-sort-value="${escapeHtml(ex.start_date || '')}">${escapeHtml(exDatesText(ex))}</td>
          <td class="tabular" data-sort-value="${reps}">${repsText(reps)}</td>
          <td class="tabular" data-sort-value="${Number(ex.enquiry_count || 0)}"><strong>${Number(ex.enquiry_count || 0)}</strong></td>
          <td class="ex-status-cell">${exStatusBadge(ex.status)}${archived && ex.archived_at ? `<div class="ex-archived-note">Archived ${escapeHtml(window.LiscoTime.date(ex.archived_at))}</div>` : ''}</td>
          <td><div class="row-actions">${actions}</div></td>
        </tr>
      `;
      })
      .join('') || `<tr><td colspan="7" class="empty-state">${emptyText}</td></tr>`;

    const rowEx = (id) => (archived ? exView.archivedRows : state.exhibitions).find((x) => x.id === Number(id));
    tbody.querySelectorAll('.edit-ex-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const ex = rowEx(b.dataset.id);
        if (ex) openExhibitionModal(ex);
      });
    });
    wireRowClicks(tbody, (id) => {
      const ex = rowEx(id);
      if (ex) openExhibitionDrawer(ex);
    });
    tbody.querySelectorAll('.arch-ex-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const ex = rowEx(b.dataset.id);
        if (ex) archiveExhibition(ex);
      });
    });
    tbody.querySelectorAll('.restore-ex-btn').forEach((b) => {
      b.addEventListener('click', async () => {
        const ex = rowEx(b.dataset.id);
        if (!ex) return;
        b.disabled = true;
        try {
          await restoreExhibition(ex);
        } catch (err) {
          showToast(err.message, true);
          b.disabled = false;
        }
      });
    });
  }

  function archiveExhibition(ex) {
    confirmAction(
      'Archive exhibition',
      `Archive "${ex.name}"? Its enquiries stay in the reports. You can bring it back with Show archived.`,
      'Archive',
      async () => {
        await api(`/api/exhibitions/${ex.id}/archive`, { method: 'PATCH' });
        showToast('Exhibition archived');
        loadExhibitions();
      }
    );
  }

  async function restoreExhibition(ex) {
    await api(`/api/exhibitions/${ex.id}/restore`, { method: 'POST' });
    showToast(`Exhibition restored: ${ex.name}`);
    await loadExhibitions();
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
    const archived = Boolean(ex.archived_at);
    openDrawer(ex.name, `${ex.code} \u2022 ${ex.venue || ''}`, `
      <div class="detail-rows">
        <div><span>Status</span><b>${exStatusBadge(ex.status)}${archived ? ` <span class="ex-archived-note">Archived ${escapeHtml(window.LiscoTime.date(ex.archived_at))}</span>` : ''}</b></div>
        <div><span>Dates</span><b class="tabular">${escapeHtml(exDatesText(ex))}</b></div>
        <div><span>Venue</span><b>${escapeHtml([ex.venue, ex.city, ex.country].filter(Boolean).join(', '))}</b></div>
        <div><span>Hall / stall</span><b>${escapeHtml(ex.hall_stall || 'Not set')}</b></div>
        <div><span>WhatsApp welcome</span><b>${Number(ex.wa_welcome_enabled ?? 1) ? escapeHtml(ex.welcome_template_label || 'Default') : '<span class="welcome-off">Off</span>'}</b></div>
        <div><span>Welcome email</span><b>${Number(ex.email_welcome_enabled ?? 1) ? escapeHtml(ex.email_template_label || 'Default') : '<span class="welcome-off">Off</span>'}</b></div>
        <div><span>Enquiries captured</span><b class="tabular">${Number(ex.enquiry_count || 0)}</b></div>
      </div>
      <div class="section-head"><span>Assigned team (${reps.length})</span></div>
      ${cellListHtml(reps, (r) => `<span class="cell-chip">${escapeHtml(r.name)}</span>`, 8) || '<div class="cell-empty">No salespeople assigned yet.</div>'}
      <div style="display:flex; gap:8px; margin-top:18px; flex-wrap:wrap;">
        ${archived
          ? '<button type="button" class="btn btn-primary btn-sm" id="exDrawerRestoreBtn">Restore</button>'
          : `<button type="button" class="btn btn-primary btn-sm" id="exDrawerEditBtn">Edit exhibition</button>
        <button type="button" class="btn btn-secondary btn-sm" id="exDrawerEnqBtn">View its enquiries</button>`}
      </div>
    `, { key: 'exhibition', id: Number(ex.id) });
    if (archived) {
      $('exDrawerRestoreBtn').addEventListener('click', async () => {
        $('exDrawerRestoreBtn').disabled = true;
        try {
          closeDrawer();
          await restoreExhibition(ex);
        } catch (err) {
          showToast(err.message, true);
        }
      });
      return;
    }
    $('exDrawerEditBtn').addEventListener('click', () => { closeDrawer(); openExhibitionModal(ex); });
    // This exhibition's enquiries, all of them: the other filters and the dates are cleared, and
    // the list loads once.
    $('exDrawerEnqBtn').addEventListener('click', () => {
      closeDrawer();
      drillToEnquiries({ exhibitionId: String(ex.id), dateFrom: '', dateTo: '' });
    });
  }

  const EX_FIELD_RULES = [[/code/i, 'exCode'], [/date range/i, 'exEnd'], [/^name\b/i, 'exName'], [/^venue\b/i, 'exVenue'],
    [/^city\b/i, 'exCity'], [/^country\b/i, 'exCountry'], [/^hall/i, 'exHall'], [/welcome message/i, 'exWelcome'], [/welcome email/i, 'exEmailWelcome']];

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
    const today = window.LiscoTime.today();
    const waOn = !ex || Number(ex.wa_welcome_enabled ?? 1) === 1;
    const emailOn = !ex || Number(ex.email_welcome_enabled ?? 1) === 1;
    const assignedIds = new Set((ex?.salespeople || []).map((s) => s.id));
    const spChecks = state.salespeople
      .map((sp) => `
        <label class="sp-ex-option">
          <input type="checkbox" class="ex-sp-cb" value="${sp.id}" ${assignedIds.has(sp.id) ? 'checked' : ''} />
          <span>${escapeHtml(sp.name)} (${escapeHtml(sp.username)})</span>
        </label>
      `)
      .join('');

    openModal(isEdit ? `Edit exhibition: ${ex.name}` : 'New exhibition', `
      <form id="exForm">
        <div class="ex-form-cols">
          <div class="ex-form-col">
            <h4 class="ex-form-heading">Exhibition details</h4>
            <div class="grid-2">
              <div class="form-group">
                <label class="form-label" for="exName">Exhibition name <span class="req">*</span></label>
                <input type="text" id="exName" class="form-control" value="${escapeHtml(ex?.name || '')}" required />
              </div>
              <div class="form-group">
                <label class="form-label" for="exCode">Code</label>
                <input type="text" id="exCode" class="form-control" value="${escapeHtml(ex?.code || '')}" placeholder="Made for you if left empty" />
              </div>
            </div>
            <div class="grid-2">
              <div class="form-group">
                <label class="form-label" for="exVenue">Venue <span class="req">*</span></label>
                <input type="text" id="exVenue" class="form-control" value="${escapeHtml(ex?.venue || '')}" required />
              </div>
              <div class="form-group">
                <label class="form-label" for="exHall">Hall / stall</label>
                <input type="text" id="exHall" class="form-control" value="${escapeHtml(ex?.hall_stall || '')}" placeholder="e.g. Hall 4, Booth B-12" />
              </div>
            </div>
            <div class="grid-2">
              <div class="form-group">
                <label class="form-label" for="exCity">City</label>
                <input type="text" id="exCity" class="form-control" value="${escapeHtml(ex?.city || '')}" />
              </div>
              <div class="form-group">
                <label class="form-label" for="exCountry">Country</label>
                <input type="text" id="exCountry" class="form-control" value="${escapeHtml(ex?.country || 'India')}" />
              </div>
            </div>
            <div class="grid-2">
              <div class="form-group">
                <label class="form-label" for="exStart">Start date <span class="req">*</span></label>
                <input type="date" id="exStart" class="form-control" value="${escapeHtml(ex?.start_date || today)}" required />
              </div>
              <div class="form-group">
                <label class="form-label" for="exEnd">End date <span class="req">*</span></label>
                <input type="date" id="exEnd" class="form-control" value="${escapeHtml(ex?.end_date || today)}" min="${escapeHtml(ex?.start_date || today)}" required />
              </div>
            </div>
            <div class="form-group">
              <label class="form-label" for="exStatus">Status</label>
              <select id="exStatus" class="form-control">
                ${['active', 'upcoming', 'completed', 'cancelled'].map((s) => `<option value="${s}" ${ex?.status === s ? 'selected' : ''}>${exStatusWord(s)}</option>`).join('')}
              </select>
            </div>
            <fieldset class="form-group sp-ex-fieldset">
              <legend class="form-label">Salespeople</legend>
              <div class="sp-ex-list">${spChecks || '<div class="cell-empty">No salespeople yet.</div>'}</div>
            </fieldset>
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
          <button type="submit" id="exSubmitBtn" class="btn btn-primary">${isEdit ? 'Save changes' : 'Create exhibition'}</button>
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

    // End date: never before the start. The field says so as soon as the dates cross, and Save
    // explains it rather than the browser's own bubble.
    const form = $('exForm');
    watchFieldErrors(form);
    const DATES_CROSSED = 'Start date must be on or before end date';
    const datesCrossed = () => Boolean($('exStart').value && $('exEnd').value && $('exStart').value > $('exEnd').value);
    const checkDates = () => {
      $('exEnd').min = $('exStart').value || '';
      setFieldError($('exEnd'), datesCrossed() ? `${DATES_CROSSED}.` : '');
    };
    // On the form and after watchFieldErrors(), which takes a changed field's message away: this
    // check of the two dates has the last word.
    ['input', 'change'].forEach((type) => form.addEventListener(type, (e) => {
      if (e.target.id === 'exStart' || e.target.id === 'exEnd') checkDates();
    }));
    $('exEnd').addEventListener('invalid', (e) => {
      if (!datesCrossed()) return;
      e.preventDefault();
      checkDates();
      $('exEnd').focus();
      showToast(DATES_CROSSED, true);
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (datesCrossed()) {
        checkDates();
        $('exEnd').focus();
        showToast(DATES_CROSSED, true);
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
        fieldErrorFrom(form, err.message, EX_FIELD_RULES);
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
        url: { path: '/admin/products', params: { category: 'category', status: 'status' } },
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
    prodLists.products.fromUrl();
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
            <div><span>Price</span><b class="tabular">\u20b9${Number(p.unit_price || 0).toLocaleString('en-IN')} / ${escapeHtml(p.unit_label || 'Unit')}</b></div>
            <div><span>Category</span><b>${escapeHtml(p.category_name || 'Uncategorized')}</b></div>
          </div>
        </div>
        ${p.description ? `<div class="section-head"><span>Description</span></div><p style="font-size:13px; color:var(--text-secondary); margin:0 0 14px;">${escapeHtml(p.description)}</p>` : ''}
        <div class="detail-rows">
          <div><span>SKU</span><b class="tabular">${escapeHtml(p.sku)}</b></div>
          <div><span>Added</span><b class="tabular">${escapeHtml(window.LiscoTime.dateTime(p.created_at) || 'Unknown')}</b></div>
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
          confirmAction('Remove product', `Remove "${p.name}" from the catalogue? Enquiries that already list it keep it.`, 'Remove', async () => {
            const res = await api(`/api/products/${p.id}`, { method: 'DELETE' });
            showToast(res.message || 'Product removed');
            closeDrawer();
            loadProductsAndCategories();
          });
        });
      }
    } catch (err) {
      // Its step leaves the address too, so Back and refresh don't bring the message back.
      window.LiscoPanels.closed('product');
      showToast(err.status === 404 ? goneText('product') : err.message, true);
    }
  }

  const PRODUCT_FIELD_RULES = [[/sku/i, 'pSku'], [/^product name/i, 'pName'], [/unit price/i, 'pPrice'], [/unit label/i, 'pUnit'],
    [/hsn/i, 'pHsn'], [/tax rate|gst/i, 'pGst'], [/category/i, 'pCat'], [/^description/i, 'pDesc'], [/image|photo|file/i, 'pImageFile']];

  async function openProductModal(prod) {
    const isEdit = !!prod;
    let taxes = [];
    try { taxes = (await api('/api/sales-setup/taxes')).taxes.filter((t) => t.isActive || (prod && t.id === prod.tax_template_id)); } catch { /* fall back to plain rates */ }
    const currentTax = prod ? (taxes.find((t) => t.id === prod.tax_template_id) || taxes.find((t) => t.rate === Number(prod.gst_rate))) : taxes.find((t) => t.isDefault);
    const catOpts = ['<option value="">-- Select Category --</option>']
      .concat(state.categories.map((c) => `<option value="${c.id}" ${prod?.category_id === c.id ? 'selected' : ''}>${escapeHtml(c.name)}</option>`))
      .join('');

    openModal(isEdit ? `Edit product: ${prod.name}` : 'Add product', `
      <form id="prodForm">
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label" for="pName">Product name <span class="req">*</span></label>
            <input type="text" id="pName" class="form-control" value="${escapeHtml(prod?.name || '')}" required />
          </div>
          <div class="form-group">
            <label class="form-label" for="pSku">SKU code</label>
            <input type="text" id="pSku" class="form-control" value="${escapeHtml(prod?.sku || '')}" placeholder="Made for you if left empty" />
          </div>
        </div>
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label" for="pCat">Category</label>
            <select id="pCat" class="form-control">${catOpts}</select>
          </div>
          <div class="form-group">
            <label class="form-label" for="pPrice">Price (₹) and unit</label>
            <div style="display:flex; gap:6px;">
              <input type="number" step="0.01" min="0" id="pPrice" class="form-control" value="${prod?.unit_price ?? 0}" />
              <input type="text" id="pUnit" class="form-control" value="${escapeHtml(prod?.unit_label || 'Unit')}" style="max-width:90px;" aria-label="Unit, e.g. Unit, Kg or Set" />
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
          <label class="form-label" for="pDesc">Description</label>
          <textarea id="pDesc" class="form-control" rows="2">${escapeHtml(prod?.description || '')}</textarea>
        </div>
        <div class="form-group">
          <label class="form-label" for="pImageFile">Product photo (JPG, PNG or WEBP)</label>
          <input type="file" id="pImageFile" accept="image/jpeg,image/png,image/webp,image/gif" class="form-control" />
          <img id="pImagePreview" src="${prod?.image_url ? safeImgUrl(prod.image_url) : ''}" class="${prod?.image_url ? '' : 'hidden'}" style="margin-top:8px; height:64px; border-radius:6px; border:1px solid var(--border-subtle);" alt="Preview" />
        </div>
        <div class="form-group">
          <label class="sp-ex-option" for="pActive">
            <input type="checkbox" id="pActive" ${prod ? (prod.is_active ? 'checked' : '') : 'checked'} />
            <span>Show in the salespeople's catalogue</span>
          </label>
        </div>
        <div class="ex-form-foot">
          <button type="button" class="btn btn-secondary" data-modal-cancel>Cancel</button>
          <button type="submit" id="prodSubmitBtn" class="btn btn-primary">${isEdit ? 'Save product' : 'Add product'}</button>
        </div>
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

    watchFieldErrors($('prodForm'));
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
        fieldErrorFrom($('prodForm'), err.message, PRODUCT_FIELD_RULES);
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
    openModal(isEdit ? 'Edit category' : 'Add category', `
      <form id="catForm">
        <div class="form-group">
          <label class="form-label" for="catName">Category name <span class="req">*</span></label>
          <input type="text" id="catName" class="form-control" value="${escapeHtml(cat?.name || '')}" required />
        </div>
        <div class="form-group">
          <label class="form-label" for="catDesc">Description</label>
          <textarea id="catDesc" class="form-control" rows="2">${escapeHtml(cat?.description || '')}</textarea>
        </div>
        <div class="ex-form-foot">
          <button type="button" class="btn btn-secondary" data-modal-cancel>Cancel</button>
          <button type="submit" id="catSubmitBtn" class="btn btn-primary">Save category</button>
        </div>
      </form>
    `);

    watchFieldErrors($('catForm'));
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
        fieldErrorFrom($('catForm'), err.message, [[/name/i, 'catName'], [/^description/i, 'catDesc']]);
        showToast(err.message, true);
        btn.disabled = false;
      }
    });
  }

  // 6. CONVERSATIONS: built-in WhatsApp + email inbox, templates, saved replies, channel settings
  // quiet: a chat being closed only to open another, so the address goes straight to the new one.
  const inboxUi = { mounted: false, channel: '', liveBound: false, quiet: false };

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
      // A 401 to a chat request signs out cleanly instead of leaving the page half-working.
      onSessionEnded,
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
        onCurrentChange: (id) => { if (state.currentView === 'inbox' && !inboxUi.quiet) setUrl(routePath('inbox', state.inboxChannel, id), id ? 'push' : 'replace'); },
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

  // Opens a chat: one step in the browser history (Back returns to what was on screen, e.g. the
  // enquiry), on the page of the chat's own channel when it is known.
  function openConversation(id, channel) {
    const convId = Number(id);
    const ch = channel === 'email' || channel === 'whatsapp' ? channel : (state.inboxChannel || 'whatsapp');
    closeDrawer();
    // A chat still open in the inbox would be closed by the switch with a step of its own: close it
    // first, quietly, so opening the new one is a single step and Back returns to what was on screen
    // (the other chat too, when the inbox itself was showing).
    if (window.LiscoInbox.current && Number(window.LiscoInbox.current) !== convId) {
      inboxUi.quiet = true;
      try { window.LiscoInbox.close(); } finally { inboxUi.quiet = false; }
    }
    switchView('inbox', ch, { conv: convId });
    window.LiscoInbox.open(convId);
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

  // `onChange(parts)` draws the drawer's parts again after a welcome is sent.
  function wireConversationsPanel(e, id, root = document, onChange = null) {
    root.querySelectorAll('.conv-open-btn').forEach((btn) => btn.addEventListener('click', async () => {
      // Going to the chat closes the drawer: ask before dropping what is typed in it.
      const U = window.LiscoUnsaved;
      if (U && U.isDirty() && !(await U.ask())) return;
      btn.disabled = true;
      try {
        const convId = await window.LiscoInbox.conversationForEnquiry(Number(id), btn.dataset.channel);
        if (U) U.clear();
        openConversation(convId, btn.dataset.channel);
      } catch (err) {
        showToast(err.message, true);
        btn.disabled = false;
      }
    }));
    root.querySelectorAll('.conv-welcome-btn').forEach((btn) => btn.addEventListener('click', () => {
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
          if (onChange) onChange(['conv', 'history']);
          else openEnquiryDrawer(Number(id));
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
    setWhy($('waSyncTemplatesBtn'), 'waSyncWhy', wa.templatesEnabled ? ''
      : (wa.configured ? 'Loading templates needs WHATSAPP_WABA_ID in .env (then restart LISCO).' : "WhatsApp isn't set up yet (see Status above), so there are no templates to load."));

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
      ['Last check', em.lastPollAt ? (window.LiscoTime.dateTime(em.lastPollAt) || 'Not yet') : 'Not yet'],
      ...(em.lastError ? [['Last error', em.lastError]] : []),
    ] : [
      ['Status', 'Add EMAIL_SMTP_HOST, EMAIL_USER and EMAIL_PASSWORD to .env and restart LISCO'],
    ]);
    const noEmail = "Email isn't set up yet (see Status above), so no test can be sent and no replies are read.";
    setWhy($('emailTestBtn'), 'emailWhy', em.canSend ? '' : noEmail);
    setWhy($('emailPollBtn'), 'emailWhy', em.canReceive ? '' : (em.canSend ? 'Replies are not read: add EMAIL_IMAP_HOST to .env and restart LISCO.' : noEmail));
    if (!$('emailTestTo').value && state.user) $('emailTestTo').value = state.user.email || '';

    $('navChannelDot').classList.toggle('hidden', Boolean(wa.configured && em.canSend));
  }

  // A button that can't be used says why: on hover, and in a line under the buttons (one line can
  // serve several buttons).
  function setWhy(btn, hintId, reason) {
    btn.disabled = Boolean(reason);
    btn.title = reason;
    if (reason) btn.setAttribute('aria-describedby', hintId);
    else btn.removeAttribute('aria-describedby');
    const hint = $(hintId);
    if (!hint) return;
    const reasons = [...new Set(Array.from(document.querySelectorAll(`[aria-describedby="${hintId}"]`)).map((b) => b.title).filter(Boolean))];
    hint.textContent = reasons.join(' ');
    hint.classList.toggle('hidden', !reasons.length);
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
        <td><div class="row-actions">
          ${iconBtn('canned-edit', r.id, 'edit', `Edit /${r.shortCode}`)}
          <button type="button" class="btn btn-outline btn-sm canned-del" data-id="${r.id}">Remove</button>
        </div></td>
      </tr>`).join('') || '<tr><td colspan="3" class="empty-state">No saved replies yet.</td></tr>';
    $('labelTableBody').innerHTML = (l.labels || []).map((r) => `
      <tr>
        <td><span class="label-pill" style="--label:${escapeHtml(r.color)}">${escapeHtml(r.name)}</span><div class="cell-sub label-used-sub">Used on ${r.used} conversation${r.used === 1 ? '' : 's'}</div></td>
        <td class="tabular label-used">${r.used} conversation${r.used === 1 ? '' : 's'}</td>
        <td><div class="row-actions">
          ${iconBtn('label-edit', r.id, 'edit', `Edit label ${r.name}`)}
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
          <input type="text" id="cannedCode" class="form-control" maxlength="40" required value="${escapeHtml(row?.shortCode || '')}" placeholder="e.g. address" aria-describedby="cannedCodeHint" autocapitalize="none" spellcheck="false" />
          <p class="field-hint" id="cannedCodeHint">Type /${escapeHtml(row?.shortCode || 'address')} in a reply to insert it. Letters, numbers, - and _.</p>
        </div>
        <div class="form-group">
          <label class="form-label" for="cannedText">Reply text <span class="req">*</span></label>
          <textarea id="cannedText" class="form-control" rows="6" maxlength="4000" required>${escapeHtml(row?.content || '')}</textarea>
        </div>
        <div class="ex-form-foot">
          <button type="button" class="btn btn-secondary" data-modal-cancel>Cancel</button>
          <button type="submit" class="btn btn-primary" id="cannedSaveBtn">Save</button>
        </div>
      </form>`);
    // The hint shows the short code the way it is saved: small letters, no slash.
    const codeHint = () => {
      const code = $('cannedCode').value.trim().toLowerCase().replace(/^\//, '');
      $('cannedCodeHint').textContent = `Type /${code || 'address'} in a reply to insert it. Letters, numbers, - and _.`;
    };
    $('cannedCode').addEventListener('input', codeHint);
    watchFieldErrors($('cannedForm'));
    $('cannedForm').addEventListener('submit', (ev) => {
      ev.preventDefault();
      withBusy($('cannedSaveBtn'), 'Saving…', async () => {
        const body = JSON.stringify({ shortCode: $('cannedCode').value.trim(), content: $('cannedText').value.trim() });
        try {
          if (row) await api(`/api/inbox/canned/${row.id}`, { method: 'PUT', body });
          else await api('/api/inbox/canned', { method: 'POST', body });
        } catch (err) {
          fieldErrorFrom($('cannedForm'), err.message, [[/short code/i, 'cannedCode'], [/reply text/i, 'cannedText']]);
          throw err;
        }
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
          <input type="text" id="labelName" class="form-control" maxlength="40" required value="${escapeHtml(row?.name || '')}" placeholder="e.g. Hot lead" aria-describedby="labelNameHint" />
          <p class="field-hint" id="labelNameHint">Letters, numbers, spaces, - and _.</p>
        </div>
        <div class="form-group">
          <label class="form-label" for="labelColor">Colour</label>
          <input type="color" id="labelColor" class="form-control" style="height:40px; padding:4px;" value="${escapeHtml(row?.color || '#B3261E')}" />
        </div>
        <div class="label-preview"><span class="form-label">Shows as</span> <span class="label-pill" id="labelPreview" aria-live="polite"></span></div>
        <div class="ex-form-foot">
          <button type="button" class="btn btn-secondary" data-modal-cancel>Cancel</button>
          <button type="submit" class="btn btn-primary" id="labelSaveBtn">Save</button>
        </div>
      </form>`);
    // The label as it will be saved: as typed, with extra spaces taken out.
    // The server's rule (routes/inbox.js readLabel): letters (with their marks) and numbers, spaces,
    // - and _; the joiners ZWJ / ZWNJ inside a word, as Malayalam and Hindi names have them.
    const LABEL_NAME = /^(?:[\p{L}\p{N}](?:[\p{Mn}\p{Mc}]|[\u200C\u200D](?=[\p{L}\p{Mn}\p{Mc}]))*|[ _-])+$/u;
    const labelNameOk = (name) => LABEL_NAME.test(name) && /[\p{L}\p{N}]/u.test(name)
      && !/\p{Default_Ignorable_Code_Point}/u.test(name.replace(/[\u200C\u200D]/g, ''));
    const tidyLabel = () => $('labelName').value.normalize('NFC').trim().replace(/\s+/g, ' ');
    const labelPreview = () => {
      const name = tidyLabel();
      $('labelPreview').textContent = name || 'Label name';
      $('labelPreview').style.setProperty('--label', $('labelColor').value);
      setFieldError($('labelName'), name && !labelNameOk(name) ? 'A label name can only have letters, numbers, spaces, - and _' : '');
    };
    $('labelName').addEventListener('input', labelPreview);
    $('labelColor').addEventListener('input', labelPreview);
    labelPreview();
    $('labelForm').addEventListener('submit', (ev) => {
      ev.preventDefault();
      withBusy($('labelSaveBtn'), 'Saving…', async () => {
        const body = JSON.stringify({ name: tidyLabel(), color: $('labelColor').value });
        try {
          if (row) await api(`/api/inbox/labels/${row.id}`, { method: 'PUT', body });
          else await api('/api/inbox/labels', { method: 'POST', body });
        } catch (err) {
          fieldErrorFrom($('labelForm'), err.message, [[/label/i, 'labelName'], [/colou?r/i, 'labelColor']]);
          throw err;
        }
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
      insertField(lastFocus, `{{${b.dataset.field}}}`);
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
    syncWtRefresh();
    renderWelcomeTemplates();
  }

  // "Refresh from Meta" only works once the WhatsApp Business account is set up.
  function syncWtRefresh() {
    const btn = $('wtRefreshBtn');
    if (!btn || btn.dataset.busy) return;
    btn.disabled = !state.wtMeta.metaEnabled;
    btn.title = state.wtMeta.metaEnabled ? '' : 'WhatsApp is not set up yet. See Settings › Channels.';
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
    // Only templates that can be a welcome are offered (the one already chosen stays, so it can be
    // seen and changed); the others are named with the reason, so nobody wonders where they went.
    const isCurrent = (t) => Boolean(entry && t.name === entry.templateName && t.language === entry.language);
    const unusable = state.waTemplates.filter((t) => t.welcomeProblem && !isCurrent(t));
    const templates = state.waTemplates.filter((t) => !t.welcomeProblem || isCurrent(t))
      .sort((a, b) => (order[String(a.status).toLowerCase()] ?? 2) - (order[String(b.status).toLowerCase()] ?? 2));
    const unusableNote = unusable.length ? `
                <div class="wt-unusable" id="wtUnusable">
                  <p class="field-hint"><b>${unusable.length} template${unusable.length === 1 ? '' : 's'} can't be used for a welcome:</b></p>
                  <ul>${unusable.map((t) => `<li>${escapeHtml(t.welcomeProblem)}.</li>`).join('')}</ul>
                </div>` : '';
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
                  }).join('') : `<option value="">${unusable.length ? 'None of your templates can be a welcome yet' : 'No templates yet: click "Refresh from Meta"'}</option>`}
                </select>
                ${state.wtMeta.metaEnabled ? '' : '<p class="field-hint">Templates are made at Meta (WhatsApp Manager → Message templates). After making one, click "Refresh from Meta" on this page.</p>'}
                ${unusableNote}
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
    watchFieldErrors($('wtForm'));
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
        insertField($('wtBody'), `{{${b.dataset.field}}}`);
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
        if (!v) {
          setFieldError($('wtTemplate'), 'Choose a Meta template.');
          showToast('Choose a Meta template', true);
          $('wtTemplate').focus();
          return;
        }
        const [name, language] = v.split('|');
        const fields = Array.from($('wtParamsList').querySelectorAll('select')).map((s) => s.value);
        // Each blank of the template needs one field, no more and no less.
        const blanks = t ? Number(t.variableCount || 0) : fields.length;
        if (fields.length !== blanks || fields.some((f) => !f)) {
          const msg = `This template has ${blanks} blank${blanks === 1 ? '' : 's'}: choose a field for each.`;
          setFieldError($('wtTemplate'), msg);
          showToast(msg, true);
          return;
        }
        payload = { label, templateName: name, language, params: fields, isDefault };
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
        } else if (res.warning) {
          // Saved, but the server could not check it (e.g. Meta could not be reached): say so.
          showToast(res.warning, true, 9000);
        } else {
          showToast(warn ? 'Saved. Meta has not approved this template yet, so visitors will not get it until it is.' : 'Saved', warn, warn ? 7000 : 3500);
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
    btn.dataset.busy = '1';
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
      delete btn.dataset.busy;
      btn.textContent = 'Refresh from Meta';
      syncWtRefresh();
    }
  });

  // 7. REPORTS & ANALYTICS
  // Five tabs, each with its own address. One filter bar for all of them, applied as soon as it
  // changes. The figures are fetched once per filter and reused while you switch tabs.
  const rupees = (n) => `\u20b9${Math.round(Number(n || 0)).toLocaleString('en-IN')}`;
  const plural = (n, one, many) => `${Number(n || 0).toLocaleString('en-IN')} ${Number(n) === 1 ? one : (many || `${one}s`)}`;
  // Days are India days, the same ones the server counts in.
  const dayAdd = (iso, n) => window.LiscoTime.addDays(iso, n);
  const fmtDay = (iso, year) => window.LiscoTime.day(iso, year ? {} : { year: undefined });
  const fmtMonth = (ym, long) => window.LiscoTime.day(`${ym}-01`, { day: undefined, month: long ? 'long' : 'short', year: long ? 'numeric' : '2-digit' });
  const monthEnd = (ym) => dayAdd(window.LiscoTime.monthStart(`${ym}-01`, 1), -1);

  const REP_PERIODS = ['all', 'today', '7d', '30d', 'month', 'lastmonth', 'fy'];
  function periodRange(period) {
    const T = window.LiscoTime;
    const today = T.today();
    const [y, m] = today.split('-').map(Number); // m: 1-12
    switch (period) {
      case 'all': return ['', ''];
      case 'today': return [today, today];
      case '7d': return [dayAdd(today, -6), today];
      case '30d': return [dayAdd(today, -29), today];
      case 'month': return [T.monthStart(today), today];
      case 'lastmonth': return [T.monthStart(today, -1), dayAdd(T.monthStart(today), -1)];
      case 'fy': return [`${m >= 4 ? y : y - 1}-04-01`, today]; // Indian financial year: 1 April to 31 March
      default: return null;
    }
  }
  function periodFor(from, to) {
    return REP_PERIODS.find((p) => {
      const r = periodRange(p);
      return r[0] === from && r[1] === to;
    }) || 'custom';
  }

  // The tab is in the path; the exhibition and period in the address
  // (/admin/reports/sales?exhibitionId=2&period=month, or from= and to= for custom dates), replaced
  // rather than added, so a refresh, Back or a shared link shows the same report. A plain address
  // (the menu, another tab) keeps the filters as they were.
  const REP_URL_KEYS = ['exhibitionId', 'period', 'from', 'to'];
  const onReportsPage = () => /^\/admin\/reports(\/|$)/.test(window.location.pathname);
  function repFromUrl() {
    if (!onReportsPage()) return;
    const p = new URLSearchParams(window.location.search);
    if (!REP_URL_KEYS.some((k) => p.has(k))) return;
    const ex = p.get('exhibitionId') || '';
    $('repExhibitionFilter').value = /^\d+$/.test(ex) ? ex : ''; // one the list does not have: all exhibitions
    const period = p.get('period') || '';
    if (REP_PERIODS.includes(period)) {
      // A period is worked out again from today, so "Last 7 days" stays the last 7 days.
      const [from, to] = periodRange(period);
      $('repDateFrom').value = from;
      $('repDateTo').value = to;
      $('repPeriod').value = period;
    } else {
      const day = (k) => { const v = p.get(k) || ''; return window.LiscoTime.isFullDay(v) ? v : ''; };
      $('repDateFrom').value = day('from');
      $('repDateTo').value = day('to');
      $('repPeriod').value = periodFor($('repDateFrom').value, $('repDateTo').value);
    }
  }
  function repToUrl() {
    if (!onReportsPage()) return;
    const period = $('repPeriod').value;
    const custom = period === 'custom';
    filtersToUrl([
      ['exhibitionId', $('repExhibitionFilter').value],
      ['period', custom || period === 'all' ? '' : period],
      ['from', custom ? $('repDateFrom').value : ''],
      ['to', custom ? $('repDateTo').value : ''],
    ]);
  }
  function repReversed() {
    return datesReversed('repDateFrom', 'repDateTo', 'repRangeError', document.querySelectorAll('#view-reports [data-rep-panel]'), Boolean(rep.analytics));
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

  // fromUrl: the page (or a tab) is being entered, so the address says which filters to show first.
  // A load started by a change of the filters never reads it: the fields are what is being typed.
  async function loadReports({ fromUrl = false } = {}) {
    if (fromUrl) repFromUrl();
    showReportTab(state.reportTab);
    if (rep.analytics && !trendFits()) renderTrend(); // drawn while its tab was hidden
    if (typingDate('repDateFrom', 'repDateTo')) return; // a year still being typed
    repToUrl();
    const f = repFilters();
    $('repResetBtn').classList.toggle('hidden', !(f.exhibitionId || f.dateFrom || f.dateTo));
    if (repReversed()) {
      rep.seq += 1; // figures still on their way were asked for with other dates
      $('view-reports').classList.remove('rep-loading');
      return;
    }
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

  // A sales tile opens its list with the report's exhibition and dates (India days) in the address
  // the list pages read: /admin/quotations?exhibition=2&from=2026-12-01&to=2026-12-25&stage=accepted,
  // /admin/payments?exhibition=2&from=… (Received) and /admin/payments?exhibition=2&tab=due (Due).
  function openSalesList(view, type, extra = {}, withDates = true) {
    const f = repFilters();
    const p = new URLSearchParams();
    if (f.exhibitionId) p.set('exhibition', f.exhibitionId);
    if (withDates && f.dateFrom) p.set('from', f.dateFrom);
    if (withDates && f.dateTo) p.set('to', f.dateTo);
    Object.entries(extra).forEach(([k, v]) => { if (v) p.set(k, v); });
    const q = p.toString();
    window.history.pushState(null, '', `${routePath(view, type)}${q ? `?${q}` : ''}`);
    switchView(view, type, { url: null });
  }

  function renderSalesReport() {
    const s = rep.sales;
    if (!s || s.error) {
      $('repSalesKpis').innerHTML = repEmpty((s && s.error) || 'Could not load the sales figures.');
      $('repQuoteOutcome').innerHTML = '';
      $('repRejectReasons').innerHTML = '';
      return;
    }
    const t = s.totals;
    // Sales orders are optional: the Ordered tile shows only when the period has some.
    const orderTile = t.orders > 0
      ? [{ icon: 'order', tone: 'blue', label: 'Ordered', value: rupees(t.ordered), hint: plural(t.orders, 'sales order'), title: 'Open and invoiced sales orders (latest version of each)', onClick: () => openSalesList('documents', 'sales_order') }]
      : [];
    $('repSalesKpis').classList.toggle('rep-kpis-6', orderTile.length > 0);
    $('repSalesKpis').classList.toggle('rep-kpis-5', !orderTile.length);
    renderKpis($('repSalesKpis'), [
      { icon: 'file', tone: 'blue', label: 'Quoted', value: rupees(t.quoted), hint: plural(t.quotations, 'quotation'), onClick: () => openSalesList('documents', 'quotation') },
      { icon: 'check', tone: 'green', label: 'Won', value: rupees(t.acceptedValue), hint: t.winRate === null ? plural(t.accepted, 'accepted', 'accepted') : `${t.accepted} accepted &middot; ${t.winRate}%`, title: t.winRate === null ? 'Show the accepted quotations' : `Win rate ${t.winRate}%. Show the accepted quotations`, onClick: () => openSalesList('documents', 'quotation', { stage: 'accepted' }) },
      ...orderTile,
      { icon: 'receipt', tone: 'violet', label: 'Invoiced', value: rupees(t.invoiced), hint: 'After credit notes', title: 'Tax invoices issued, less credit notes', onClick: () => openSalesList('documents', 'invoice', { stage: 'issued' }) },
      { icon: 'wallet', tone: 'teal', label: 'Received', value: rupees(t.received), hint: 'Payments recorded', onClick: () => openSalesList('payments', null) },
      { icon: 'clock', tone: 'amber', label: 'Due', value: rupees(t.outstanding), hint: 'Still to collect', title: 'Unpaid on open proforma and tax invoices, whenever they were made', alert: t.outstanding > 0, onClick: () => openSalesList('payments', null, { tab: 'due' }, false) },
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
      const avg = (n, unit) => `${n.toLocaleString('en-IN', { maximumFractionDigits: 1 })} a ${unit} on average`;
      // Fewer than one in 20 days would read "0 a day": then it is per month.
      perDay = total / days >= 0.05 ? avg(total / days, 'day') : avg((total / days) * 30, 'month');
    }
    renderKpis($('repEnqKpis'), [
      { icon: 'enquiries', tone: 'blue', label: 'Enquiries', value: total.toLocaleString('en-IN'), hint: perDay || 'Open the list', onClick: () => repDrill() },
      { icon: 'check', tone: 'green', label: 'Qualified leads', value: String(st.qualified || 0), hint: `${pct(st.qualified || 0)}% of enquiries`, onClick: () => repDrill({ status: 'qualified' }) },
      k.welcomeFailed > 0
        // The number on the tile is the number of enquiries it opens.
        ? { icon: 'send', tone: 'red', label: 'Welcome not delivered', value: String(k.welcomeFailed), hint: `${Number(k.welcomed).toLocaleString('en-IN')} sent on WhatsApp or email`, alert: true, title: 'Show the enquiries whose welcome message was not delivered', onClick: () => repDrill({ welcomeStatus: 'failed' }) }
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

  // Whether the trend chart on screen was drawn for the width it has now.
  function trendFits() {
    const box = $('repTrendChart');
    return !box.querySelector('.rep-cols') || !box.clientWidth || Math.abs(box.clientWidth - Number(box.dataset.width || 0)) < 8;
  }

  // Enquiries per day or per month. Long ranges start by month; up to 60 days are shown by day.
  function renderTrend() {
    const a = rep.analytics;
    const f = repFilters();
    const today = (a && a.today) || window.LiscoTime.today(); // an India day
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
        const last = monthEnd(ym);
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
    // As many labels as fit side by side (at most 12), so they never run into each other on a phone.
    box.dataset.width = String(box.clientWidth);
    const width = box.clientWidth ? box.clientWidth - 32 : ($('view-reports').clientWidth || window.innerWidth) - 34;
    const fit = Math.max(2, Math.min(12, Math.floor(width / (mode === 'day' ? 46 : 54))));
    const every = Math.ceil(points.length / fit);
    const unit = mode === 'day' ? 'day' : 'month';
    box.innerHTML = `
      <div class="cols-summary"><strong class="tabular">${sum.toLocaleString('en-IN')}</strong> ${sum === 1 ? 'enquiry' : 'enquiries'}
        &middot; busiest ${unit}: ${escapeHtml(best.long)} (${best.value})</div>
      <div class="cols rep-cols" style="grid-template-columns: repeat(${points.length}, minmax(0, 1fr))" role="img" aria-label="Enquiries per ${unit}">
        ${points.map((p, i) => `
          <button type="button" class="col" data-i="${i}" title="${escapeHtml(p.long)}: ${p.value} ${p.value === 1 ? 'enquiry' : 'enquiries'}">
            <span class="col-plot" style="min-width:0">
              ${points.length <= 31 ? `<span class="col-val tabular">${p.value || ''}</span>` : ''}
              <span class="col-bar" style="height:${p.value ? Math.max(3, (p.value / max) * 85) : 0}%"></span>
            </span>
            <span class="col-day" style="${COL_LABEL_STYLE}">${(points.length - 1 - i) % every === 0 ? escapeHtml(p.short) : '&nbsp;'}</span>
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
      id: Number(u.id), name: u.name, role: u.role, active: Number(u.is_active) === 1, enquiries: Number(u.enquiry_count || 0),
      qr: Number(u.qr_count || 0), ocr: Number(u.ocr_count || 0), manual: Number(u.manual_count || 0), m: money.get(Number(u.id)) || null,
    }));
    // Quotations for visitors an admin captured before this period: listed too, so the money adds up.
    money.forEach((x, id) => { if (!rows.some((r) => r.id === id)) rows.push({ id, name: x.name, role: x.role, active: true, enquiries: 0, qr: 0, ocr: 0, manual: 0, m: x }); });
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
        <td><strong>${escapeHtml(r.name)}</strong>${r.role === 'admin' ? ' <span class="badge badge-gray">Admin</span>' : ''}${r.active ? '' : ' <span class="badge badge-gray">Inactive</span>'}</td>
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

  const EX_STATUS = { active: ['Active', 'badge-green'], upcoming: ['Upcoming', 'badge-blue'], completed: ['Completed', 'badge-gray'], cancelled: ['Cancelled', 'badge-soft-red'] };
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
      const other = String(x.status || '');
      const [label, cls] = EX_STATUS[other] || [other.charAt(0).toUpperCase() + other.slice(1).toLowerCase(), 'badge-gray'];
      const sub = [x.city, exDates(x.start_date, x.end_date)].filter(Boolean).join(' \u00b7 ');
      const quiet = !Number(x.enquiry_count) && !m.quotations;
      return `<tr data-row-id="${Number(x.id)}" tabindex="0" class="${quiet ? 'rep-muted' : ''}" aria-label="Show the enquiries from ${escapeHtml(x.name)}">
        <td><strong>${escapeHtml(x.name)}</strong>${x.archived ? ' <span class="badge badge-gray" title="Hidden from the lists and the stall app; its enquiries still count here">Archived</span>' : ''}${sub ? `<div class="cell-sub">${escapeHtml(sub)}</div>` : ''}</td>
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
  // Each change goes into the address (loadReports writes it), then the figures load for it. A date
  // whose year is still being typed changes nothing yet.
  $('repPeriod').addEventListener('change', () => {
    const r = periodRange($('repPeriod').value);
    if (!r) { $('repDateFrom').focus(); return; }
    $('repDateFrom').value = r[0];
    $('repDateTo').value = r[1];
    loadReports();
  });
  ['repDateFrom', 'repDateTo'].forEach((id) => $(id).addEventListener('change', () => {
    if (typingDate('repDateFrom', 'repDateTo')) return;
    $('repPeriod').value = periodFor($('repDateFrom').value, $('repDateTo').value);
    loadReports();
  }));
  $('repExhibitionFilter').addEventListener('change', () => loadReports());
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
  // The trend's labels are spaced for the chart's width: draw it again when that changes (a phone
  // turned sideways, a window made narrower).
  let trendResize = null;
  window.addEventListener('resize', () => {
    clearTimeout(trendResize);
    trendResize = setTimeout(() => { if (rep.analytics && state.currentView === 'reports' && !trendFits()) renderTrend(); }, 150);
  });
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
    if (typingDate('repDateFrom', 'repDateTo') || repReversed()) { $('repDateFrom').focus(); return; } // the message by the dates says why
    const params = new URLSearchParams();
    if ($('repExhibitionFilter').value) params.set('exhibitionId', $('repExhibitionFilter').value);
    if ($('repDateFrom').value) params.set('dateFrom', $('repDateFrom').value);
    if ($('repDateTo').value) params.set('dateTo', $('repDateTo').value);
    const qs = params.toString();
    downloadFile(`/api/reports/export/excel${qs ? '?' + qs : ''}`, `exhibition-analytics-${window.LiscoTime.fileDay()}.xlsx`);
  });

  initSortableTables();
  bootstrap();
})();
