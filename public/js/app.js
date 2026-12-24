(() => {
  const TOKEN_KEY = 'leadpro_sales_token';
  const DRAFT_PREFIX = 'leadpro_sales_draft_v2_';

  const TRACKED_FIELDS = [
    { id: 'vContactName', key: 'contactName', label: 'Contact Name', required: true },
    { id: 'vCompanyName', key: 'companyName', label: 'Company Name', required: true },
    { id: 'vMobile', key: 'mobile', label: 'Mobile Number', required: true },
    { id: 'vWhatsappNumber', key: 'whatsappNumber', label: 'WhatsApp Number' },
    { id: 'vEmail', key: 'email', label: 'Email' },
    { id: 'vDesignation', key: 'designation', label: 'Designation' },
    { id: 'vWebsite', key: 'website', label: 'Website' },
    { id: 'vAddress', key: 'address', label: 'Address' },
  ];

  const SCAN_LABEL = { ocr: 'From card', qr: 'From QR', manual: 'Entered manually' };

  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  // Indian mobile numbers are 10 digits, 11 with a leading 0, 12-13 with the country code.
  // Anything outside that is a bad read, not a phone number.
  function phoneDigitCount(value) {
    return String(value || '').replace(/\D/g, '').length;
  }
  function phoneProblem(value) {
    const raw = String(value || '').trim();
    if (!raw) return 'This number is required.';
    if (/\p{L}/u.test(raw)) return 'Use digits only (spaces, +, - and brackets are fine); letters are not allowed.';
    const digits = raw.replace(/\D/g, '');
    if (!digits) return 'This number has no digits. Check it against the card.';
    let national = digits;
    if (digits.length === 12 && digits.startsWith('91')) national = digits.slice(2);
    else if (digits.length === 11 && digits.startsWith('0')) national = digits.slice(1);
    if (/^[6-9]\d{9}$/.test(national)) return '';
    return `This reads as ${digits.length} digits; an Indian mobile number is 10 digits starting 6-9, or 12 with +91. Check it against the card.`;
  }

  // The form asks for one address, so anything a scan pulls out as city, state or country is
  // folded into that address line instead of being asked again in its own box.
  function foldAddressExtras(address, extras) {
    const base = String(address || '').trim();
    const lower = base.toLowerCase();
    const missing = extras.map((v) => String(v || '').trim()).filter(Boolean)
      .filter((v) => !lower.includes(v.toLowerCase()));
    return [base, ...missing].filter(Boolean).join(', ');
  }

  function readStoredToken() {
    return localStorage.getItem(TOKEN_KEY) || sessionStorage.getItem(TOKEN_KEY) || '';
  }

  function saveStoredToken(token, remember) {
    localStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(TOKEN_KEY);
    if (!token) return;
    if (remember) localStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.setItem(TOKEN_KEY, token);
  }

  const state = {
    token: readStoredToken(),
    user: null,
    companyName: '',
    exhibitions: [],
    categories: [],
    products: [],
    selectedCategory: '',
    searchQuery: '',
    selectedProducts: new Map(), // productId -> { product, quantity, requirement_notes }
    scanMode: 'ocr',
    scanMethodUsed: 'manual',
    rawScanText: '',
    fieldSources: {}, // fieldKey -> 'extracted' | 'manual' | 'verified'
    activeTab: 'home',
    currentCaptureStep: 3, // 3: Scan, 4: Review, 5: Products, 6: Confirm, 7: Success
    cameraStream: null,
    qrLoopTimer: null,
    myEnquiries: [],
    historyTodayOnly: false,
    pendingIdempotencyKey: '',
    isSubmitting: false,
  };

  const $ = (id) => document.getElementById(id);

  // Hydrate crisp SVG icons into static placeholders
  document.querySelectorAll('.icon-slot[data-icon]').forEach((el) => {
    if (typeof window.LeadProIcon === 'function') {
      el.innerHTML = window.LeadProIcon(el.dataset.icon);
    }
  });

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  const icon = (name) => (typeof window.LeadProIcon === 'function' ? window.LeadProIcon(name) : '');

  // The server stores times in UTC ("2026-12-24 05:01:23"); show them, and decide what counts as
  // "today", by the phone's own clock.
  function toLocalDate(value) {
    const d = new Date(`${String(value || '').replace(' ', 'T')}Z`);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  function isToday(value) {
    const d = toLocalDate(value);
    return Boolean(d) && d.toDateString() === new Date().toDateString();
  }
  function fmtWhen(value) {
    const d = toLocalDate(value);
    if (!d) return '';
    if (isToday(value)) return d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
    const opts = { day: 'numeric', month: 'short' };
    if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
    return d.toLocaleDateString('en-IN', opts);
  }
  function telHref(number) {
    return `tel:${String(number || '').replace(/[^\d+]/g, '')}`;
  }

  function generateIdempotencyKey() {
    if (window.crypto?.randomUUID) return window.crypto.randomUUID();
    return `idem-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function showToast(message, isError = false) {
    const container = $('toastContainer');
    // Replace older toasts so messages never pile up over the form
    container.querySelectorAll('.toast').forEach((t) => t.remove());
    const toast = document.createElement('div');
    toast.setAttribute('role', isError ? 'alert' : 'status');
    toast.className = `toast ${isError ? 'error' : ''}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => toast.remove(), isError ? 5000 : 3000);
  }

  // Quotations and proforma invoices (shared with the admin): only this salesperson's own visitors.
  window.LiscoDocs.init({ token: () => state.token, toast: (msg, isError) => showToast(msg, isError), isAdmin: false });

  async function api(path, options = {}) {
    const headers = options.headers ? { ...options.headers } : {};
    if (state.token) {
      headers.Authorization = `Bearer ${state.token}`;
    }
    if (!(options.body instanceof FormData) && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    let resp;
    try {
      resp = await fetch(path, { ...options, headers });
    } catch (netErr) {
      const err = new Error('No connection. Your entries are kept on this phone. Check the network and try again.');
      err.offline = true;
      throw err;
    }
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 401 && state.token && !path.includes('/api/auth/login')) {
      saveStoredToken('', true);
      state.token = '';
      showLogin();
      throw new Error(data.error || 'Session expired. Please sign in again.');
    }
    if (!resp.ok) {
      const err = new Error(data.error || `Request failed (${resp.status})`);
      err.status = resp.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  // Draft persistence across tabs, navigation & page reload
  function draftKey() {
    return `${DRAFT_PREFIX}${state.user?.id || 'anon'}`;
  }

  function readFormVisitorValues() {
    const out = {
      notes: $('vNotes').value || '',
      sameAsMobile: $('vSameAsMobile').checked,
      whatsappConsent: $('vWhatsappConsent').checked,
    };
    TRACKED_FIELDS.forEach((f) => {
      out[f.key] = $(f.id).value || '';
    });
    return out;
  }

  function writeFormVisitorValues(values = {}) {
    TRACKED_FIELDS.forEach((f) => {
      if (values[f.key] !== undefined) {
        $(f.id).value = values[f.key] || '';
      }
    });
    if (values.notes !== undefined) $('vNotes').value = values.notes || '';
    if (values.sameAsMobile !== undefined) $('vSameAsMobile').checked = Boolean(values.sameAsMobile);
    if (values.whatsappConsent !== undefined) $('vWhatsappConsent').checked = Boolean(values.whatsappConsent);
    if ($('vSameAsMobile').checked) {
      $('vWhatsappNumber').value = $('vMobile').value;
    }
  }

  function hasNonEmptyDraftData() {
    const vals = readFormVisitorValues();
    const anyField = TRACKED_FIELDS.some((f) => String(vals[f.key] || '').trim().length > 0);
    return anyField || Boolean((vals.notes || '').trim()) || state.selectedProducts.size > 0;
  }

  function saveDraft() {
    if (!state.user) return;
    if (!hasNonEmptyDraftData() && state.currentCaptureStep === 3) {
      sessionStorage.removeItem(draftKey());
      updateDraftBanner();
      return;
    }
    const payload = {
      exhibitionId: $('activeExhibitionSelect').value || '',
      currentCaptureStep: state.currentCaptureStep === 7 ? 3 : state.currentCaptureStep,
      scanMethodUsed: state.scanMethodUsed,
      rawScanText: state.rawScanText,
      fieldSources: state.fieldSources,
      visitor: readFormVisitorValues(),
      products: Array.from(state.selectedProducts.values()).map((item) => ({
        productId: item.product.id,
        quantity: item.quantity,
        requirement_notes: item.requirement_notes,
      })),
    };
    sessionStorage.setItem(draftKey(), JSON.stringify(payload));
    updateDraftBanner();
  }

  function restoreDraftIfPresent() {
    if (!state.user) return false;
    const raw = sessionStorage.getItem(draftKey());
    if (!raw) return false;
    try {
      const parsed = JSON.parse(raw);
      if (parsed.exhibitionId && Array.from($('activeExhibitionSelect').options).some((o) => o.value === String(parsed.exhibitionId))) {
        $('activeExhibitionSelect').value = String(parsed.exhibitionId);
      }
      state.scanMethodUsed = parsed.scanMethodUsed || 'manual';
      state.rawScanText = parsed.rawScanText || '';
      state.fieldSources = parsed.fieldSources || {};
      writeFormVisitorValues(parsed.visitor || {});
      state.selectedProducts.clear();
      (parsed.products || []).forEach((item) => {
        const prod = state.products.find((p) => Number(p.id) === Number(item.productId));
        if (prod) {
          state.selectedProducts.set(prod.id, {
            product: prod,
            quantity: Math.max(1, Number(item.quantity) || 1),
            requirement_notes: item.requirement_notes || '',
          });
        }
      });
      if (parsed.currentCaptureStep >= 3 && parsed.currentCaptureStep <= 6) {
        state.currentCaptureStep = parsed.currentCaptureStep;
      }
      renderAllProvenanceBadges();
      renderProductList();
      updateDraftBanner();
      return true;
    } catch {
      return false;
    }
  }

  let captureRun = 0; // a scan still being read when the enquiry is cleared must not fill in the next one
  function clearDraft() {
    captureRun += 1;
    if (state.user) sessionStorage.removeItem(draftKey());
    TRACKED_FIELDS.forEach((f) => {
      $(f.id).value = '';
    });
    $('vNotes').value = '';
    $('vSameAsMobile').checked = true;
    $('vWhatsappConsent').checked = true;
    $('previewImage').classList.add('hidden');
    $('cameraPlaceholder').classList.remove('hidden');
    $('scanStatusBox').classList.add('hidden');
    $('rawScanSummaryBox').classList.add('hidden');
    $('reviewValidationAlert').classList.add('hidden');
    state.selectedProducts.clear();
    state.scanMethodUsed = 'manual';
    state.rawScanText = '';
    state.fieldSources = {};
    state.pendingIdempotencyKey = '';
    state.currentCaptureStep = 3;
    renderAllProvenanceBadges();
    renderProductList();
    updateDraftBanner();
  }

  function updateDraftBanner() {
    const card = $('resumeDraftCard');
    if (!card) return;
    if (!hasNonEmptyDraftData()) {
      card.classList.add('hidden');
      return;
    }
    const vals = readFormVisitorValues();
    const label = [vals.contactName, vals.companyName].filter(Boolean).join(' • ') || 'Draft in progress';
    $('resumeDraftSummary').textContent = `${label} (${state.selectedProducts.size} product${state.selectedProducts.size === 1 ? '' : 's'})`;
    card.classList.remove('hidden');
  }

  // Provenance rendering (Extracted / Manual / Verified / Missing)
  function renderFieldProvenance(fieldKey, inputEl) {
    const wrap = document.querySelector(`.prov-group[data-prov-for="${fieldKey}"]`);
    if (!wrap) return;
    const val = (inputEl?.value || '').trim();
    const status = state.fieldSources[fieldKey];

    if (!val) {
      wrap.innerHTML = '<span class="prov-badge missing">Missing</span>';
      return;
    }

    const badgeStatus = status === 'verified' ? 'verified' : (status === 'extracted' ? 'extracted' : 'manual');
    const badgeLabel = badgeStatus === 'verified' ? 'Verified' : (badgeStatus === 'extracted' ? 'Extracted' : 'Manual');
    const verifyBtnLabel = badgeStatus === 'verified' ? 'Verified' : 'Verify';

    wrap.innerHTML = `
      <span class="prov-badge ${badgeStatus}">${badgeLabel}</span>
      <button type="button" class="prov-verify-btn ${badgeStatus === 'verified' ? 'is-verified' : ''}" data-verify-field="${fieldKey}" title="Mark field as human-verified">
        ${verifyBtnLabel}
      </button>
    `;

    wrap.querySelector('.prov-verify-btn').addEventListener('click', () => {
      if (state.fieldSources[fieldKey] === 'verified') {
        state.fieldSources[fieldKey] = 'manual';
      } else {
        state.fieldSources[fieldKey] = 'verified';
      }
      renderFieldProvenance(fieldKey, inputEl);
      saveDraft();
    });
  }

  function renderAllProvenanceBadges() {
    TRACKED_FIELDS.forEach((f) => {
      renderFieldProvenance(f.key, $(f.id));
    });
  }

  TRACKED_FIELDS.forEach((f) => {
    const el = $(f.id);
    el.addEventListener('input', () => {
      const val = el.value.trim();
      el.removeAttribute('aria-invalid');
      if (val) {
        // User edit turns Extracted or blank into Manual (requires explicit Verify)
        state.fieldSources[f.key] = 'manual';
      } else {
        delete state.fieldSources[f.key];
      }
      if (f.key === 'mobile' && $('vSameAsMobile').checked) {
        $('vWhatsappNumber').value = el.value;
        if (val) state.fieldSources.whatsappNumber = state.fieldSources.mobile;
        else delete state.fieldSources.whatsappNumber;
        renderFieldProvenance('whatsappNumber', $('vWhatsappNumber'));
      }
      if (f.key === 'whatsappNumber' && el.value.trim() !== $('vMobile').value.trim()) {
        $('vSameAsMobile').checked = false;
      }
      renderFieldProvenance(f.key, el);
      saveDraft();
    });
  });

  $('vSameAsMobile').addEventListener('change', (e) => {
    if (e.target.checked) {
      $('vWhatsappNumber').value = $('vMobile').value;
      if ($('vWhatsappNumber').value.trim()) {
        state.fieldSources.whatsappNumber = state.fieldSources.mobile || 'manual';
      } else {
        delete state.fieldSources.whatsappNumber;
      }
      renderFieldProvenance('whatsappNumber', $('vWhatsappNumber'));
    }
    saveDraft();
  });

  $('vNotes').addEventListener('input', saveDraft);
  $('vWhatsappConsent').addEventListener('change', saveDraft);

  $('markAllVerifiedBtn').addEventListener('click', () => {
    let count = 0;
    TRACKED_FIELDS.forEach((f) => {
      if ($(f.id).value.trim()) {
        state.fieldSources[f.key] = 'verified';
        count += 1;
      }
    });
    renderAllProvenanceBadges();
    saveDraft();
    showToast(count ? `Marked ${count} populated fields as verified` : 'No populated fields to verify');
  });

  // Auth & Initialization (Screen 1)
  async function bootstrap() {
    if (!state.token) {
      showLogin();
      return;
    }
    try {
      const data = await api('/api/auth/me');
      await onAuthenticated(data);
    } catch {
      saveStoredToken('', true);
      state.token = '';
      showLogin();
    }
  }

  function showLogin() {
    stopCamera();
    state.user = null;
    if (window.LiscoInbox) window.LiscoInbox.reset();
    chatsUi.mounted = false;
    $('notifBtn').classList.add('hidden');
    $('loginView').classList.remove('hidden');
    $('workspaceView').classList.add('hidden');
    document.documentElement.classList.remove('auth-pending');
    $('bottomNav').classList.add('hidden');
    $('adminLink').classList.remove('hidden');
    $('headerSub').textContent = 'Salesperson Mobile Portal';
  }

  $('togglePasswordBtn').addEventListener('click', () => {
    const input = $('loginPassword');
    const isPwd = input.type === 'password';
    input.type = isPwd ? 'text' : 'password';
    $('togglePasswordBtn').textContent = isPwd ? 'Hide' : 'Show';
  });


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
    state.companyName = data.companyName || 'LeadPro';
    state.exhibitions = data.exhibitions || [];

    $('loginView').classList.add('hidden');
    $('loginErrorBox').classList.add('hidden');
    $('workspaceView').classList.remove('hidden');
    $('bottomNav').classList.remove('hidden');
    $('adminLink').classList.toggle('hidden', !state.user || state.user.role !== 'admin');

    $('headerSub').textContent = state.companyName;
    $('salespersonNameBadge').textContent = state.user.name;
    $('homeSalespersonMeta').textContent = state.user.email || state.user.username;
    const hour = new Date().getHours();
    const firstName = String(state.user.name || '').trim().split(/\s+/)[0];
    $('homeGreeting').textContent = `Good ${hour < 12 ? 'morning' : (hour < 17 ? 'afternoon' : 'evening')}, ${firstName}`;

    startChats();
    populateExhibitionSelectors();
    await Promise.all([loadCatalog(), loadMyEnquiries()]);
    restoreDraftIfPresent();
    renderAllProvenanceBadges();
    applyAppRoute();
    document.documentElement.classList.remove('auth-pending');
  }

  function populateExhibitionSelectors() {
    const activeSel = $('activeExhibitionSelect');
    const filterSel = $('historyExhibitionFilter');
    activeSel.innerHTML = '';
    filterSel.innerHTML = '<option value="">All events</option>';

    if (state.exhibitions.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No Assigned Exhibitions';
      activeSel.appendChild(opt);
    } else {
      state.exhibitions.forEach((ex) => {
        const opt = document.createElement('option');
        opt.value = ex.id;
        opt.textContent = ex.status === 'active' ? ex.name : `${ex.name} (${ex.status})`;
        if (ex.id === state.user.assigned_exhibition_id) opt.selected = true;
        activeSel.appendChild(opt);

        const fOpt = document.createElement('option');
        fOpt.value = ex.id;
        fOpt.textContent = `${ex.name} (${ex.code})`;
        filterSel.appendChild(fOpt);
      });
    }

    $('homeExhCount').textContent = state.exhibitions.length;
    updateExhibitionWarning();
    renderAssignedExhibitionsList();
  }

  function getSelectedExhibition() {
    const id = Number($('activeExhibitionSelect').value);
    return state.exhibitions.find((e) => Number(e.id) === id) || null;
  }

  function updateExhibitionWarning() {
    const ex = getSelectedExhibition();
    const warn = $('exhibitionStatusWarning');
    if (!ex) {
      warn.textContent = 'No exhibition assigned. Contact your administrator to assign an active event.';
      warn.classList.remove('hidden');
      return;
    }
    if (ex.status !== 'active') {
      warn.textContent = `Selected exhibition "${ex.name}" has status "${ex.status.toUpperCase()}". Enquiry submission requires an ACTIVE exhibition.`;
      warn.classList.remove('hidden');
    } else {
      warn.classList.add('hidden');
    }
  }

  $('activeExhibitionSelect').addEventListener('change', () => {
    updateExhibitionWarning();
    saveDraft();
  });

  function renderAssignedExhibitionsList() {
    const wrap = $('assignedExhibitionsList');
    if (state.exhibitions.length === 0) {
      wrap.innerHTML = '<div class="app-rows-empty">No exhibitions assigned to your account.</div>';
      return;
    }
    wrap.innerHTML = state.exhibitions
      .map((ex) => {
        const badgeCls = ex.status === 'active' ? 'badge-green' : (ex.status === 'upcoming' ? 'badge-blue' : 'badge-gray');
        const loc = [ex.hall_stall, ex.venue, ex.city].filter(Boolean).join(' • ');
        return `
          <div class="app-row">
            <div class="app-row-main">
              <b>${escapeHtml(ex.name)}</b><br />
              <small>${escapeHtml(loc || ex.code)}<br />${escapeHtml(ex.start_date)} to ${escapeHtml(ex.end_date)}</small>
            </div>
            <span class="badge ${badgeCls}">${escapeHtml(ex.status)}</span>
          </div>
        `;
      })
      .join('');
  }

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const identifier = $('loginIdentifier').value.trim();
    const password = $('loginPassword').value;
    const errBox = $('loginErrorBox');
    errBox.classList.add('hidden');

    if (!identifier || !password) {
      errBox.textContent = 'Please enter both username/email and password.';
      errBox.classList.remove('hidden');
      return;
    }

    const btn = $('loginSubmitBtn');
    btn.disabled = true;
    btn.textContent = 'Signing in...';
    try {
      const data = await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ identifier, password }),
      });
      state.token = data.token;
      saveStoredToken(data.token, $('rememberSessionCheck').checked);
      if (data.user.must_change_password) {
        showForcePasswordChange(async () => {
          data.user.must_change_password = false;
          await onAuthenticated(data);
          showToast(`Password updated. Signed in as ${data.user.name}`);
        });
        return;
      }
      await onAuthenticated(data);
      showToast(`Signed in as ${data.user.name}`);
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove('hidden');
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Sign in';
    }
  });

  $('logoutBtn').addEventListener('click', async () => {
    const answer = await window.LiscoUnsaved.ask({
      icon: 'logout',
      title: 'Sign out?',
      text: hasNonEmptyDraftData()
        ? 'You have an enquiry that is not saved yet. Save it first, or it may be lost.'
        : 'You will need your password to sign in again.',
      leave: 'Sign out',
      keep: 'Stay signed in',
    });
    if (answer !== true) return;
    try {
      if (state.token) await api('/api/auth/logout', { method: 'POST' });
    } catch {
      // Proceed cleanly
    }
    saveStoredToken('', true);
    state.token = '';
    showLogin();
    showToast('Signed out');
  });

  // URL routing: each tab has its own address under /app, so refresh and Back stay on it.
  const TAB_ROUTES = { home: '', capture: 'new', history: 'enquiries', chats: 'chats', notifications: 'notifications', account: 'account' };
  const ROUTE_TABS = Object.fromEntries(Object.entries(TAB_ROUTES).map(([t, r]) => [r, t]));

  function tabPath(tab, chatId) {
    return `/app${TAB_ROUTES[tab] ? `/${TAB_ROUTES[tab]}` : ''}${tab === 'chats' && chatId ? `/${chatId}` : ''}`;
  }

  function setAppUrl(path, mode) {
    if (mode) state.appPath = path;
    if (!mode || path === window.location.pathname) return;
    if (mode === 'replace') window.history.replaceState(null, '', path + window.location.hash);
    else window.history.pushState(null, '', path + window.location.hash);
  }

  function applyAppRoute() {
    state.appPath = window.location.pathname;
    const parts = window.location.pathname.replace(/^\/(app|sales)\/?/, '').replace(/\/+$/, '').split('/').filter(Boolean);
    const tab = ROUTE_TABS[parts[0] || ''] || 'home';
    switchTab(tab, { url: null });
    const chatId = tab === 'chats' && /^\d+$/.test(parts[1] || '') ? Number(parts[1]) : null;
    if (tab === 'chats') {
      if (chatId && Number(window.LiscoInbox.current) !== chatId) window.LiscoInbox.open(chatId);
      else if (!chatId && window.LiscoInbox.current) window.LiscoInbox.close();
    }
  }

  // Phone Back button: close whatever is open on top (quotation form, then enquiry details) before
  // leaving the screen underneath. The details sheet adds its own history entry for this.
  let skipNextPop = false;
  const sheetOpen = () => $('spDetailModalBackdrop').classList.contains('open');

  function closeDetailSheet() {
    if (!sheetOpen()) return;
    $('spDetailModalBackdrop').classList.remove('open');
    if (window.history.state?.sheet) {
      skipNextPop = true;
      window.history.back();
    }
  }

  window.addEventListener('popstate', () => {
    if (skipNextPop) { skipNextPop = false; return; }
    if (!state.user) return;
    if (loaderOpen()) { // Back while a scan is being read cancels the scan and stays on this screen
      window.history.pushState(null, '', state.appPath || window.location.pathname);
      cancelScan();
      return;
    }
    const overlays = document.querySelectorAll('.docs-overlay');
    const closeOverlay = overlays.length && overlays[overlays.length - 1].querySelector('[data-act="close"]');
    if (closeOverlay) {
      window.history.pushState(sheetOpen() ? { sheet: true } : null, '', state.appPath || window.location.pathname);
      closeOverlay.click();
      return;
    }
    if (sheetOpen()) {
      $('spDetailModalBackdrop').classList.remove('open');
      if (window.location.pathname === state.appPath) return; // same screen underneath: keep its scroll position
    }
    applyAppRoute();
  });

  // Top-level Navigation Tabs (Home / New Enquiry / My Enquiries)
  function switchTab(tabName, opts = {}) {
    let url = opts.url === undefined ? 'push' : opts.url;
    if (url === 'push') {
      // The bars stay in reach while an enquiry or a quotation is open: using them closes it.
      document.querySelectorAll('.docs-overlay [data-act="close"]').forEach((b) => b.click());
      if (sheetOpen()) {
        if (tabPath(tabName) === window.location.pathname) closeDetailSheet();
        else {
          $('spDetailModalBackdrop').classList.remove('open');
          if (window.history.state?.sheet) url = 'replace'; // take over its history step, so Back works as usual
        }
      }
    }
    if (url) setAppUrl(tabPath(tabName), url);
    state.activeTab = tabName;
    document.querySelectorAll('.pwa-nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
    $('homeScreenPane').classList.toggle('hidden', tabName !== 'home');
    $('captureScreenPane').classList.toggle('hidden', tabName !== 'capture');
    $('historyScreenPane').classList.toggle('hidden', tabName !== 'history');
    $('chatsScreenPane').classList.toggle('hidden', tabName !== 'chats');
    $('notifScreenPane').classList.toggle('hidden', tabName !== 'notifications');
    $('accountScreenPane').classList.toggle('hidden', tabName !== 'account');
    document.body.classList.toggle('app-chats-active', tabName === 'chats');
    syncChromeSizes();

    if (tabName !== 'capture') {
      stopCamera();
    }
    if (tabName === 'home') {
      updateDraftBanner();
    }
    if (tabName === 'capture') {
      goToStep(state.currentCaptureStep || 3);
    }
    if (tabName === 'history') {
      renderMyEnquiriesList();
      if (!inFlightMyEnquiries) loadMyEnquiries();
    }
    if (tabName === 'chats') mountChats();
    if (tabName === 'notifications') loadAppNotifications();
    window.scrollTo(0, 0);
  }

  document.querySelectorAll('.pwa-nav-btn[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => (btn.dataset.tab === 'capture' ? newEnquiry() : switchTab(btn.dataset.tab)));
  });
  $('homeStatToday').addEventListener('click', () => { resetHistoryFilters(); setTodayOnly(true); switchTab('history'); });
  $('homeStatTotal').addEventListener('click', () => { resetHistoryFilters(); switchTab('history'); });
  $('homeStatChats').addEventListener('click', () => switchTab('chats'));
  $('notifBtn').addEventListener('click', () => switchTab('notifications'));

  // Every "new enquiry" button starts clean at Scan. An unfinished visitor is only cleared after asking.
  // Card and QR open with the camera on; "manual" goes straight to the form without touching it.
  async function newEnquiry(mode = 'ocr') {
    if (state.isSubmitting) {
      showToast('Please wait, the enquiry is being saved');
      return false;
    }
    if (hasNonEmptyDraftData()) {
      const vals = readFormVisitorValues();
      const who = [vals.contactName, vals.companyName].filter((v) => (v || '').trim()).join(', ');
      const answer = await window.LiscoUnsaved.ask({
        title: 'Unfinished enquiry',
        text: `${who ? `${who} is` : 'The last enquiry is'} not saved yet. Continue with it, or clear it and start a new one?`,
        leave: 'Start new',
        keep: 'Continue',
      });
      if (answer === 'keep') switchTab('capture');
      if (answer !== true) return false;
    }
    clearDraft();
    stopCamera();
    setScanMode(mode === 'qr' ? 'qr' : 'ocr');
    if (mode === 'manual') state.currentCaptureStep = 4;
    switchTab('capture');
    return true;
  }

  // Home shortcuts: straight to the card scan, the QR scan or the form.
  async function startCapture(mode) {
    const ex = getSelectedExhibition();
    if (!ex || ex.status !== 'active') {
      showToast('Please select an active assigned exhibition first', true);
      return;
    }
    await newEnquiry(mode);
  }
  $('startNewEnquiryBtn').addEventListener('click', () => startCapture('ocr'));
  $('homeScanQrBtn').addEventListener('click', () => startCapture('qr'));
  $('homeTypeBtn').addEventListener('click', () => startCapture('manual'));

  $('resumeDraftBtn').addEventListener('click', () => switchTab('capture'));
  $('discardDraftBtn').addEventListener('click', () => {
    clearDraft();
    showToast('Draft discarded');
  });
  $('backToHomeBtn').addEventListener('click', () => switchTab('home'));
  $('homeViewAllBtn').addEventListener('click', () => switchTab('history'));

  // Capture Flow Step Navigation (3: Scan, 4: Review, 5: Products, 6: Confirm, 7: Success)
  function goToStep(stepNum) {
    state.currentCaptureStep = stepNum;
    const panes = [
      [3, 'stepScanPane'],
      [4, 'stepReviewPane'],
      [5, 'stepProductsPane'],
      [6, 'stepConfirmPane'],
      [7, 'stepSuccessPane'],
    ];
    panes.forEach(([num, id]) => {
      $(id).classList.toggle('hidden', num !== stepNum);
    });

    if (stepNum !== 3) {
      stopCamera();
    } else if (state.scanMode === 'manual') {
      setScanMode('ocr'); // "Manually" leads straight on to Visitor, so it is never the choice on this screen
    }

    const stepperBar = document.querySelector('.pwa-stepper');
    stepperBar.classList.toggle('hidden', stepNum === 7);
    // Details entered by hand never had a scan, so the stages start at Visitor instead of ticking Scan.
    const noScan = stepNum !== 3 && state.scanMethodUsed === 'manual';
    stepperBar.classList.toggle('no-scan', noScan);
    $('backToScanBtn').textContent = noScan ? 'Scan instead' : 'Rescan';

    document.querySelectorAll('.pwa-step-btn').forEach((btn) => {
      const s = Number(btn.dataset.step);
      btn.querySelector('.step-num').textContent = s - (noScan ? 3 : 2);
      // Going back keeps the tick on later stages that are already filled in.
      const filled = (s === 4 && ['vContactName', 'vCompanyName', 'vMobile'].every((id) => $(id).value.trim()))
        || (s === 5 && state.selectedProducts.size > 0);
      btn.classList.toggle('active', s === stepNum);
      btn.classList.toggle('done', s < stepNum || (s > stepNum && filled));
      if (s === stepNum) btn.setAttribute('aria-current', 'step');
      else btn.removeAttribute('aria-current');
    });

    if (stepNum === 4) {
      $('scanMethodBadge').textContent = SCAN_LABEL[state.scanMethodUsed] || state.scanMethodUsed;
      renderAllProvenanceBadges();
      // Verify only makes sense for what a scan filled in; hand-typed details skip it.
      const scanned = Object.values(state.fieldSources).some((src) => src !== 'manual');
      $('reviewCheckBar').classList.toggle('hidden', !scanned);
      $('stepReviewPane').classList.toggle('typed-only', !scanned);
      // Never hide something that was filled in and still needs checking.
      if (['vDesignation', 'vWebsite', 'vAddress'].some((id) => $(id).value.trim())) $('moreVisitorFields').open = true;
    }
    if (stepNum === 6) {
      renderSummary();
    }
    if (stepNum === 3) openCamera();
    if (stepNum !== 7) saveDraft();
    document.querySelector('#captureScreenPane > .pwa-content').scrollTop = 0;
    window.scrollTo(0, 0);
  }

  document.querySelectorAll('.pwa-step-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = Number(btn.dataset.step);
      if (state.currentCaptureStep === 7) return;
      if (target <= state.currentCaptureStep) {
        goToStep(target);
        return;
      }
      // Forward runs the same checks as the Next buttons and stops at the stage that needs something.
      if (state.currentCaptureStep === 3) {
        goToStep(4);
        if (target > 4 && !hasNonEmptyDraftData()) {
          showToast('Add the visitor details first');
          return;
        }
      }
      if (target > 4 && state.currentCaptureStep === 4) $('goToProductsBtn').click();
      if (target > 5 && state.currentCaptureStep === 5) $('goToConfirmBtn').click();
    });
  });

  function setScanMode(mode) {
    state.scanMode = mode;
    document.querySelectorAll('.scan-mode-btn').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  }

  // SCREEN 3: Scanning & Extraction
  document.querySelectorAll('.scan-mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      setScanMode(btn.dataset.mode);
      if (state.scanMode === 'manual') {
        stopCamera();
        state.scanMethodUsed = 'manual';
        goToStep(4);
      } else if (state.cameraStream) {
        showCameraHint();
        if (state.scanMode === 'qr') {
          startQrScanLoop();
        } else {
          if (state.qrLoopTimer) {
            cancelAnimationFrame(state.qrLoopTimer);
            state.qrLoopTimer = null;
          }
        }
      } else {
        openCamera();
      }
    });
  });

  // The banner above the camera: what to do now, or what went wrong with the last scan.
  function setScanStatus(msg, tone = 'info') {
    $('scanStatusBox').className = `scan-hint is-${tone}`;
    if (tone === 'info') $('scanStatusIcon').innerHTML = icon(state.scanMode === 'qr' ? 'qr' : 'camera');
    else $('scanStatusIcon').textContent = '!';
    $('scanStatusText').innerHTML = msg;
  }

  function showCameraHint() {
    setScanStatus(state.scanMode === 'qr'
      ? '<strong>Point the camera at the QR code</strong><small>It scans by itself</small>'
      : '<strong>Fit the whole card in the frame</strong><small>Then tap Take photo</small>');
  }

  let cameraOpening = 0; // the request still waiting for the phone's answer
  let cameraRequest = 0; // the phone can take seconds to answer; a stale answer must not leave the camera on
  function stopCamera() {
    cameraRequest += 1;
    if (state.qrLoopTimer) {
      cancelAnimationFrame(state.qrLoopTimer);
      state.qrLoopTimer = null;
    }
    if (state.cameraStream) {
      state.cameraStream.getTracks().forEach((t) => t.stop());
      state.cameraStream = null;
    }
    $('cameraVideo').classList.add('hidden');
    $('captureOcrBtn').classList.add('hidden');
    if ($('previewImage').classList.contains('hidden')) {
      $('cameraPlaceholder').classList.remove('hidden');
      applyFrameAspect(0, 0);
    }
    $('cameraPlaceholderText').textContent = 'The camera is off';
    $('stepScanPane').classList.remove('camera-on');
  }

  // Grab the camera's own frame. The canvas is sized from the video track, never from the
  // on-screen preview, which is styled with object-fit and can be a different shape.
  function grabFullFrame(video) {
    const w = Number(video.videoWidth) || 0;
    const h = Number(video.videoHeight) || 0;
    if (!w || !h) return null;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d').drawImage(video, 0, 0, w, h);
    return canvas;
  }

  // Show the whole frame in the viewfinder: match the box to the stream's shape instead of cropping it.
  function applyFrameAspect(width, height) {
    const box = $('cameraBox');
    if (!box) return;
    box.classList.toggle('has-frame', !!(width && height));
    if (width && height) {
      box.style.setProperty('--frame', width / height);
    } else {
      box.style.removeProperty('--frame');
    }
  }

  $('previewImage').addEventListener('load', () => {
    const img = $('previewImage');
    if (img.naturalWidth && img.naturalHeight) applyFrameAspect(img.naturalWidth, img.naturalHeight);
  });

  $('startCameraBtn').addEventListener('click', () => openCamera());

  // Coming back to the app: phones pause the picture, or end it if another app used the camera.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !state.cameraStream) return;
    if (state.cameraStream.getVideoTracks().some((t) => t.readyState === 'ended')) {
      stopCamera();
      openCamera();
    } else {
      $('cameraVideo').play().catch(() => {});
    }
  });

  // keepStatus: the message on screen says why the last scan failed, so leave it there.
  async function openCamera({ keepStatus = false } = {}) {
    if (state.cameraStream || (cameraOpening && cameraOpening === cameraRequest)) return;
    cameraRequest += 1;
    const request = cameraRequest;
    cameraOpening = request;
    // Show the camera's own buttons from the start, so the screen does not change shape when it opens.
    $('stepScanPane').classList.add('camera-on');
    $('captureOcrBtn').classList.remove('hidden');
    $('captureOcrBtn').disabled = true;
    $('previewImage').classList.add('hidden');
    $('cameraPlaceholder').classList.remove('hidden');
    $('cameraPlaceholderText').textContent = 'Opening the camera\u2026';
    applyFrameAspect(0, 0);
    if (!keepStatus) showCameraHint();
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Browser camera API unavailable');
      }
      // Ask for the rear camera only. Requesting a specific resolution makes many phones hand back a
      // cropped sensor mode (16:9 from a 4:3 sensor), so the frame shape stays whatever the camera gives.
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
      });
      if (request !== cameraRequest) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      state.cameraStream = stream;
      const video = $('cameraVideo');
      video.srcObject = stream;
      await video.play();
      if (request !== cameraRequest) return;
      cameraOpening = 0;
      if (video.videoWidth) applyFrameAspect(video.videoWidth, video.videoHeight);
      else video.addEventListener('loadedmetadata', () => applyFrameAspect(video.videoWidth, video.videoHeight), { once: true });
      $('cameraPlaceholder').classList.add('hidden');
      $('previewImage').classList.add('hidden');
      video.classList.remove('hidden');
      $('captureOcrBtn').disabled = false;

      if (state.scanMode === 'qr') startQrScanLoop();
    } catch {
      if (request !== cameraRequest) return;
      stopCamera();
      if (!keepStatus) setScanStatus('The camera did not open. Allow camera access for this site, or use <strong>Choose photo</strong> or <strong>Manually</strong>.', 'warning');
    }
  }

  function startQrScanLoop() {
    const video = $('cameraVideo');
    const canvas = $('scanCanvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    // Each check runs on the page's main thread. A full 1080p frame took a mid-range phone about a
    // third of a second, so the screen stuttered. Checks now take at most 960 px of picture, a few
    // times a second, alternating between the whole frame shrunk (a code held close) and the middle
    // of the frame at full sharpness (a code further away, which shrinking would blur out).
    const MAX_FRAME_SIDE = 960;
    const FRAME_INTERVAL_MS = 120;
    let lastCheck = 0;
    let checkCentre = false;

    const tick = async (now) => {
      if (!state.cameraStream || state.scanMode !== 'qr') return;
      if (!pickingPhoto && now - lastCheck >= FRAME_INTERVAL_MS && video.readyState === video.HAVE_ENOUGH_DATA) {
        lastCheck = now;
        const vw = video.videoWidth;
        const vh = video.videoHeight;
        const scale = Math.min(1, MAX_FRAME_SIDE / Math.max(vw, vh));
        checkCentre = scale < 1 && !checkCentre;
        if (checkCentre) {
          const cw = Math.min(vw, Math.round(MAX_FRAME_SIDE * (vw >= vh ? 1 : vw / vh)));
          const ch = Math.min(vh, Math.round(MAX_FRAME_SIDE * (vw >= vh ? vh / vw : 1)));
          canvas.width = cw;
          canvas.height = ch;
          ctx.drawImage(video, (vw - cw) / 2, (vh - ch) / 2, cw, ch, 0, 0, cw, ch);
        } else {
          canvas.width = Math.round(vw * scale);
          canvas.height = Math.round(vh * scale);
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        }
        let found = await detectQrNative(canvas);
        if (!state.cameraStream || state.scanMode !== 'qr') return;
        if (pickingPhoto) found = null;
        else if (!found && typeof window.jsQR === 'function') {
          const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const code = window.jsQR(imageData.data, imageData.width, imageData.height, {
            inversionAttempts: 'attemptBoth',
          });
          found = code && code.data ? code.data : null;
        }
        if (found) {
          stopCamera();
          await handleDecodedText(found, 'qr');
          return;
        }
      }
      state.qrLoopTimer = requestAnimationFrame(tick);
    };
    state.qrLoopTimer = requestAnimationFrame(tick);
  }

  // Full-screen progress while a card or QR code is read, so nobody wonders whether the scan worked.
  const loader = { timers: [], done: false, fromCode: false };
  const loaderOpen = () => !$('scanLoader').classList.contains('hidden');
  const nextPaint = () => new Promise((r) => { requestAnimationFrame(() => setTimeout(r, 0)); });

  function showLoader(iconName, title, text) {
    loader.timers.forEach(clearTimeout);
    loader.done = false;
    if (!loaderOpen()) document.activeElement?.blur?.(); // puts the phone keyboard away
    $('toastContainer').replaceChildren(); // an older message must not cover the loader
    $('scanLoader').classList.remove('hidden', 'is-done');
    $('scanLoaderIcon').innerHTML = icon(iconName);
    $('scanLoaderTitle').textContent = title;
    $('scanLoaderText').textContent = text;
    const later = (ms, msg) => setTimeout(() => { $('scanLoaderText').textContent = msg; }, ms);
    loader.timers = [
      later(7000, 'Still working. Please keep the app open.'),
      later(20000, 'This is taking longer than usual. You can wait, or cancel and enter the details manually.'),
    ];
  }

  function hideLoader() {
    loader.timers.forEach(clearTimeout);
    loader.timers = [];
    $('scanLoader').classList.add('hidden');
  }

  // A tick with the visitor's name, long enough to notice, then on to Visitor details.
  async function finishLoader() {
    loader.timers.forEach(clearTimeout);
    loader.done = true;
    $('scanLoader').classList.add('is-done');
    $('scanLoaderIcon').innerHTML = icon('check');
    const who = [$('vContactName').value, $('vCompanyName').value].filter(Boolean).join(', ');
    $('scanLoaderTitle').textContent = who ? 'Details found' : 'Scan finished';
    $('scanLoaderText').textContent = who || 'No name was found. Please fill in what is missing.';
    await new Promise((r) => { setTimeout(r, 900); });
    hideLoader();
  }

  // After a scan that gave nothing, go back to the live camera. Not when a QR code was read but its
  // details failed: the code is still in front of the phone and would be scanned again at once.
  function retryScan() {
    if (!loader.fromCode && state.activeTab === 'capture' && state.currentCaptureStep === 3) openCamera({ keepStatus: true });
  }

  function cancelScan() {
    if (!loaderOpen() || loader.done) return;
    captureRun += 1; // the answer is ignored if it still arrives
    hideLoader();
    setScanStatus('Scan cancelled. Try again, choose another photo, or tap <strong>Manually</strong>.');
    retryScan();
  }
  $('scanLoaderCancel').addEventListener('click', cancelScan);

  // Shared ending of every scan: show the result, open Visitor details, say what to do next.
  async function finishScan(message) {
    const run = captureRun;
    const found = TRACKED_FIELDS.some((f) => $(f.id).value.trim());
    if (found) await finishLoader();
    else hideLoader();
    if (run !== captureRun) return;
    goToStep(4);
    if (found) showToast(message);
    else showToast('No details could be read. Please type them in.', true);
  }

  const cardLoader = () => (state.scanMode === 'qr'
    ? showLoader('qr', 'Looking for the QR code', 'Checking your photo\u2026')
    : showLoader('camera', 'Reading the card', 'Finding the name, company and phone number. This can take a few seconds.'));

  $('captureOcrBtn').addEventListener('click', async () => {
    const video = $('cameraVideo');
    const canvas = grabFullFrame(video);
    if (!canvas) return;
    loader.fromCode = false;
    cardLoader();
    stopCamera(); // the picture is taken; this also stops the live QR check from answering twice
    const run = captureRun;
    await nextPaint(); // preparing a large photo blocks the screen for a moment, so show the loader first
    if (run !== captureRun) return;

    const dataUrl = canvas.toDataURL('image/png');
    $('previewImage').src = dataUrl;
    $('previewImage').classList.remove('hidden');
    $('cameraPlaceholder').classList.add('hidden');
    applyFrameAspect(canvas.width, canvas.height);

    canvas.toBlob(async (blob) => {
      if (run !== captureRun) return;
      if (blob) {
        await runImageExtraction(blob);
      } else {
        hideLoader();
        setScanStatus('The photo could not be saved. Please take it again.', 'error');
        retryScan();
      }
    }, 'image/png');
  });

  // While the phone's photo list is open the live QR check waits, so it cannot jump ahead of the choice.
  let pickingPhoto = false;
  $('cardFileInput').addEventListener('click', () => { pickingPhoto = true; });
  $('cardFileInput').addEventListener('cancel', () => { pickingPhoto = false; });
  document.addEventListener('pointerdown', () => { pickingPhoto = false; }, true); // older phones send no "cancel"

  $('cardFileInput').addEventListener('change', async (e) => {
    pickingPhoto = false;
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) {
      showToast('Image file exceeds 8 MB maximum limit', true);
      setScanStatus('Selected image exceeds 8 MB. Please choose a smaller photo.', 'error');
      e.target.value = '';
      return;
    }
    stopCamera();
    const run = captureRun;
    const reader = new FileReader();
    reader.onload = () => {
      if (run !== captureRun || state.cameraStream) return;
      $('previewImage').src = reader.result;
      $('previewImage').classList.remove('hidden');
      $('cameraPlaceholder').classList.add('hidden');
    };
    reader.readAsDataURL(file);

    await runImageExtraction(file);
    e.target.value = '';
  });

  // The phone's own barcode reader (Chrome on Android, and others that ship BarcodeDetector) reads
  // codes jsQR misses: glare, a screen's moiré, a code held at an angle. jsQR stays the fallback.
  let nativeQrDetector;
  function getNativeQrDetector() {
    if (nativeQrDetector !== undefined) return nativeQrDetector;
    nativeQrDetector = null;
    try {
      if ('BarcodeDetector' in window) nativeQrDetector = new window.BarcodeDetector({ formats: ['qr_code'] });
    } catch {
      nativeQrDetector = null;
    }
    return nativeQrDetector;
  }
  async function detectQrNative(source) {
    const detector = getNativeQrDetector();
    if (!detector) return null;
    try {
      const codes = await detector.detect(source);
      const hit = codes.find((c) => c && c.rawValue);
      return hit ? hit.rawValue : null;
    } catch {
      return null;
    }
  }

  async function tryQrOnImage(blobOrFile) {
    if (typeof window.jsQR !== 'function' && !getNativeQrDetector()) return null;
    const imgUrl = URL.createObjectURL(blobOrFile);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = reject;
        el.src = imgUrl;
      });
      const nativeHit = await detectQrNative(img);
      if (nativeHit) return nativeHit;
      if (typeof window.jsQR !== 'function') return null;

      const canvas = $('scanCanvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const maxDim = Math.max(img.width, img.height);
      // A last pass at the photo's full 12 MP took 2.6 s on a mid-range phone and found nothing
      // the 1200 px pass had missed; 2000 px keeps a far-away code readable at a third of the cost.
      const targetSizes = maxDim > 1400 ? [1200, 800, Math.min(maxDim, 2000)] : [maxDim, 800];

      for (const limit of targetSizes) {
        const scale = limit < maxDim ? limit / maxDim : 1;
        canvas.width = Math.max(1, Math.round(img.width * scale));
        canvas.height = Math.max(1, Math.round(img.height * scale));
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const decoded = window.jsQR(imageData.data, imageData.width, imageData.height, {
          inversionAttempts: 'attemptBoth',
        });
        if (decoded && decoded.data) return decoded.data;
      }
      return null;
    } catch {
      return null;
    } finally {
      URL.revokeObjectURL(imgUrl);
    }
  }

  async function runImageExtraction(blobOrFile) {
    loader.fromCode = false;
    cardLoader();
    // Each mode does one job. QR mode reads only the code (and follows its link); Card OCR
    // reads only the printed text on the card, even when the card also carries a QR code.
    if (state.scanMode === 'qr') {
      const qrRun = captureRun;
      try {
        await nextPaint();
        const qrText = await tryQrOnImage(blobOrFile);
        if (qrRun !== captureRun) return;
        if (qrText) {
          await handleDecodedText(qrText, 'qr');
          return;
        }
        hideLoader();
        setScanStatus('<strong>No QR code found in this photo.</strong> Hold the code flat and in focus, fill more of the frame with it, and try again. To read the printed card instead, tap <strong>Card</strong>.', 'warning');
        retryScan();
        showToast('No QR code found. Try again, or tap Card', true);
      } catch (err) {
        if (qrRun !== captureRun) return;
        hideLoader();
        setScanStatus(`QR scan failed: ${escapeHtml(err.message)}`, 'error');
        retryScan();
        showToast(err.message, true);
      }
      return;
    }

    const run = captureRun;
    try {

      const formData = new FormData();
      let prepared = null;
      if (window.LeadProScanPrep) {
        try {
          prepared = await window.LeadProScanPrep.prepareCardImage(blobOrFile);
        } catch {
          prepared = null; // the photo is still sent as taken
        }
      }
      if (run !== captureRun) return;
      const photo = prepared && prepared.resized ? prepared.resized : blobOrFile;
      formData.append('cardImage', photo, photo.type === 'image/jpeg' ? 'visiting-card.jpg' : 'visiting-card.png');
      if (prepared && prepared.blob) formData.append('cleanImage', prepared.blob, 'visiting-card-clean.png');
      const result = await api('/api/scan/ocr-image', {
        method: 'POST',
        body: formData,
      });
      if (run !== captureRun) return;

      state.scanMethodUsed = 'ocr';
      state.rawScanText = result.rawText || '';
      applyExtractedFields(result.fields || {}, 'ocr', result.rawText || '', {
        confidence: result.confidence,
        lowConfidence: result.lowConfidence,
        fieldSources: result.fieldSources,
      });

      const confNote = result.confidence ? ` (Confidence: ${Math.round(result.confidence)}%)` : '';
      const flagged = markFieldWarnings(result.fieldWarnings);
      if (result.lowConfidence || flagged) {
        const why = flagged ? ` ${flagged} field${flagged === 1 ? ' needs' : 's need'} a check against the card.` : '';
        setScanStatus(`<strong>Low-confidence OCR extraction${confNote}.</strong>${why} Please verify all fields carefully.`, 'warning');
      } else {
        setScanStatus(`<strong>OCR Extraction Complete${confNote}.</strong> Review & verify extracted details.`);
      }
      await finishScan(result.lowConfidence || flagged
        ? 'Some details were hard to read. Please check them.'
        : 'Details filled in. Please check them.');
    } catch (err) {
      if (run !== captureRun) return;
      hideLoader();
      setScanStatus(`The card could not be read: ${escapeHtml(err.message)}`, 'error');
      retryScan();
      showToast(err.message, true);
    }
  }

  async function handleDecodedText(rawText, method) {
    loader.fromCode = true;
    if (/^\s*(https?:\/\/|www\.)/i.test(rawText)) showLoader('globe', 'QR code scanned', 'Getting the details from the website in the code. This can take a few seconds.');
    else showLoader('qr', 'QR code scanned', 'Getting the details\u2026');
    const run = captureRun;
    let message = 'Details filled in. Please check them.';
    try {
      const result = await api('/api/scan/parse-text', {
        method: 'POST',
        body: JSON.stringify({ rawText, mode: method }),
      });
      if (run !== captureRun) return;
      state.rawScanText = rawText;
      applyExtractedFields(result.fields || {}, method, rawText, result); // also records how it was scanned
      markFieldWarnings(result.fieldWarnings);
      if (result.crawled) {
        setScanStatus(`<strong>QR URL Crawled (${escapeHtml(result.sourceType)}).</strong> Review extracted company details.`);
        message = 'Company details filled in from the website. Please check them.';
      } else if (result.crawlWarning) {
        setScanStatus(escapeHtml(result.crawlWarning), 'warning');
        message = 'QR code scanned. Please fill in the missing details.';
      } else {
        setScanStatus(`<strong>${escapeHtml((result.qrFormat || method).toUpperCase())} parsed.</strong> Please review and verify.`);
      }
      await finishScan(message);
    } catch (err) {
      if (run !== captureRun) return;
      hideLoader();
      setScanStatus(`The QR code could not be read: ${escapeHtml(err.message)}`, 'error');
      showToast(err.message, true);
    }
  }

  // A scan can hand back a field it read but should not be trusted with (a phone number that
  // lost a digit). Mark the box and say why, instead of filling it in silently.
  function markFieldWarnings(warnings) {
    document.querySelectorAll('.scan-field-warning').forEach((el) => el.remove());
    document.querySelectorAll('.review-field').forEach((el) => { el.style.borderColor = ''; });
    Object.entries(warnings || {}).forEach(([key, msg]) => {
      const field = TRACKED_FIELDS.find((f) => f.key === key);
      if (!field || !$(field.id)) return;
      const input = $(field.id);
      input.style.borderColor = 'var(--status-warning-border)';
      const note = document.createElement('div');
      note.className = 'scan-field-warning';
      note.setAttribute('role', 'alert');
      note.style.cssText = 'margin-top:4px; font-size:11.5px; color:var(--status-warning-text);';
      note.textContent = msg;
      input.insertAdjacentElement('afterend', note);
    });
    return Object.keys(warnings || {}).length;
  }

  function applyExtractedFields(fields, method, rawText = '', meta = {}) {
    const incomingMap = {
      contactName: fields.contactName || '',
      companyName: fields.companyName || '',
      mobile: fields.mobile || '',
      whatsappNumber: fields.whatsappNumber || fields.mobile || '',
      email: fields.email || '',
      designation: fields.designation || '',
      website: fields.website || '',
      address: foldAddressExtras(fields.address, [fields.city, fields.state, fields.country, fields.pincode]),
      city: fields.city || '',
      state: fields.state || '',
      country: fields.country || '',
      pincode: fields.pincode || '',
    };

    state.scanWebsite = incomingMap.website;
    TRACKED_FIELDS.forEach((f) => {
      const val = incomingMap[f.key] || '';
      $(f.id).value = val;
      if (val) {
        // Extracted data is explicitly tagged 'extracted', never silently 'verified'
        state.fieldSources[f.key] = 'extracted';
      } else {
        delete state.fieldSources[f.key];
      }
    });

    $('vSameAsMobile').checked = !incomingMap.whatsappNumber || incomingMap.whatsappNumber === incomingMap.mobile;

    if (rawText) {
      $('rawScanSummaryBox').classList.remove('hidden');
      $('rawScanSummaryTitle').textContent = meta.crawled
        ? `Extracted from URL (${meta.sourceType || 'url'})`
        : (meta.lowConfidence
          ? `Low-Confidence OCR Output (${Math.round(meta.confidence || 0)}%)`
          : `${(meta.qrFormat || method).toUpperCase()} Extracted Data`);
      $('rawScanSummaryText').textContent = meta.crawlWarning ? `${meta.crawlWarning}\nRaw: ${rawText}` : rawText;
    } else {
      $('rawScanSummaryBox').classList.add('hidden');
    }

    state.scanMethodUsed = method;
    renderAllProvenanceBadges();
    saveDraft();
  }

  $('fetchWebsiteBtn').addEventListener('click', async () => {
    const rawUrl = $('vWebsite').value.trim();
    if (!rawUrl) {
      showToast('Enter a website URL first', true);
      return;
    }
    const btn = $('fetchWebsiteBtn');
    btn.disabled = true;
    btn.textContent = 'Fetching...';
    try {
      const res = await api('/api/scan/parse-text', {
        method: 'POST',
        body: JSON.stringify({ rawText: rawUrl, mode: 'qr' }),
      });
      const f = res.fields || {};
      // Values left by an earlier scan are only a guess ('extracted'). When the salesperson fetches a
      // different site than the one that scan read, those guesses belong to someone else, so the
      // site's details replace them. What they typed or marked Verified is never overwritten, and
      // fetching the scanned card's own site only fills the gaps.
      const hostOf = (u) => {
        try { return new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`).hostname.replace(/^www\./, ''); } catch { return ''; }
      };
      const sameSiteAsScan = Boolean(state.scanWebsite) && hostOf(state.scanWebsite) === hostOf(f.website || rawUrl);
      const canReplace = (key, id) => !$(id).value.trim() || (!sameSiteAsScan && state.fieldSources[key] === 'extracted');
      const FIELD_LABELS = { companyName: 'company', contactName: 'name', mobile: 'phone', email: 'email', designation: 'designation', address: 'address' };
      const filled = [];
      const mapPairs = [
        ['vCompanyName', 'companyName', f.companyName],
        ['vContactName', 'contactName', f.contactName],
        ['vMobile', 'mobile', f.mobile],
        ['vEmail', 'email', f.email],
        ['vDesignation', 'designation', f.designation],
        ['vAddress', 'address', foldAddressExtras(f.address, [f.city, f.state, f.country, f.pincode])],
      ];
      mapPairs.forEach(([id, key, val]) => {
        if (val && canReplace(key, id) && $(id).value.trim() !== val) {
          $(id).value = val;
          state.fieldSources[key] = 'extracted';
          filled.push(FIELD_LABELS[key]);
        }
      });
      if ($('vSameAsMobile').checked && $('vMobile').value.trim() && (!$('vWhatsappNumber').value.trim() || filled.includes('phone'))) {
        $('vWhatsappNumber').value = $('vMobile').value.trim();
        state.fieldSources.whatsappNumber = state.fieldSources.mobile || 'extracted';
      }
      if (f.website) {
        $('vWebsite').value = f.website;
        state.fieldSources.website = state.fieldSources.website || 'extracted';
      }
      renderAllProvenanceBadges();
      saveDraft();
      if (res.crawlWarning) showToast(res.crawlWarning, true);
      else if (filled.length) showToast(`Filled ${filled.join(', ')} from the website (marked Extracted)`);
      else showToast('No new details found on that website', true);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Fetch Info';
    }
  });

  $('goToVisitorReviewBtn').addEventListener('click', () => goToStep(4));
  $('backToScanBtn').addEventListener('click', async () => {
    // "Scan instead": a scan replaces what was entered by hand, so ask first, then start clean.
    if (state.scanMethodUsed === 'manual' && hasNonEmptyDraftData()) {
      const answer = await window.LiscoUnsaved.ask({
        title: 'Discard these details?',
        text: 'To scan instead, the details and products you entered for this visitor will be cleared.',
        leave: 'Discard',
        keep: 'Stay',
      });
      if (answer !== true) return;
      clearDraft();
      setScanMode('ocr');
    }
    goToStep(3);
  });

  $('goToProductsBtn').addEventListener('click', () => {
    const errBox = $('reviewValidationAlert');
    errBox.classList.add('hidden');
    TRACKED_FIELDS.forEach((f) => $(f.id).removeAttribute('aria-invalid'));
    const errs = [];

    const name = $('vContactName').value.trim();
    const company = $('vCompanyName').value.trim();
    const mobile = $('vMobile').value.trim();
    const waNum = ($('vWhatsappNumber').value.trim() || mobile);
    const email = $('vEmail').value.trim();

    if (!name) errs.push('Contact Person Name is required.');
    if (!company) errs.push('Company Name is required.');
    const mobileIssue = phoneProblem(mobile);
    if (mobileIssue) errs.push(`Mobile Number: ${mobileIssue}`);
    // An empty WhatsApp box, or one copied from the mobile, is the mobile number already checked above.
    const waOwn = $('vWhatsappNumber').value.trim();
    const waIssue = waOwn && !($('vSameAsMobile').checked && waOwn === mobile) ? phoneProblem(waNum) : '';
    if (waIssue) errs.push(`WhatsApp Number: ${waIssue}`);
    if (email && !EMAIL_RE.test(email)) errs.push('Email format is invalid.');

    if (errs.length > 0) {
      errBox.textContent = errs.join(' ');
      errBox.classList.remove('hidden');
      showToast(errs[0], true);
      const wrong = [
        [!name, 'vContactName'], [!company, 'vCompanyName'], [mobileIssue, 'vMobile'],
        [waIssue, 'vWhatsappNumber'], [email && !EMAIL_RE.test(email), 'vEmail'],
      ].filter(([bad]) => bad).map(([, id]) => id);
      wrong.forEach((id) => $(id).setAttribute('aria-invalid', 'true'));
      $(wrong[0]).focus();
      return;
    }
    goToStep(5);
  });

  $('backToReviewBtn').addEventListener('click', () => goToStep(4));
  $('backToProductsBtn').addEventListener('click', () => goToStep(5));

  // SCREEN 5: Active Product Catalogue & Selection
  async function loadCatalog() {
    const [catData, prodData] = await Promise.all([
      api('/api/categories?activeOnly=true'),
      api('/api/products?activeOnly=true'),
    ]);
    state.categories = catData.categories || [];
    state.products = prodData.products || [];
    renderCategoryPills();
    renderProductList();
  }

  function renderCategoryPills() {
    const wrap = $('categoryPills');
    wrap.innerHTML = '';

    const allPill = document.createElement('button');
    allPill.type = 'button';
    allPill.className = `pwa-cat-pill ${state.selectedCategory === '' ? 'active' : ''}`;
    allPill.textContent = 'All Products';
    allPill.onclick = () => {
      state.selectedCategory = '';
      renderCategoryPills();
      renderProductList();
    };
    wrap.appendChild(allPill);

    state.categories.forEach((c) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `pwa-cat-pill ${String(state.selectedCategory) === String(c.id) ? 'active' : ''}`;
      btn.textContent = c.name;
      btn.onclick = () => {
        state.selectedCategory = String(c.id);
        renderCategoryPills();
        renderProductList();
      };
      wrap.appendChild(btn);
    });
  }

  $('productSearchInput').addEventListener('input', (e) => {
    state.searchQuery = e.target.value.trim().toLowerCase();
    renderProductList();
  });

  function renderProductList() {
    const container = $('productCatalogList');
    const filtered = state.products.filter((p) => {
      const catOk = !state.selectedCategory || String(p.category_id) === String(state.selectedCategory);
      const q = state.searchQuery;
      const searchOk = !q ||
        p.name.toLowerCase().includes(q) ||
        (p.sku || '').toLowerCase().includes(q) ||
        (p.category_name || '').toLowerCase().includes(q) ||
        (p.description || '').toLowerCase().includes(q);
      return catOk && searchOk;
    });

    if (filtered.length === 0) {
      container.innerHTML = '<div class="card"><div class="card-body" style="text-align:center; color:var(--text-muted); font-size:13px;">No matching active products found.</div></div>';
      updateSelectedSummary();
      return;
    }

    container.innerHTML = '';
    filtered.forEach((p) => {
      const sel = state.selectedProducts.get(p.id);
      const card = document.createElement('div');
      card.className = `pwa-prod-card ${sel ? 'selected' : ''}`;
      const priceText = Number(p.unit_price || 0) > 0
        ? `₹${Number(p.unit_price).toLocaleString()} / ${escapeHtml(p.unit_label || 'Unit')}`
        : escapeHtml(p.unit_label || 'Unit');

      card.innerHTML = `
        <img src="${safeImgUrl(p.image_url)}" class="pwa-prod-thumb" alt="${escapeHtml(p.name)}" />
        <div class="prod-pick">
          <b class="clamp-2">${escapeHtml(p.name)}</b>
          <span class="prod-price">${priceText}</span>
          <small>${escapeHtml(p.category_name || 'General')} &bull; ${escapeHtml(p.sku)}</small>
        </div>
        <button type="button" class="btn btn-sm ${sel ? 'btn-primary' : 'btn-secondary'} toggle-prod-btn" aria-pressed="${sel ? 'true' : 'false'}" aria-label="${sel ? 'Remove' : 'Add'} ${escapeHtml(p.name)}">
          ${sel ? 'Added' : 'Add'}
        </button>
        ${sel ? `
          <div class="prod-extra">
            <button type="button" class="rep-qty-btn qty-dec" aria-label="Decrease quantity">&minus;</button>
            <input type="number" inputmode="numeric" min="1" value="${sel.quantity}" class="form-control qty-input" aria-label="Quantity" />
            <button type="button" class="rep-qty-btn qty-inc" aria-label="Increase quantity">+</button>
            <input type="text" placeholder="Note, e.g. size or colour" value="${escapeHtml(sel.requirement_notes)}" class="form-control req-input" aria-label="Note for this product" />
          </div>
        ` : ''}
      `;

      // Tapping the picture or name adds the product too; only the button takes it off again.
      card.querySelectorAll('.prod-pick, .pwa-prod-thumb').forEach((el) => el.addEventListener('click', () => {
        if (!state.selectedProducts.has(p.id)) card.querySelector('.toggle-prod-btn').click();
      }));
      card.querySelector('.toggle-prod-btn').addEventListener('click', () => {
        if (state.selectedProducts.has(p.id)) {
          state.selectedProducts.delete(p.id);
        } else {
          state.selectedProducts.set(p.id, { product: p, quantity: 1, requirement_notes: '' });
        }
        renderProductList();
        saveDraft();
      });

      if (sel) {
        card.querySelector('.qty-dec').addEventListener('click', () => {
          sel.quantity = Math.max(1, sel.quantity - 1);
          renderProductList();
          saveDraft();
        });
        card.querySelector('.qty-inc').addEventListener('click', () => {
          sel.quantity += 1;
          renderProductList();
          saveDraft();
        });
        card.querySelector('.qty-input').addEventListener('change', (e) => {
          sel.quantity = Math.max(1, Math.floor(Number(e.target.value) || 1));
          e.target.value = sel.quantity;
          updateSelectedSummary();
          saveDraft();
        });
        card.querySelector('.req-input').addEventListener('input', (e) => {
          sel.requirement_notes = e.target.value;
          saveDraft();
        });
      }

      container.appendChild(card);
    });

    updateSelectedSummary();
  }

  function updateSelectedSummary() {
    const items = Array.from(state.selectedProducts.values());
    const totalQty = items.reduce((sum, i) => sum + Number(i.quantity || 1), 0);
    if (items.length === 0) {
      $('selectedProductsSummary').innerHTML = '<span>Add at least one product</span>';
    } else {
      $('selectedProductsSummary').innerHTML = `
        <span><strong id="selectedCountBadge">${items.length}</strong> product${items.length === 1 ? '' : 's'} selected</span>
        <span>${totalQty} unit${totalQty === 1 ? '' : 's'}</span>
      `;
    }
  }

  $('goToConfirmBtn').addEventListener('click', () => {
    if (state.selectedProducts.size === 0) {
      showToast('Select at least one active product to continue', true);
      return;
    }
    goToStep(6);
  });

  // SCREEN 6: Final Review & Idempotent Submission
  function renderSummary() {
    const ex = getSelectedExhibition();
    const waNum = $('vWhatsappNumber').value.trim() || $('vMobile').value.trim();
    const locParts = [$('vAddress').value.trim()].filter(Boolean);

    let verifiedCount = 0;
    let extractedCount = 0;
    let manualCount = 0;
    TRACKED_FIELDS.forEach((f) => {
      if (!$(f.id).value.trim()) return;
      const src = state.fieldSources[f.key] || 'manual';
      if (src === 'verified') verifiedCount += 1;
      else if (src === 'extracted') extractedCount += 1;
      else manualCount += 1;
    });

    $('summaryProvenanceBadge').textContent = `${verifiedCount} Verified • ${extractedCount} Extracted • ${manualCount} Manual`;

    $('summaryProvenanceBadge').classList.toggle('hidden', !verifiedCount && !extractedCount);

    $('summaryVisitorBox').innerHTML = `
      <div><strong>${escapeHtml($('vContactName').value.trim())}</strong>${$('vDesignation').value.trim() ? ` &bull; ${escapeHtml($('vDesignation').value.trim())}` : ''}</div>
      <div style="font-weight:700; color:var(--brand-600); margin-top:2px;">${escapeHtml($('vCompanyName').value.trim())}</div>
      <div style="margin-top:6px;">Mobile: <strong>${escapeHtml($('vMobile').value.trim())}</strong></div>
      <div>WhatsApp: <strong>${escapeHtml(waNum)}</strong></div>
      ${$('vEmail').value.trim() ? `<div>Email: ${escapeHtml($('vEmail').value.trim())}</div>` : ''}
      ${$('vWebsite').value.trim() ? `<div>Website: ${escapeHtml($('vWebsite').value.trim())}</div>` : ''}
      ${locParts.length ? `<div style="margin-top:4px; color:var(--text-secondary);">Address: ${escapeHtml(locParts.join(', '))}</div>` : ''}
      ${$('vNotes').value.trim() ? `<div style="margin-top:4px; color:var(--text-muted);">Notes: ${escapeHtml($('vNotes').value.trim())}</div>` : ''}
    `;

    const prodItems = Array.from(state.selectedProducts.values());
    $('summaryProductsBox').innerHTML = prodItems
      .map((item) => `
        <div style="padding:6px 0; border-bottom:1px solid var(--border-subtle); display:flex; justify-content:space-between; gap:10px;">
          <div>
            <strong>${escapeHtml(item.product.name)}</strong>
            <div style="font-size:11.5px; color:var(--text-muted);">SKU: ${escapeHtml(item.product.sku)}</div>
            ${item.requirement_notes ? `<div style="font-size:12px; color:var(--text-secondary);">Note: ${escapeHtml(item.requirement_notes)}</div>` : ''}
          </div>
          <span class="badge badge-gray">Qty: ${item.quantity}</span>
        </div>
      `)
      .join('');

    $('summaryMetaBox').innerHTML = `
      <div>Exhibition: <strong>${escapeHtml(ex ? ex.name : 'None selected')}</strong></div>
      <div>Welcome message: <strong>${$('vWhatsappConsent').checked ? 'Yes, visitor agreed' : 'No'}</strong></div>
    `;
  }

  $('submitEnquiryBtn').addEventListener('click', async () => {
    if (state.isSubmitting) return;
    const btn = $('submitEnquiryBtn');
    state.isSubmitting = true;
    btn.disabled = true;
    btn.textContent = 'Saving...';

    if (!state.pendingIdempotencyKey) {
      state.pendingIdempotencyKey = generateIdempotencyKey();
    }

    const buildPayload = (confirmDuplicate = false) => ({
      exhibition_id: Number($('activeExhibitionSelect').value) || null,
      company_name: $('vCompanyName').value.trim(),
      contact_name: $('vContactName').value.trim(),
      mobile: $('vMobile').value.trim(),
      whatsapp_number: ($('vWhatsappNumber').value.trim() || $('vMobile').value.trim()),
      email: $('vEmail').value.trim(),
      designation: $('vDesignation').value.trim(),
      website: $('vWebsite').value.trim(),
      address: $('vAddress').value.trim(),
      city: '',
      state: '',
      country: '',
      pincode: '',
      notes: $('vNotes').value.trim(),
      scan_method: state.scanMethodUsed,
      raw_scan_text: state.rawScanText,
      field_sources: state.fieldSources,
      whatsapp_consent: $('vWhatsappConsent').checked,
      idempotency_key: state.pendingIdempotencyKey,
      confirm_duplicate: confirmDuplicate,
      products: Array.from(state.selectedProducts.values()).map((item) => ({
        product_id: item.product.id,
        quantity: item.quantity,
        requirement_notes: item.requirement_notes,
      })),
    });

    try {
      let res;
      try {
        res = await api('/api/enquiries', {
          method: 'POST',
          body: JSON.stringify(buildPayload(false)),
        });
      } catch (err) {
        if (err.status === 409 && err.data?.requiresConfirmation) {
          const ok = window.confirm(`${err.message}\n\nRegister as a new separate enquiry anyway?`);
          if (!ok) return;
          state.pendingIdempotencyKey = generateIdempotencyKey();
          res = await api('/api/enquiries', {
            method: 'POST',
            body: JSON.stringify(buildPayload(true)),
          });
        } else {
          throw err;
        }
      }

      clearDraft();
      $('createdEnquiryCode').textContent = res.enquiry.enquiry_code;
      $('createdEnquiryMeta').textContent = `Exhibition: ${res.enquiry.exhibition_name} • Captured by ${res.enquiry.salesperson_name}`;

      renderWelcomeResult(res.enquiry, res.welcome || res.enquiry.welcome);
      watchWelcome(res.enquiry.id);

      await loadMyEnquiries();
      goToStep(7);
      showToast(`Enquiry ${res.enquiry.enquiry_code} saved`);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      state.isSubmitting = false;
      btn.disabled = false;
      btn.textContent = 'Save enquiry';
    }
  });

  $('newEnquiryBtn').addEventListener('click', () => newEnquiry());

  $('viewMyEnquiriesAfterBtn').addEventListener('click', () => {
    clearDraft();
    switchTab('history');
  });

  // SCREEN 7: My Enquiries (Search, Filters, Isolation & Detail Inspection)
  let inFlightMyEnquiries = null;
  async function loadMyEnquiries() {
    if (inFlightMyEnquiries) return inFlightMyEnquiries;
    inFlightMyEnquiries = (async () => {
      try {
        const data = await api('/api/enquiries?limit=100');
        state.myEnquiries = data.enquiries || [];
        state.myTotal = Number(data.pagination?.total) || state.myEnquiries.length;
        $('homeTodayCount').textContent = state.myEnquiries.filter((e) => isToday(e.created_at)).length;
        $('homeTotalCount').textContent = state.myTotal;
        renderHomeRecentList();
        renderMyEnquiriesList();
      } catch {
        // Silent background refresh
      } finally {
        inFlightMyEnquiries = null;
      }
    })();
    return inFlightMyEnquiries;
  }

  function renderHomeRecentList() {
    const wrap = $('homeRecentList');
    const recent = state.myEnquiries.slice(0, 3);
    if (recent.length === 0) {
      wrap.innerHTML = '<div class="app-rows-empty">No visitors yet. Scan the first card to begin.</div>';
      return;
    }
    wrap.innerHTML = recent
      .map((e) => `
        <div class="app-row">
          <button type="button" class="app-row-main" data-open-enq="${e.id}" data-enq-code="${escapeHtml(e.enquiry_code)}">
            <b class="clamp-2">${escapeHtml(e.contact_name)}</b>
            <small class="clamp-2">${escapeHtml(e.company_name)} &bull; ${escapeHtml(fmtWhen(e.created_at))}</small>
          </button>
          <a class="round-btn" href="${escapeHtml(telHref(e.mobile))}" aria-label="Call ${escapeHtml(e.contact_name)}">${icon('phone')}</a>
        </div>
      `)
      .join('');
  }

  $('homeRecentList').addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-open-enq]');
    if (btn) openMyEnquiryDetail(Number(btn.dataset.openEnq), btn.dataset.enqCode);
  });

  // Chats: the built-in WhatsApp + email inbox, showing only this salesperson's visitors.
  const chatsUi = { mounted: false, bound: false };

  function setBadge(id, n) {
    const el = $(id);
    if (!el) return;
    el.textContent = n > 99 ? '99+' : String(n || 0);
    el.classList.toggle('hidden', !n);
  }

  function startChats() {
    window.LiscoInbox.init({
      token: () => state.token,
      toast: (msg, isError) => showToast(msg, isError),
      user: state.user,
      onNewDocument: (enquiryId) => window.LiscoDocs.openComposer({ type: 'quotation', enquiryId: Number(enquiryId) }),
    });
    if (!chatsUi.bound) {
      chatsUi.bound = true;
      window.LiscoInbox.live.on((sum) => {
        setBadge('navChatsBadge', sum.unread || 0);
        $('homeUnreadCount').textContent = sum.unread || 0;
        setBadge('notifBadge', sum.notifications || 0);
      });
      window.LiscoInbox.live.onEvent((ev) => {
        if (ev.type === 'notification' && state.activeTab === 'notifications') loadAppNotifications();
      });
    }
    window.LiscoInbox.live.connect();
    $('notifBtn').classList.remove('hidden');
  }

  // The Chats tab sits exactly between the header and the bottom bar, so it needs their real heights.
  function syncChromeSizes() {
    const head = document.querySelector('.pwa-header');
    const nav = $('bottomNav');
    const root = document.documentElement.style;
    if (head) root.setProperty('--app-head-h', `${head.offsetHeight}px`);
    if (nav && !nav.classList.contains('hidden')) root.setProperty('--app-nav-h', `${nav.offsetHeight}px`);
  }
  window.addEventListener('resize', syncChromeSizes);
  if (window.ResizeObserver) {
    const ro = new ResizeObserver(syncChromeSizes);
    document.addEventListener('DOMContentLoaded', () => { const h = document.querySelector('.pwa-header'); if (h) ro.observe(h); if ($('bottomNav')) ro.observe($('bottomNav')); });
    if (document.readyState !== 'loading') { const h = document.querySelector('.pwa-header'); if (h) ro.observe(h); if ($('bottomNav')) ro.observe($('bottomNav')); }
  }

  function mountChats() {
    if (chatsUi.mounted) return;
    window.LiscoInbox.mount($('chatsMount'), {
      mode: 'app', onOpenFromNotification: openChat,
      onCurrentChange: (id) => { if (state.activeTab === 'chats') setAppUrl(tabPath('chats', id), id ? 'push' : 'replace'); },
    });
    chatsUi.mounted = true;
  }

  function openChat(id) {
    // The chat takes over the details sheet's history entry, so Back returns to the list.
    if (sheetOpen()) {
      $('spDetailModalBackdrop').classList.remove('open');
      if (window.history.state?.sheet) setAppUrl(tabPath('chats'), 'replace');
    }
    switchTab('chats');
    window.LiscoInbox.open(Number(id));
  }

  function loadAppNotifications() {
    return window.LiscoInbox.renderNotifications($('notifMount'), { onOpen: openChat });
  }

  async function openEnquiryChat(enquiryId, channel) {
    try {
      openChat(await window.LiscoInbox.conversationForEnquiry(Number(enquiryId), channel));
    } catch (err) {
      showToast(err.message, true);
    }
  }

  // Welcome status of an enquiry on WhatsApp and email.
  const WELCOME_LABEL = {
    sent: ['sent', 'badge-green'], delivered: ['delivered', 'badge-green'], read: ['read', 'badge-green'],
    failed: ['failed', 'badge-soft-red'], pending: ['sending', 'badge-amber'],
  };
  function welcomeOf(e) {
    return e?.welcome || { whatsapp: { status: e?.wa_status }, email: { status: e?.email_status } };
  }
  function welcomeBadge(short, st) {
    const [label, cls] = WELCOME_LABEL[st?.status] || ['not sent', 'badge-gray'];
    return `<span class="badge ${cls}" style="white-space:nowrap;">${short} ${label}</span>`;
  }
  function welcomeBadges(e) {
    const w = welcomeOf(e);
    return `${welcomeBadge('WhatsApp', w.whatsapp)}${e?.email ? welcomeBadge('Email', w.email) : ''}`;
  }
  function welcomeGroup(e) {
    const w = welcomeOf(e);
    const st = [w.whatsapp?.status, e?.email ? w.email?.status : null].filter(Boolean);
    if (st.includes('failed')) return 'failed';
    if (st.some((x) => ['sent', 'delivered', 'read'].includes(x))) return 'sent';
    return 'waiting';
  }

  function welcomeLine(channel, label, contact, st, consent) {
    const status = (contact && st?.status) || 'not_sent';
    let text;
    if (!contact) text = `No ${channel === 'email' ? 'email address' : 'number'}, so nothing was sent.`;
    else if (status === 'pending') text = consent ? 'Sending…' : 'Not sent: no consent.';
    else if (['sent', 'delivered', 'read'].includes(status)) text = `Sent to ${contact}. Replies appear in Chats.`;
    else text = st?.error || 'Not sent.';
    const [badgeLabel, cls] = WELCOME_LABEL[status] || ['not sent', 'badge-gray'];
    return `
      <div style="display:flex; justify-content:space-between; gap:10px; align-items:center; padding:8px 0; border-bottom:1px solid var(--border-subtle);">
        <div style="min-width:0;">
          <div style="font-size:13px; font-weight:600;">${label} <span class="badge ${cls}">${badgeLabel}</span></div>
          <div style="font-size:12px; color:${status === 'failed' ? '#B42318' : 'var(--text-muted)'}; overflow-wrap:anywhere;">${escapeHtml(text)}</div>
        </div>
        ${contact ? `<button type="button" class="btn btn-secondary btn-sm welcome-chat-btn" data-channel="${channel}">Open chat</button>` : ''}
      </div>`;
  }

  function renderWelcomeResult(enquiry, w) {
    w = w || welcomeOf(enquiry);
    const consent = Number(enquiry?.whatsapp_consent ?? 1) === 1;
    const box = $('welcomeResult');
    box.innerHTML = welcomeLine('whatsapp', 'WhatsApp', enquiry.whatsapp_number || enquiry.mobile, w.whatsapp, consent)
      + welcomeLine('email', 'Email', enquiry.email, w.email, consent);
    box.querySelectorAll('.welcome-chat-btn').forEach((b) => b.addEventListener('click', () => openEnquiryChat(enquiry.id, b.dataset.channel)));
  }

  // The welcome goes out in the background; check back so the card shows the result.
  function watchWelcome(enquiryId) {
    [2500, 7000, 15000].forEach((ms) => setTimeout(async () => {
      if ($('stepSuccessPane').classList.contains('hidden')) return;
      try {
        const res = await api(`/api/enquiries/${enquiryId}`);
        if (res.enquiry) renderWelcomeResult(res.enquiry, res.enquiry.welcome);
      } catch { /* offline: keep what we have */ }
    }, ms));
  }

  function renderMyEnquiriesList() {
    const q = $('historySearchInput').value.trim().toLowerCase();
    const exId = $('historyExhibitionFilter').value;
    const welcomeFilter = $('historyWelcomeFilter').value;
    $('historyClearFiltersBtn').classList.toggle('hidden', !(q || exId || welcomeFilter || state.historyTodayOnly));

    const filtered = state.myEnquiries.filter((e) => {
      if (exId && String(e.exhibition_id) !== String(exId)) return false;
      if (welcomeFilter && welcomeGroup(e) !== welcomeFilter) return false;
      if (state.historyTodayOnly && !isToday(e.created_at)) return false;
      if (q) {
        const hay = `${e.enquiry_code} ${e.company_name} ${e.contact_name} ${e.mobile} ${e.email}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const loaded = state.myEnquiries.length;
    const pool = state.myTotal > loaded ? `the latest ${loaded} (${state.myTotal} in total)` : String(loaded);
    $('historyCountLabel').textContent = filtered.length === loaded && state.myTotal <= loaded
      ? `${loaded} enquir${loaded === 1 ? 'y' : 'ies'}`
      : `${filtered.length} of ${pool}`;
    const list = $('myEnquiriesList');

    if (filtered.length === 0) {
      list.innerHTML = '<div class="card"><div class="card-body" style="text-align:center; color:var(--text-muted); font-size:13px;">No matching enquiries found.</div></div>';
      return;
    }

    list.innerHTML = '';
    filtered.forEach((e) => {
      const card = document.createElement('article');
      card.className = 'card enq-card';
      const products = (e.products || []).map((p) => `${escapeHtml(p.product_name)} (${p.quantity})`).join(', ');
      card.innerHTML = `
        <button type="button" class="enq-open inspect-my-enq-btn" data-enq-id="${e.id}" data-enq-code="${escapeHtml(e.enquiry_code)}">
          <span class="enq-top"><b class="clamp-2">${escapeHtml(e.contact_name)}</b><time>${escapeHtml(fmtWhen(e.created_at))}</time></span>
          <span class="clamp-2">${escapeHtml(e.company_name)}</span>
          <span class="enq-sub clamp-2">${escapeHtml(e.enquiry_code)} &bull; ${escapeHtml(e.exhibition_name)}</span>
          ${products ? `<span class="enq-products clamp-2">${products}</span>` : ''}
          <span class="enq-tags">${welcomeBadges(e)}</span>
        </button>
        ${quickActionsHtml(e)}
      `;
      list.appendChild(card);
    });
  }

  // Call, chat and quote without opening the enquiry first.
  function quickActionsHtml(e, extraClass = '') {
    const who = escapeHtml(e.contact_name);
    return `
      <div class="quick-actions ${extraClass}">
        <a href="${escapeHtml(telHref(e.mobile))}" aria-label="Call ${who}">${icon('phone')}Call</a>
        <button type="button" class="sp-chat-btn" data-channel="whatsapp" data-enq-id="${e.id}" aria-label="WhatsApp ${who}">${icon('whatsapp')}WhatsApp</button>
        ${extraClass && e.email ? `<button type="button" class="sp-chat-btn" data-channel="email" data-enq-id="${e.id}" aria-label="Email ${who}">${icon('mail')}Email</button>` : ''}
        ${extraClass ? '' : `<button type="button" class="enq-quote-btn" data-enq-id="${e.id}" aria-label="Quotation for ${who}">${icon('file')}Quote</button>`}
      </div>`;
  }

  $('myEnquiriesList').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-enq-id]');
    if (!btn) return;
    const id = Number(btn.dataset.enqId);
    if (btn.matches('.sp-chat-btn')) openEnquiryChat(id, btn.dataset.channel);
    else if (btn.matches('.enq-quote-btn')) window.LiscoDocs.openComposer({ type: 'quotation', enquiryId: id });
    else openMyEnquiryDetail(id, btn.dataset.enqCode);
  });

  const EDITABLE_ENQUIRY_FIELDS = [
    { key: 'contact_name', label: 'Contact Person Name', type: 'text', required: true, placeholder: 'e.g. Rajesh Verma' },
    { key: 'company_name', label: 'Company Name', type: 'text', required: true, placeholder: 'e.g. Precision Controls Pvt Ltd' },
    { key: 'mobile', label: 'Mobile Number', type: 'tel', required: true, placeholder: '+91 98XXXXXXXX' },
    { key: 'whatsapp_number', label: 'WhatsApp Number', type: 'tel', placeholder: 'Defaults to mobile' },
    { key: 'email', label: 'Email Address', type: 'email', placeholder: 'visitor@company.com' },
    { key: 'designation', label: 'Designation', type: 'text', placeholder: 'e.g. Plant Director' },
    { key: 'website', label: 'Website URL', type: 'text', placeholder: 'https://company.com' },
    { key: 'address', label: 'Address', type: 'text', placeholder: 'Street, area' },
    { key: 'notes', label: 'Notes', type: 'textarea', placeholder: 'Anything the next person should know' },
  ];

  function enquiryDetailHtml(en) {
    const loc = [en.address, en.city, en.state, en.country, en.pincode].filter(Boolean).join(', ');
    const site = String(en.website || '').trim();
    const siteUrl = site && (/^https?:\/\//i.test(site) ? site : `https://${site}`);
    const wa = en.whatsapp_number || en.mobile;
    const row = (label, html) => `<div><dt>${label}</dt><dd>${html}</dd></div>`;
    return `
      <div class="detail-who">
        <b>${escapeHtml(en.contact_name)}</b>
        <span>${escapeHtml([en.designation, en.company_name].filter(Boolean).join(', '))}</span>
      </div>
      ${quickActionsHtml(en, 'detail-actions')}
      <div class="enq-tags">${welcomeBadges(en)}</div>
      <div class="detail-head"><h4>Details</h4><button type="button" class="btn btn-ghost" id="editMyEnqBtn">Edit details</button></div>
      <dl class="detail-list">
        ${row('Mobile', `<a href="${escapeHtml(telHref(en.mobile))}">${escapeHtml(en.mobile)}</a>`)}
        ${wa !== en.mobile ? row('WhatsApp', escapeHtml(wa)) : ''}
        ${en.email ? row('Email', escapeHtml(en.email)) : ''}
        ${site ? row('Website', `<a href="${escapeHtml(siteUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(site)}</a>`) : ''}
        ${loc ? row('Address', `<a href="https://www.google.com/maps/search/?api=1&amp;query=${encodeURIComponent(loc)}" target="_blank" rel="noopener noreferrer">${escapeHtml(loc)}</a>`) : ''}
        ${en.notes ? row('Notes', escapeHtml(en.notes)) : ''}
      </dl>
      <div class="detail-head"><h4>Products</h4><button type="button" class="btn btn-ghost" id="editMyEnqProductsBtn">Edit products</button></div>
      ${(en.products || []).map((p) => `<div class="detail-line"><b>${escapeHtml(p.product_name)}</b><span>&times; ${p.quantity}</span></div>`).join('')}
    `;
  }

  // Breadcrumb on the details sheet: the screen it was opened from, the enquiry, then what is being
  // edited. Every step but the last can be tapped to go back to it.
  function setDetailCrumbs(code, editing, backToEnquiry) {
    const from = state.activeTab === 'home' ? 'Home' : 'Enquiries';
    $('spDetailModalTitle').innerHTML = `<ol class="${editing ? 'is-deep' : ''}">
      <li><button type="button" data-crumb-root aria-label="${from}"><span>${from}</span></button></li>
      ${editing
        ? `<li><button type="button" data-crumb-enquiry data-guard-close>${escapeHtml(code)}</button></li><li aria-current="page">Edit<span>&nbsp;${editing}</span></li>`
        : `<li aria-current="page">${escapeHtml(code)}</li>`}
    </ol>`;
    $('spDetailModalTitle').querySelector('[data-crumb-root]').addEventListener('click', closeDetailSheet);
    if (editing) $('spDetailModalTitle').querySelector('[data-crumb-enquiry]').addEventListener('click', backToEnquiry);
  }

  function renderMyEnquiryDetail(en) {
    setDetailCrumbs(en.enquiry_code);
    const body = $('spDetailModalBody');
    body.innerHTML = `${enquiryDetailHtml(en)}
      <div class="detail-head"><h4>Quotes &amp; invoices</h4></div>
      <div id="spDocsPanel"></div>`;
    body.querySelector('#editMyEnqBtn').addEventListener('click', () => renderMyEnquiryEditForm(en));
    body.querySelector('#editMyEnqProductsBtn').addEventListener('click', () => renderMyEnquiryProductsForm(en));
    body.querySelectorAll('.sp-chat-btn').forEach((b) => b.addEventListener('click', () => openEnquiryChat(en.id, b.dataset.channel)));
    window.LiscoDocs.renderEnquiryPanel(body.querySelector('#spDocsPanel'), Number(en.id));
  }

  function renderMyEnquiryEditForm(en) {
    setDetailCrumbs(en.enquiry_code, 'details', () => renderMyEnquiryDetail(en));
    const body = $('spDetailModalBody');
    body.innerHTML = `
      <form id="editEnqForm" novalidate>
        <div id="editEnqError" class="hidden" role="alert" style="margin-bottom:12px; padding:10px 12px; border-radius:var(--radius-sm); background:var(--status-danger-bg); color:var(--status-danger-text); border:1px solid var(--status-danger-border); font-size:12.5px;"></div>
        ${EDITABLE_ENQUIRY_FIELDS.map((f) => `
          <div class="form-group">
            <label class="form-label" for="ed_${f.key}">${f.label}${f.required ? ' <span class="req">*</span>' : ''}</label>
            ${f.type === 'textarea'
              ? `<textarea id="ed_${f.key}" class="form-control" rows="3" placeholder="${f.placeholder || ''}">${escapeHtml(en[f.key] || '')}</textarea>`
              : `<input type="${f.type}" id="ed_${f.key}" class="form-control" placeholder="${f.placeholder || ''}" value="${escapeHtml(en[f.key] || '')}" />`}
            <div class="field-error hidden" id="err_${f.key}" style="font-size:11.5px; color:var(--status-danger-text); margin-top:3px;"></div>
          </div>`).join('')}
        <div class="sheet-save">
          <button type="submit" class="btn btn-primary" id="saveEnqEditsBtn">Save changes</button>
          <button type="button" class="btn btn-secondary" id="cancelEnqEditsBtn" data-guard-close>Cancel</button>
        </div>
      </form>`;
    $('cancelEnqEditsBtn').addEventListener('click', () => renderMyEnquiryDetail(en));
    $('editEnqForm').addEventListener('submit', (ev) => {
      ev.preventDefault();
      saveEnquiryEdits(en);
    });
  }

  async function saveEnquiryEdits(en) {
    const payload = {};
    let firstInvalid = null;
    EDITABLE_ENQUIRY_FIELDS.forEach((f) => {
      const input = $(`ed_${f.key}`);
      const errEl = $(`err_${f.key}`);
      const val = input.value.trim();
      errEl.classList.add('hidden');
      input.removeAttribute('aria-invalid');
      let msg = '';
      if (f.required && !val) {
        msg = `${f.label} is required`;
      } else if (f.key === 'email' && val && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(val)) {
        msg = 'Enter a valid email address';
      } else if ((f.key === 'mobile' || f.key === 'whatsapp_number') && val) {
        const digits = val.replace(/\D/g, '');
        if (/\p{L}/u.test(val)) msg = 'Letters are not allowed in a phone number';
        else if (digits.length < 7 || digits.length > 15) msg = 'Enter 7 to 15 digits';
      }
      if (msg) {
        errEl.textContent = msg;
        errEl.classList.remove('hidden');
        input.setAttribute('aria-invalid', 'true');
        if (!firstInvalid) firstInvalid = input;
      }
      payload[f.key] = val;
    });
    if (firstInvalid) {
      firstInvalid.focus();
      return;
    }

    const btn = $('saveEnqEditsBtn');
    btn.disabled = true;
    btn.textContent = 'Saving...';
    try {
      const { enquiry: updated } = await api(`/api/enquiries/${en.id}`, { method: 'PUT', body: JSON.stringify(payload) });
      const idx = state.myEnquiries.findIndex((x) => x.id === en.id);
      if (idx >= 0) state.myEnquiries[idx] = { ...state.myEnquiries[idx], ...updated };
      renderMyEnquiriesList();
      renderMyEnquiryDetail(updated);
      showToast('Enquiry updated');
    } catch (err) {
      const box = $('editEnqError');
      if (box) {
        box.textContent = err.message;
        box.classList.remove('hidden');
      }
      showToast(err.message, true);
      btn.disabled = false;
      btn.textContent = 'Save changes';
    }
  }

  function repProductLinesHtml(lines) {
    const chosen = new Set(lines.map((l) => Number(l.product_id)));
    const options = (state.products || [])
      .filter((p) => p.is_active !== false && !chosen.has(Number(p.id)))
      .map((p) => `<option value="${p.id}">${escapeHtml(p.name)}${p.sku ? ` (${escapeHtml(p.sku)})` : ''}</option>`)
      .join('');
    return `
      <form id="repProdForm" novalidate>
        <div id="repProdError" class="hidden" role="alert" style="margin-bottom:10px; padding:9px 11px; border-radius:var(--radius-sm); background:var(--status-danger-bg); color:var(--status-danger-text); border:1px solid var(--status-danger-border); font-size:12.5px;"></div>
        <div id="repProdLines">
          ${lines.length ? lines.map((l, i) => `
            <div class="rep-prod-line" data-idx="${i}">
              <div class="rep-prod-name">${escapeHtml(l.product_name)}</div>
              <div class="rep-prod-meta">${escapeHtml(l.sku || '')} &middot; &#8377;${Number(l.unit_price || 0).toLocaleString()} / ${escapeHtml(l.unit_label || 'Unit')}</div>
              <div class="rep-prod-controls">
                <button type="button" class="rep-qty-btn rep-qty-minus" data-idx="${i}" aria-label="Decrease quantity for ${escapeHtml(l.product_name)}">&minus;</button>
                <input type="number" class="form-control rep-prod-qty" data-idx="${i}" min="1" max="100000" step="1" value="${Number(l.quantity)}" aria-label="Quantity for ${escapeHtml(l.product_name)}" />
                <button type="button" class="rep-qty-btn rep-qty-plus" data-idx="${i}" aria-label="Increase quantity for ${escapeHtml(l.product_name)}">+</button>
                <button type="button" class="btn btn-outline btn-sm rep-prod-remove" data-idx="${i}">Remove</button>
              </div>
            </div>`).join('') : '<div style="font-size:12.5px; color:var(--text-muted);">No products on this enquiry yet.</div>'}
        </div>
        <div class="rep-prod-add" data-save-ignore>
          <select id="repProdAddSelect" class="form-control" aria-label="Product to add">${options || '<option value="">No more products available</option>'}</select>
          <input type="number" id="repProdAddQty" class="form-control" min="1" max="100000" step="1" value="1" aria-label="Quantity to add" />
          <button type="button" class="btn btn-secondary btn-sm" id="repProdAddBtn">Add</button>
        </div>
        <div class="prod-total" id="repProdTotal"></div>
        <div class="sheet-save">
          <button type="submit" class="btn btn-primary" id="saveRepProdBtn">Save products</button>
          <button type="button" class="btn btn-secondary" id="cancelRepProdBtn" data-guard-close>Cancel</button>
        </div>
      </form>`;
  }

  function repProductTotals(lines) {
    const qty = lines.reduce((sum, l) => sum + Number(l.quantity || 0), 0);
    const value = lines.reduce((sum, l) => sum + Number(l.unit_price || 0) * Number(l.quantity || 0), 0);
    return `${lines.length} product${lines.length === 1 ? '' : 's'} &middot; ${qty} units &middot; &#8377;${value.toLocaleString()} catalog value`;
  }

  function renderMyEnquiryProductsForm(en) {
    setDetailCrumbs(en.enquiry_code, 'products', () => renderMyEnquiryDetail(en));
    const body = $('spDetailModalBody');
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
      body.innerHTML = repProductLinesHtml(lines);
      $('repProdTotal').innerHTML = repProductTotals(lines);
      window.LiscoSaveState?.ready($('repProdForm'), linesKey() !== startKey);

      const clampQty = (idx, value) => {
        const line = lines[idx];
        if (!line) return;
        const v = Math.round(Number(value));
        line.quantity = Number.isFinite(v) && v >= 1 ? Math.min(v, 100000) : 1;
        const input = body.querySelector(`.rep-prod-qty[data-idx="${idx}"]`);
        if (input) input.value = line.quantity;
        $('repProdTotal').innerHTML = repProductTotals(lines);
      };

      body.querySelectorAll('.rep-qty-minus').forEach((b) => b.addEventListener('click', () => {
        const i = Number(b.dataset.idx);
        clampQty(i, Number(lines[i].quantity) - 1);
      }));
      body.querySelectorAll('.rep-qty-plus').forEach((b) => b.addEventListener('click', () => {
        const i = Number(b.dataset.idx);
        clampQty(i, Number(lines[i].quantity) + 1);
      }));
      body.querySelectorAll('.rep-prod-qty').forEach((inp) => inp.addEventListener('input', () => {
        const i = Number(inp.dataset.idx);
        const v = Number(inp.value);
        if (Number.isInteger(v) && v >= 1 && v <= 100000) {
          lines[i].quantity = v;
          $('repProdTotal').innerHTML = repProductTotals(lines);
        }
      }));
      body.querySelectorAll('.rep-prod-remove').forEach((b) => b.addEventListener('click', () => {
        lines.splice(Number(b.dataset.idx), 1);
        render();
      }));

      $('repProdAddBtn').addEventListener('click', () => {
        const errBox = $('repProdError');
        errBox.classList.add('hidden');
        const prodId = Number($('repProdAddSelect').value);
        const qty = Number($('repProdAddQty').value);
        const prod = (state.products || []).find((p) => Number(p.id) === prodId);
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

      $('cancelRepProdBtn').addEventListener('click', () => renderMyEnquiryDetail(en));

      $('repProdForm').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const errBox = $('repProdError');
        errBox.classList.add('hidden');
        if (!lines.length) {
          errBox.textContent = 'An enquiry needs at least one product.';
          errBox.classList.remove('hidden');
          return;
        }
        const bad = lines.find((l) => !Number.isInteger(Number(l.quantity)) || Number(l.quantity) < 1);
        if (bad) {
          errBox.textContent = `Check the quantity for ${bad.product_name}.`;
          errBox.classList.remove('hidden');
          return;
        }
        const btn = $('saveRepProdBtn');
        btn.disabled = true;
        btn.textContent = 'Saving...';
        try {
          const { enquiry: updated } = await api(`/api/enquiries/${en.id}/products`, {
            method: 'PUT',
            body: JSON.stringify({
              products: lines.map((l) => ({
                product_id: l.product_id,
                quantity: Number(l.quantity),
                requirement_notes: l.requirement_notes || '',
              })),
            }),
          });
          const idx = state.myEnquiries.findIndex((x) => x.id === en.id);
          if (idx >= 0) state.myEnquiries[idx] = { ...state.myEnquiries[idx], ...updated };
          renderMyEnquiriesList();
          renderMyEnquiryDetail(updated);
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

  async function openMyEnquiryDetail(id, code) {
    const backdrop = $('spDetailModalBackdrop');
    const body = $('spDetailModalBody');
    // Name the record straight away so the sheet never shows the previous enquiry's code while loading.
    setDetailCrumbs(code || 'Enquiry');
    body.innerHTML = '<div class="skeleton-line"></div><div class="skeleton-line" style="width:70%;"></div>';
    if (!sheetOpen()) window.history.pushState({ sheet: true }, '', window.location.href);
    backdrop.classList.add('open');
    body.scrollTop = 0;
    try {
      const { enquiry: en } = await api(`/api/enquiries/${id}`);
      renderMyEnquiryDetail(en);
    } catch (err) {
      body.innerHTML = `<div style="color:var(--status-danger-text); font-size:13px;">${escapeHtml(err.message)}</div>`;
    }
  }

  $('spDetailModalClose').addEventListener('click', closeDetailSheet);
  $('spDetailModalBackdrop').addEventListener('click', (e) => {
    if (e.target === $('spDetailModalBackdrop')) closeDetailSheet();
  });

  $('historySearchInput').addEventListener('input', renderMyEnquiriesList);
  ['historyExhibitionFilter', 'historyWelcomeFilter'].forEach((id) => {
    $(id).addEventListener('change', renderMyEnquiriesList);
  });

  function setTodayOnly(on) {
    state.historyTodayOnly = on;
    $('historyTodayChip').classList.toggle('active', on);
    $('historyTodayChip').setAttribute('aria-pressed', String(on));
  }
  function resetHistoryFilters() {
    $('historySearchInput').value = '';
    $('historyExhibitionFilter').value = '';
    $('historyWelcomeFilter').value = '';
    setTodayOnly(false);
  }

  $('historyTodayChip').addEventListener('click', () => {
    setTodayOnly(!state.historyTodayOnly);
    renderMyEnquiriesList();
  });

  $('historyClearFiltersBtn').addEventListener('click', () => {
    resetHistoryFilters();
    renderMyEnquiriesList();
  });

  $('refreshHistoryBtn').addEventListener('click', loadMyEnquiries);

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

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  bootstrap();
})();
