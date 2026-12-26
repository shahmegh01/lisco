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

  // A field's name in a sentence ("Contact name", or "contact name" within one); WhatsApp keeps its capitals.
  const fieldWord = (f, within) => {
    const s = f.label.replace(/ ([A-Z])(?=[a-z])/g, (m, c) => ` ${c.toLowerCase()}`);
    return within ? s.replace(/^(?!WhatsApp)[A-Z]/, (c) => c.toLowerCase()) : s;
  };

  const SCAN_LABEL = { ocr: 'From card', qr: 'From QR', manual: 'Entered manually' };

  // The server's email rule for enquiries (EMAIL_FORMAT_RE in server/utils/validate.js), used by the
  // capture form and Edit details alike.
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  // The server's limits for enquiry text (ENQUIRY_TEXT_LIMITS in server/routes/enquiries.js) and a
  // product line (REQUIREMENT_NOTES_MAX, quantity 1 to 100000): the boxes stop there, so nothing
  // typed, pasted or scanned fails only at Save.
  const TEXT_LIMITS = { contact_name: 120, company_name: 160, mobile: 32, whatsapp_number: 32, email: 254, designation: 120, website: 300, address: 400, notes: 2000 };
  const CAPTURE_LIMITS = { vContactName: 'contact_name', vCompanyName: 'company_name', vMobile: 'mobile', vWhatsappNumber: 'whatsapp_number', vEmail: 'email', vDesignation: 'designation', vWebsite: 'website', vAddress: 'address', vNotes: 'notes' };
  const NOTE_MAX = 500;
  const QTY_MAX = 100000;

  // Phone numbers follow the server's rule for enquiries: no letters, 7 to 15 digits. Indian mobiles
  // (10 digits starting 6-9, with 0, 91 or +91 in front), landlines with their STD code (0 and 10
  // more digits) and numbers with + and another country's code pass at once. Anything else may
  // still be right, so it gets a note to check it against the card, not a block.
  // Returns { error } (can't be saved), { note } (check it) or {} (fine).
  function phoneCheck(value) {
    const raw = String(value || '').trim();
    if (!raw) return { error: 'This number is required.' };
    if (/\p{L}/u.test(raw)) return { error: 'Use digits only (spaces, +, - and brackets are fine); letters are not allowed.' };
    const digits = raw.replace(/\D/g, '');
    if (!digits) return { error: 'This number has no digits. Check it against the card.' };
    if (digits.length < 7 || digits.length > 15) {
      return { error: `This reads as ${digits.length} digit${digits.length === 1 ? '' : 's'}; a phone number has 7 to 15. Check it against the card.` };
    }
    if (/^[(\s]*(\+|00)/.test(raw)) {
      const intl = digits.replace(/^00/, '');
      if (!intl.startsWith('91') || /^[1-9]\d{9}$/.test(intl.slice(2).replace(/^0/, ''))) return {};
    } else if (/^[6-9]\d{9}$/.test(digits) || /^0[1-9]\d{9}$/.test(digits) || /^91[6-9]\d{9}$/.test(digits)) {
      return {};
    }
    return { note: `This reads as ${digits.length} digits. An Indian mobile has 10 digits starting 6-9, a landline 0 and its STD code, a number from abroad + and its country code. Check it against the card.` };
  }

  // A box holds at most what the server takes. A paste that is too long is cut there, with a note.
  // Whether it was cut is read from the box once the paste is in: an email box has no selection to
  // ask about, so a short address pasted over a long one must not be taken for a cut.
  function limitBox(input, max) {
    if (!input || !max) return;
    input.maxLength = max;
    if (input.dataset.limitWatched) return;
    input.dataset.limitWatched = '1';
    const flat = (s) => String(s || '').replace(/[\r\n]+/g, '').trim();
    let pasted = null; // { text, at }: a paste whose text is on its way into the box
    const check = () => {
      const p = pasted;
      pasted = null;
      if (!p || Date.now() - p.at > 1000) return;
      if (input.value.length >= input.maxLength && !flat(input.value).includes(p.text)) {
        showToast(`Cut to ${input.maxLength} characters, the most this box takes.`);
      }
    };
    input.addEventListener('paste', (e) => {
      const text = flat(e.clipboardData && e.clipboardData.getData('text'));
      if (!text) return;
      const p = { text, at: Date.now() };
      pasted = p;
      // The box says once the text is in (its input event). A full box takes nothing and says nothing.
      setTimeout(() => { if (pasted === p && input.value.length >= input.maxLength) check(); }, 0);
    });
    input.addEventListener('input', check);
  }
  // A value filled in by the app (a scan, a website) is cut to the box's limit the same way.
  const fitBox = (input, value) => {
    const v = String(value == null ? '' : value);
    return input && input.maxLength > 0 && v.length > input.maxLength ? v.slice(0, input.maxLength).trim() : v;
  };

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

  // The server stores times in UTC ("2026-12-24 05:01:23"). They are shown, and "today" is decided,
  // in India time whatever the phone's clock is set to (window.LiscoTime, public/js/ist.js).
  const IST = window.LiscoTime;
  function isToday(value) {
    const day = IST.dayOf(value);
    return Boolean(day) && day === IST.today();
  }
  function fmtWhen(value) {
    const day = IST.dayOf(value);
    if (!day) return '';
    const today = IST.today();
    if (day === today) return IST.time(value);
    if (day === IST.addDays(today, -1)) return 'Yesterday';
    return IST.day(day, day.slice(0, 4) === today.slice(0, 4) ? { year: undefined } : undefined);
  }
  function telHref(number) {
    return `tel:${String(number || '').replace(/[^\d+]/g, '')}`;
  }

  function generateIdempotencyKey() {
    if (window.crypto?.randomUUID) return window.crypto.randomUUID();
    return `idem-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  // A server message that sends the reader to the admin's settings ("See Settings › Channels") is
  // for an admin; a salesperson is told who can fix it instead (Chats does the same, inbox.js).
  function forStall(message) {
    const text = String(message || '');
    if (state.user && state.user.role === 'admin') return text;
    return text.replace(/\s*See Settings\s*[›>]\s*Channels\.?/g, ' Ask your admin to set it up.').trim();
  }

  const onSignInPage = () => !$('loginView').classList.contains('hidden');

  function showToast(message, isError = false) {
    // The sign-in page says what went wrong in its own box, once: no second message on top.
    if (isError && onSignInPage()) return;
    message = forStall(message);
    const container = $('toastContainer');
    // Replace older toasts so messages never pile up over the form
    container.querySelectorAll('.toast').forEach((t) => t.remove());
    const toast = document.createElement('div');
    toast.setAttribute('role', isError ? 'alert' : 'status');
    toast.className = `toast ${isError ? 'error' : ''}`;
    toast.textContent = message;
    container.style.setProperty('--toast-lift', `${bottomBarLift()}px`);
    container.appendChild(toast);
    setTimeout(() => {
      toast.remove();
      if (!container.querySelector('.toast')) container.style.removeProperty('--toast-lift');
    }, isError ? 5000 : 3000);
  }

  // How far above the bottom bar a message sits: clear of the screen's own bar at the bottom (the
  // form's Next, the details' Save, the quotation's buttons, the chat's reply box), whichever is up.
  function bottomBarLift() {
    const nav = $('bottomNav');
    const navTop = nav && nav.getClientRects().length ? nav.getBoundingClientRect().top : window.innerHeight;
    let lift = 0;
    document.querySelectorAll('.action-bar, .sheet-save, .docs-foot, .lx-composer').forEach((bar) => {
      if (!bar.getClientRects().length) return;
      const r = bar.getBoundingClientRect();
      if (r.bottom > navTop - 24 && r.bottom < navTop + 24 && r.top < navTop) lift = Math.max(lift, Math.ceil(navTop - r.top));
    });
    return lift;
  }

  // Quotations and proforma invoices (shared with the admin): only this salesperson's own visitors.
  window.LiscoDocs.init({
    token: () => state.token,
    toast: (msg, isError) => showToast(msg, isError),
    isAdmin: false,
    // A turned-off or ended sign-in found by a quotation request signs out with the reason.
    onSessionEnded: (msg) => { if (state.token) sessionEnded(msg || ''); },
  });
  // Follow-ups: the salesperson's own, on Home, the Follow-ups screen and enquiry details.
  window.LiscoFollowups.init({
    token: () => state.token,
    toast: (msg, isError) => showToast(msg, isError),
    isAdmin: false,
    userId: () => (state.user ? state.user.id : null),
    openEnquiry: (id) => openMyEnquiryDetail(id),
    openChat: (id) => openChat(id),
    // The server's reason comes along, so a turned-off account is told so (signed out as below).
    onSessionEnded: (msg) => { if (state.token) sessionEnded(msg || ''); },
  });

  // The server says this sign-in has ended: back to the sign-in page, which says why, once.
  function sessionEnded(serverMsg) {
    saveStoredToken('', true);
    state.token = '';
    const why = signedOutWhy(serverMsg);
    showLogin({ reason: why, clear: true });
    return why;
  }

  async function api(path, options = {}) {
    const headers = options.headers ? { ...options.headers } : {};
    const sentToken = state.token;
    if (sentToken) {
      headers.Authorization = `Bearer ${sentToken}`;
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
    // Only the sign-in this request was sent with has ended: an old check that answers after a new
    // sign-in must not sign that one out. (A wrong current password is a 400, not a sign-out.)
    if (resp.status === 401 && sentToken && sentToken === state.token && !path.includes('/api/auth/login')) {
      throw new Error(sessionEnded(data.error));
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

  // A visitor saved on this phone is put back on the form (with its products) before anything may
  // save over it or remove it.
  let draftRestored = false;

  function saveDraft() {
    if (!state.user || !draftRestored) return;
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
    draftRestored = true;
    forgetWebsiteFetch(); // a website read before this sign-in is not for the visitor put back
    const raw = sessionStorage.getItem(draftKey());
    if (!raw) {
      // Nothing kept for this person: a visitor left on the form by someone who signed out on this
      // phone is not theirs to see or save (that one stays kept for its owner).
      clearDraft();
      return false;
    }
    try {
      const parsed = JSON.parse(raw);
      resetForm(); // nothing left from someone who used this phone before: their card photo, scan text, messages
      if (parsed.exhibitionId && Array.from($('activeExhibitionSelect').options).some((o) => o.value === String(parsed.exhibitionId) && !o.disabled)) {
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
            quantity: Math.min(QTY_MAX, Math.max(1, Math.floor(Number(item.quantity)) || 1)),
            requirement_notes: String(item.requirement_notes || '').slice(0, NOTE_MAX),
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
  let fetchRun = 0; // the same for Fetch Info: only the latest request may fill in the form
  const fetchResult = { site: '', diffs: [] }; // what the website says differently (see Fetch Info)
  let scanDiffs = []; // what a rescan read differently from what was typed or verified
  let phoneNotesShown = ''; // the numbers whose "check this number" note was shown (see Next on Visitor)

  // The visitor on the form changed (saved, cleared, rescanned, restored) or another website was
  // typed: a Fetch Info answer still on its way, and the "Different on <site>" list, belong to the
  // one before. The button is free again at once.
  function forgetWebsiteFetch() {
    fetchRun += 1;
    $('fetchWebsiteBtn').disabled = false;
    $('fetchWebsiteBtn').textContent = 'Fetch Info';
    hideWebsiteResult();
  }

  // The visitor is done with (saved, discarded, or not this person's): gone from the form and from
  // this phone.
  function clearDraft() {
    if (state.user && draftRestored) sessionStorage.removeItem(draftKey());
    resetForm();
  }

  // An empty form, with nothing left from the last visitor or the last person on this phone: the
  // card photo, what the scan read, the messages and the save key. What is kept on the phone stays.
  function resetForm() {
    captureRun += 1;
    TRACKED_FIELDS.forEach((f) => {
      $(f.id).value = '';
      $(f.id).removeAttribute('aria-invalid');
    });
    $('vNotes').value = '';
    $('vNotes').removeAttribute('aria-invalid');
    $('vSameAsMobile').checked = true;
    $('vWhatsappConsent').checked = true;
    $('previewImage').classList.add('hidden');
    $('previewImage').removeAttribute('src');
    $('cameraPlaceholder').classList.remove('hidden');
    $('scanStatusBox').classList.add('hidden');
    $('rawScanSummaryBox').classList.add('hidden');
    $('rawScanSummaryText').textContent = '';
    $('reviewValidationAlert').classList.add('hidden');
    $('reviewValidationAlert').classList.remove('is-note');
    $('reviewValidationAlert').textContent = '';
    phoneNotesShown = '';
    hideScanDiffs();
    markFieldWarnings({});
    forgetWebsiteFetch();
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

  // The visitor's boxes stop at the server's limits (a longer paste is cut, with a note).
  Object.entries(CAPTURE_LIMITS).forEach(([id, key]) => limitBox($(id), TEXT_LIMITS[key]));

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
  // Only the server saying the session has ended (a 401, handled in api()) signs you out here.
  // A refresh that cuts the check off, no signal at the stall or a busy server keeps the saved
  // sign-in and tries again. The app opens only once the products have loaded too, so a visitor
  // left half-captured always comes back with the products chosen for them.
  const START_LIMIT = 12000; // boot.js shows the sign-in form after 15 s: give up and say why before then
  let startRun = 0; // a newer start, or a sign-in made meanwhile, stops an older one

  // A request that gives up after `ms` (also on phones without AbortSignal.timeout).
  function apiWithin(ms, path) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    return api(path, { signal: ctrl.signal }).finally(() => clearTimeout(timer));
  }

  // The product list can take long on a weak hall signal. Once the sign-in is known to be good, its
  // download is not cut off at START_LIMIT: from then on the start page says it is still loading
  // (no Try again that would start it over), and the app opens when it arrives.
  const CATALOG_LIMIT = 120000;
  function setStartSlow(on) {
    $('bootLoading').classList.toggle('hidden', !on);
    $('loginForm').classList.toggle('hidden', on);
  }
  async function loadCatalogPatiently(stale, left) {
    const timer = setTimeout(() => {
      if (stale()) return;
      document.documentElement.classList.remove('auth-pending');
      $('bootNotice').classList.add('hidden');
      setStartSlow(true);
    }, Math.max(0, left()));
    try {
      await loadCatalog(CATALOG_LIMIT);
    } finally {
      clearTimeout(timer);
      if (!stale()) setStartSlow(false);
    }
  }

  // `signedIn` is the answer of a sign-in made just now: then only the products are left to load.
  // Resolves true once the app is open.
  async function bootstrap(signedIn) {
    const run = ++startRun;
    const stale = () => run !== startRun;
    $('bootNotice').classList.add('hidden');
    if (!state.token) {
      showLogin();
      return false;
    }
    // The start when the page opens counts from the page opening, as boot.js's 15 s do (the
    // scripts can be slow to arrive on a weak signal); a later one from now.
    const started = run === 1 ? 0 : performance.now();
    const left = () => START_LIMIT - (performance.now() - started);
    let data = signedIn || null;
    for (let attempt = 0; ; attempt += 1) {
      try {
        if (!data) {
          const me = await apiWithin(Math.max(1000, left()), '/api/auth/me');
          if (!me.user) throw new Error('The sign-in check was cut off');
          data = me;
        }
        if (stale()) return false;
        // The first sign-in's new password comes before anything else, also after a refresh.
        if (Number(data.user.must_change_password) === 1) {
          askForNewPassword(data);
          return false;
        }
        await loadCatalogPatiently(stale, left);
        break;
      } catch {
        // A newer start or a sign-in took over, or the session really ended (api() showed the login).
        if (stale() || !state.token) return false;
        if (left() <= 0) {
          showLogin();
          $('bootNotice').classList.remove('hidden');
          return false;
        }
        await new Promise((resolve) => { setTimeout(resolve, Math.min([300, 800, 1500, 2500, 4000][Math.min(attempt, 4)], left())); });
        if (stale()) return false;
      }
    }
    if (stale()) return false;
    try {
      await onAuthenticated(data);
    } catch (err) {
      if (!state.token) return false;
      document.documentElement.classList.remove('auth-pending');
      showToast(err.message || 'Some data could not be loaded. Pull down or refresh to try again.', true);
    }
    return true;
  }

  // A spinner in place of the sign-in form while the app opens; as in boot.js, never for long.
  let spinnerTimer = null;
  function showStartSpinner() {
    document.documentElement.classList.add('auth-pending');
    clearTimeout(spinnerTimer);
    spinnerTimer = setTimeout(() => document.documentElement.classList.remove('auth-pending'), 15000);
  }

  // First sign-in with a generated password: the person sets their own before the app opens.
  function askForNewPassword(data) {
    document.documentElement.classList.remove('auth-pending');
    showForcePasswordChange(async () => {
      data.user.must_change_password = false;
      showStartSpinner();
      if (await bootstrap(data)) showToast(`Password updated. Signed in as ${data.user.name}`);
    });
  }

  $('bootRetryBtn').addEventListener('click', () => {
    $('bootNotice').classList.add('hidden');
    showStartSpinner();
    bootstrap();
  });

  // Why the sign-in page is back, in plain words. A turned-off account says so; the server's other
  // reasons (ended, expired, signed out elsewhere) all mean the same to the person.
  const TURNED_OFF = 'Your account has been turned off by the admin.';
  function signedOutWhy(serverMsg) {
    return /inactive|deactivated/i.test(String(serverMsg || '')) ? TURNED_OFF : 'You were signed out. Please sign in again.';
  }

  // The password is never left in the box, and never left showing: on a shared stall phone the
  // next person must not see it or sign in with it.
  function hidePassword(clearIt) {
    if (clearIt) $('loginPassword').value = '';
    $('loginPassword').type = 'password';
    $('togglePasswordBtn').textContent = 'Show';
  }

  // Change password (profile menu) starts closed and empty again: on a shared stall phone nothing
  // typed there (a current or a new password) is left for the next person, nor kept once it is closed.
  function resetAccountPassword() {
    const form = $('appPwForm');
    form.reset();
    if (window.LiscoSaveState) window.LiscoSaveState.reset(form);
    if (window.LiscoUnsaved) window.LiscoUnsaved.clear(form);
    $('appPwError').textContent = '';
    $('appPwError').classList.add('hidden');
    $('pwModalBackdrop').classList.remove('open');
  }

  // ---------------------------------------------------------------------------------------------
  // Profile menu (the round button beside the bell): who is signed in, Change password, Sign out.
  // ---------------------------------------------------------------------------------------------
  const profileMenuOpen = () => !$('profileMenu').classList.contains('hidden');
  const pwModalOpen = () => $('pwModalBackdrop').classList.contains('open');
  function initialsOf(name) {
    const words = String(name || '').trim().split(/\s+/).filter(Boolean);
    return ((words[0] || '?')[0] + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase();
  }
  function openProfileMenu() {
    // Right under the button, its right edge in line with the button's.
    const r = $('profileBtn').getBoundingClientRect();
    $('profileMenu').style.top = `${Math.round(r.bottom + 8)}px`;
    $('profileMenu').style.right = `${Math.max(12, Math.round(window.innerWidth - r.right))}px`;
    menuWidth = window.innerWidth;
    $('profileMenu').classList.remove('hidden');
    $('profileBtn').setAttribute('aria-expanded', 'true');
    const first = $('profileMenu').querySelector('.pp-item:not(.hidden)');
    if (first) first.focus({ preventScroll: true });
  }
  // opts.focus: the keyboard goes back to the profile button (closed with Esc, say).
  function closeProfileMenu(opts = {}) {
    if (!profileMenuOpen()) return;
    $('profileMenu').classList.add('hidden');
    $('profileBtn').setAttribute('aria-expanded', 'false');
    if (opts.focus) $('profileBtn').focus({ preventScroll: true });
  }
  $('profileBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    if (profileMenuOpen()) closeProfileMenu(); else openProfileMenu();
  });
  // A tap anywhere else closes it.
  document.addEventListener('click', (e) => {
    if (profileMenuOpen() && !e.target.closest('#profileMenu, #profileBtn')) closeProfileMenu();
  });
  // Turning the phone moves the button; the address bar folding away (also a resize) does not.
  let menuWidth = 0;
  window.addEventListener('resize', () => { if (window.innerWidth !== menuWidth) closeProfileMenu(); });
  // The arrow keys move between its items.
  $('profileMenu').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const items = [...$('profileMenu').querySelectorAll('.pp-item:not(.hidden)')];
    const at = items.indexOf(document.activeElement);
    e.preventDefault();
    items[(at + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus();
  });

  function openPasswordPopup() {
    closeProfileMenu();
    resetAccountPassword();
    $('pwModalBackdrop').classList.add('open');
    // Its own step in the history, so the phone's Back button closes it (and stays on the screen).
    window.history.pushState({ pw: true }, '', window.location.href);
    $('appPwCurrent').focus();
  }
  // Closed without changing it: what was typed is let go (asked first, when something was typed),
  // and the keyboard is back on the profile button.
  async function closePasswordPopup() {
    if (!pwModalOpen()) return;
    if (window.LiscoUnsaved && window.LiscoUnsaved.isDirty($('appPwForm'))) {
      const answer = await window.LiscoUnsaved.ask({ title: 'Close without changing your password?', text: 'What you typed here will be cleared.', leave: 'Close', keep: 'Keep editing' });
      if (answer !== true) return;
    }
    resetAccountPassword();
    if (window.history.state?.pw) { // its history step goes too
      skipNextPop = true;
      window.history.back();
    }
    $('profileBtn').focus({ preventScroll: true });
  }
  $('openPwBtn').addEventListener('click', openPasswordPopup);
  $('pwModalClose').addEventListener('click', closePasswordPopup);
  $('pwModalCancel').addEventListener('click', closePasswordPopup);

  // Esc closes the pop-up that is open (the password one first), one at a time.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    if (document.querySelector('.unsaved-layer')) return;
    if (pwModalOpen()) { e.preventDefault(); closePasswordPopup(); }
    else if (profileMenuOpen()) { e.preventDefault(); closeProfileMenu({ focus: true }); }
  });

  // opts.clear: someone was signed in, so both boxes start empty. opts.reason: shown once, in the
  // sign-in page's own message box (no toast on top, and nothing left from before).
  function showLogin(opts = {}) {
    stopCamera();
    resetAccountPassword();
    state.user = null;
    draftRestored = false;
    if (window.LiscoInbox) window.LiscoInbox.reset();
    chatsUi.mounted = false;
    closeProfileMenu();
    $('profileBtn').classList.add('hidden');
    $('notifBtn').classList.add('hidden');
    $('loginView').classList.remove('hidden');
    $('workspaceView').classList.add('hidden');
    document.documentElement.classList.remove('auth-pending');
    $('bottomNav').classList.add('hidden');
    $('adminLink').classList.remove('hidden');
    $('headerSub').textContent = 'Salesperson Mobile Portal';
    $('forcePasswordOverlay').classList.remove('open');
    $('spDetailModalBackdrop').classList.remove('open');
    // A quotation or invoice left open (or a confirm box over it) would cover the sign-in form.
    document.querySelectorAll('.docs-overlay, .lx-dialog-backdrop, .lx-fpop-layer, .unsaved-layer').forEach((el) => el.remove());
    document.body.classList.remove('docs-open');
    setStartSlow(false);
    $('toastContainer').replaceChildren(); // "Signed in as …" and the like no longer apply
    if (opts.clear) {
      $('loginIdentifier').value = '';
      hidePassword(true);
      // The next person starts on Home, not on the screen or enquiry the last one had open.
      state.appPath = '/app';
      if (window.location.pathname !== '/app' || window.location.search) window.history.replaceState(null, '', '/app');
    }
    const box = $('loginErrorBox');
    box.textContent = opts.reason || '';
    box.classList.toggle('hidden', !opts.reason);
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
    $('bootNotice').classList.add('hidden');
    $('workspaceView').classList.remove('hidden');
    $('bottomNav').classList.remove('hidden');
    $('adminLink').classList.add('hidden');
    $('ppAdminLink').classList.toggle('hidden', !state.user || state.user.role !== 'admin');

    $('headerSub').textContent = state.companyName;
    $('salespersonNameBadge').textContent = state.user.name;
    $('homeSalespersonMeta').textContent = state.user.email || state.user.username;
    $('profileInitials').textContent = initialsOf(state.user.name);
    $('profileMenuInitials').textContent = initialsOf(state.user.name);
    $('profileBtn').setAttribute('aria-label', `Your account: ${state.user.name}`);
    $('profileBtn').classList.remove('hidden');
    // An admin sees every salesperson's enquiries here, and the heading says so.
    const everyone = state.user.role === 'admin';
    $('historyHeading').textContent = everyone ? 'All enquiries' : 'My enquiries';
    $('viewMyEnquiriesAfterBtn').textContent = everyone ? 'All enquiries' : 'My enquiries';
    $('historySearchInput').setAttribute('aria-label', everyone ? 'Search all enquiries' : 'Search my enquiries');
    // The time of day in India, whatever the phone's clock is set to.
    const hour = Number(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: IST.ZONE }).format(new Date()));
    const firstName = String(state.user.name || '').trim().split(/\s+/)[0];
    $('homeGreeting').textContent = `Good ${hour < 12 ? 'morning' : (hour < 17 ? 'afternoon' : 'evening')}, ${firstName}`;

    populateExhibitionSelectors();
    // The products are loaded already (bootstrap), so a visitor saved on this phone comes back with
    // them, before anything on screen could save over it.
    restoreDraftIfPresent();
    renderAllProvenanceBadges();
    startChats();
    await loadMyEnquiries();
    applyAppRoute();
    document.documentElement.classList.remove('auth-pending');
  }

  // "Working at" is kept per person on this phone, so a refresh never moves the next visitors to
  // another exhibition. Only active exhibitions can be chosen; upcoming ones show as not open yet.
  const workingAtKey = () => `leadpro_sales_working_at_${state.user?.id || 'anon'}`;
  function rememberWorkingAt(id) {
    try {
      if (id) localStorage.setItem(workingAtKey(), String(id));
      else localStorage.removeItem(workingAtKey());
    } catch { /* storage full or blocked: the choice lasts until the page closes */ }
  }
  function rememberedWorkingAt() {
    try { return localStorage.getItem(workingAtKey()) || ''; } catch { return ''; }
  }

  function populateExhibitionSelectors() {
    const activeSel = $('activeExhibitionSelect');
    const filterSel = $('historyExhibitionFilter');
    activeSel.innerHTML = '';
    filterSel.innerHTML = '<option value="">All events</option>';

    const open = state.exhibitions.filter((ex) => ex.status === 'active');
    const notYet = state.exhibitions.filter((ex) => ex.status === 'upcoming');
    const addOption = (value, text, disabled) => {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = text;
      opt.disabled = Boolean(disabled);
      activeSel.appendChild(opt);
    };
    if (!open.length) addOption('', state.exhibitions.length ? 'No active exhibition' : 'No exhibition assigned');
    open.forEach((ex) => addOption(ex.id, ex.name));
    notYet.forEach((ex) => addOption(ex.id, `${ex.name} (not open yet)`, true));
    // The one chosen on this phone while it is still assigned and active, else the assigned one.
    const choice = [rememberedWorkingAt(), state.user.assigned_exhibition_id]
      .map((id) => String(id || ''))
      .find((id) => id && open.some((ex) => String(ex.id) === id));
    activeSel.value = choice || (open[0] ? String(open[0].id) : '');

    state.exhibitions.forEach((ex) => {
      const fOpt = document.createElement('option');
      fOpt.value = ex.id;
      fOpt.textContent = `${ex.name} (${ex.code})`;
      filterSel.appendChild(fOpt);
    });

    updateExhibitionWarning();
  }

  function getSelectedExhibition() {
    const id = Number($('activeExhibitionSelect').value);
    return state.exhibitions.find((e) => Number(e.id) === id) || null;
  }

  function updateExhibitionWarning() {
    const ex = getSelectedExhibition();
    const warn = $('exhibitionStatusWarning');
    if (ex && ex.status === 'active') {
      warn.classList.add('hidden');
      return;
    }
    const notYet = state.exhibitions.filter((e) => e.status === 'upcoming');
    if (!state.exhibitions.length) {
      warn.textContent = 'No exhibition is assigned to you yet. Saving enquiries requires an active exhibition; ask your admin to assign one.';
    } else if (notYet.length) {
      const names = notYet.map((e) => `"${e.name}"`).join(', ');
      warn.textContent = `${names} ${notYet.length === 1 ? 'has' : 'have'} not started yet. Saving enquiries requires an active exhibition; ask your admin to make it active.`;
    } else {
      warn.textContent = 'None of your exhibitions is open now. Saving enquiries requires an active exhibition; ask your admin.';
    }
    warn.classList.remove('hidden');
  }

  $('activeExhibitionSelect').addEventListener('change', () => {
    rememberWorkingAt($('activeExhibitionSelect').value);
    updateExhibitionWarning();
    saveDraft();
  });

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const identifier = $('loginIdentifier').value.trim();
    const password = $('loginPassword').value;
    const errBox = $('loginErrorBox');
    errBox.classList.add('hidden');

    if (!identifier || !password) {
      errBox.textContent = 'Please enter both username/email and password.';
      errBox.classList.remove('hidden');
      $(identifier ? 'loginPassword' : 'loginIdentifier').focus();
      return;
    }

    const btn = $('loginSubmitBtn');
    btn.disabled = true;
    btn.textContent = 'Signing in...';
    startRun += 1; // a saved sign-in still being checked gives way to this one
    try {
      const data = await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ identifier, password }),
      });
      hidePassword(true); // signed in: the password does not stay in the box
      state.token = data.token;
      saveStoredToken(data.token, $('rememberSessionCheck').checked);
      // Loads the products and opens the app, or asks for a new password first.
      if (await bootstrap(data)) showToast(`Signed in as ${data.user.name}`);
    } catch (err) {
      // One message, in the box above the form; the password is ready to be typed again.
      errBox.textContent = /inactive|deactivated/i.test(err.message) ? TURNED_OFF : err.message;
      errBox.classList.remove('hidden');
      if (onSignInPage()) {
        $('loginPassword').focus();
        $('loginPassword').select();
      }
    } finally {
      btn.disabled = false;
      btn.textContent = 'Sign in';
    }
  });

  $('logoutBtn').addEventListener('click', async () => {
    closeProfileMenu();
    // One question, from wherever Sign out is tapped (the menu opens over any screen): it says when
    // something on that screen isn't saved yet.
    const answer = await window.LiscoUnsaved.ask({
      icon: 'logout',
      title: 'Sign out?',
      text: hasNonEmptyDraftData()
        ? 'You have an enquiry that is not saved yet. Save it first, or it may be lost.'
        : window.LiscoUnsaved.isDirty()
          ? 'You have changes that are not saved yet. If you sign out now, they will be lost.'
          : 'You will need your password to sign in again.',
      leave: 'Sign out',
      keep: 'Stay signed in',
    });
    if (answer !== true) return;
    window.LiscoUnsaved.clear();
    try {
      if (state.token) await api('/api/auth/logout', { method: 'POST' });
    } catch {
      // Proceed cleanly
    }
    saveStoredToken('', true);
    state.token = '';
    showLogin({ clear: true });
    showToast('Signed out');
  });

  // "Set a new password" (first sign-in) can be left: on a shared phone the next person signs in.
  $('forcePwSignOut').addEventListener('click', async () => {
    startRun += 1; // a start still running for this sign-in stops
    try {
      if (state.token) await api('/api/auth/logout', { method: 'POST' });
    } catch {
      // Signed out on this phone either way
    }
    saveStoredToken('', true);
    state.token = '';
    showLogin({ clear: true });
    showToast('Signed out');
  });

  // Change password: the same rules and words as the admin's.
  $('appPwForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const errBox = $('appPwError');
    const fail = (msg, field) => {
      errBox.textContent = msg;
      errBox.classList.remove('hidden');
      if (field) $(field).focus();
    };
    errBox.classList.add('hidden');
    const cur = $('appPwCurrent').value;
    const next = $('appPwNew').value;
    if (!cur || !next) { fail('Fill in your current and new password.', cur ? 'appPwNew' : 'appPwCurrent'); return; }
    if (next !== $('appPwConfirm').value) { fail('The two new passwords do not match.', 'appPwConfirm'); return; }
    const btn = $('appPwBtn');
    btn.disabled = true;
    btn.textContent = 'Changing...';
    try {
      const res = await api('/api/auth/change-password', { method: 'POST', body: JSON.stringify({ current_password: cur, new_password: next }) });
      form.reset();
      if (window.LiscoSaveState) window.LiscoSaveState.reset(form);
      if (window.LiscoUnsaved) window.LiscoUnsaved.clear(form);
      closePasswordPopup();
      const ended = Number(res && res.other_sessions_ended) || 0;
      showToast(`Password changed${ended > 0 ? `. You were signed out on ${ended} other device${ended === 1 ? '' : 's'}.` : ''}`);
    } catch (err) {
      if (!state.token) return; // signed out meanwhile: the sign-in page says why
      fail(err.message, /current password/i.test(err.message) ? 'appPwCurrent' : 'appPwNew');
    } finally {
      btn.textContent = 'Change password';
      btn.disabled = false;
    }
  });

  // URL routing: each tab has its own address under /app, so refresh and Back stay on it.
  const TAB_ROUTES = { home: '', capture: 'new', history: 'enquiries', chats: 'chats', notifications: 'notifications', followups: 'followups', calendar: 'calendar' };
  const ROUTE_TABS = Object.fromEntries(Object.entries(TAB_ROUTES).map(([t, r]) => [r, t]));
  ROUTE_TABS.account = 'home'; // Account was a tab before the profile menu: its old address opens Home
  let calendarUi = null; // the Calendar tab, once it has been opened

  function tabPath(tab, chatId) {
    let sub = '';
    if (tab === 'chats' && chatId) sub = `/${chatId}`;
    // The calendar's month is in the address when it isn't this month, so a refresh stays on it.
    if (tab === 'calendar' && calendarUi && calendarUi.month !== IST.today().slice(0, 7)) sub = `/${calendarUi.month}`;
    return `/app${TAB_ROUTES[tab] ? `/${TAB_ROUTES[tab]}` : ''}${sub}`;
  }

  // This screen's address with one query value set, or taken out (value null).
  function addressWith(key, value) {
    const q = new URLSearchParams(window.location.search);
    if (value === null || value === undefined) q.delete(key);
    else q.set(key, String(value));
    const s = q.toString();
    return `${window.location.pathname}${s ? `?${s}` : ''}${window.location.hash}`;
  }

  function setAppUrl(path, mode) {
    if (mode) state.appPath = path;
    if (!mode || path === window.location.pathname) return;
    if (mode === 'replace') window.history.replaceState(null, '', path + window.location.hash);
    else window.history.pushState(null, '', path + window.location.hash);
  }

  function applyAppRoute() {
    state.appPath = window.location.pathname;
    const query = new URLSearchParams(window.location.search);
    const sheetId = /^\d+$/.test(query.get('enquiry') || '') ? Number(query.get('enquiry')) : null;
    const parts = window.location.pathname.replace(/^\/(app|sales)\/?/, '').replace(/\/+$/, '').split('/').filter(Boolean);
    const tab = ROUTE_TABS[parts[0] || ''] || 'home';
    if (parts[0] === 'account') { // the old Account address
      window.history.replaceState(window.history.state, '', tabPath('home') + window.location.hash);
      state.appPath = tabPath('home');
    }
    switchTab(tab, { url: null });
    const chatId = tab === 'chats' && /^\d+$/.test(parts[1] || '') ? Number(parts[1]) : null;
    if (tab === 'chats') {
      if (chatId && Number(window.LiscoInbox.current) !== chatId) window.LiscoInbox.open(chatId);
      else if (!chatId && window.LiscoInbox.current) window.LiscoInbox.close();
    }
    // An enquiry's details are in the address (?enquiry=<id>): a refresh opens them again.
    if (sheetId && !sheetOpen()) openMyEnquiryDetail(sheetId, null, { restore: true });
  }

  // New enquiry: every step the person moves on to is one history entry at /app/new
  // ({ capture: step, trail: the steps of the entries up to this one }), so the phone's Back goes to
  // the step before, and only then leaves. Going back with the on-screen buttons walks back through
  // the same entries, so the buttons and Back never disagree. Once saved, the steps fold into one.
  let captureSkipPops = 0;
  let captureSkipUntil = 0;
  let captureFoldTo = null;
  function captureEntry() {
    const st = window.history.state;
    if (!st || !st.capture) return null;
    return { step: Number(st.capture), trail: Array.isArray(st.trail) && st.trail.length ? st.trail.map(Number) : [Number(st.capture)] };
  }
  const captureUrl = () => window.location.pathname + window.location.hash;
  const captureWalking = () => captureSkipPops > 0 && Date.now() < captureSkipUntil;
  function captureGo(delta, foldTo) {
    captureSkipPops += 1;
    captureSkipUntil = Date.now() + 1500;
    captureFoldTo = foldTo === undefined ? null : foldTo;
    window.history.go(delta);
  }
  // how: 'auto' (a step the person moved to), 'replace' (this entry shows the step) or 'none'.
  function syncCaptureHistory(stepNum, how) {
    if (how === 'none' || state.activeTab !== 'capture' || window.location.pathname !== tabPath('capture')) return;
    if (captureWalking()) { // still walking back: the entry it lands on is set then
      if (captureFoldTo !== null || stepNum === 7) captureFoldTo = stepNum;
      return;
    }
    const at = captureEntry();
    if (!at) {
      window.history.replaceState({ capture: stepNum, trail: [stepNum] }, '', captureUrl());
      return;
    }
    if (at.step === stepNum) return;
    if (how === 'replace') {
      window.history.replaceState({ capture: stepNum, trail: at.trail.slice(0, -1).concat(stepNum) }, '', captureUrl());
      return;
    }
    if (stepNum === 7) { // saved: Back from here leaves New enquiry
      if (at.trail.length > 1) captureGo(-(at.trail.length - 1), 7);
      else window.history.replaceState({ capture: 7, trail: [7] }, '', captureUrl());
      return;
    }
    if (stepNum > at.step && at.step !== 7) {
      window.history.pushState({ capture: stepNum, trail: at.trail.concat(stepNum) }, '', captureUrl());
      return;
    }
    const back = at.trail.lastIndexOf(stepNum);
    if (back >= 0 && at.step !== 7) captureGo(back - (at.trail.length - 1));
    else window.history.replaceState({ capture: stepNum, trail: [stepNum] }, '', captureUrl());
  }
  // A new visitor starts with one entry: the steps of the one before are folded away.
  function restartCaptureHistory(stepNum) {
    const at = state.activeTab === 'capture' ? captureEntry() : null;
    if (!at) return false;
    if (captureWalking()) { captureFoldTo = stepNum; return true; }
    if (at.trail.length > 1 && at.step !== 7) captureGo(-(at.trail.length - 1), stepNum);
    else window.history.replaceState({ capture: stepNum, trail: [stepNum] }, '', captureUrl());
    return true;
  }
  // Back or Forward landed on a step entry: show that step, if this visitor can be on it.
  function showCaptureEntry(entry) {
    const cur = state.currentCaptureStep || 3;
    let target = entry.step;
    if (cur === 7 || target === 7) target = cur; // saved: the success screen stays until "Next visitor"
    if (target >= 5 && target !== 7 && !['vContactName', 'vCompanyName', 'vMobile'].every((id) => $(id).value.trim())) target = hasNonEmptyDraftData() ? 4 : 3;
    if (target === 6 && !state.selectedProducts.size) target = 5;
    state.currentCaptureStep = target;
    if (state.activeTab === 'capture') goToStep(target, 'replace');
    else switchTab('capture', { url: null });
  }

  // Phone Back button: close whatever is open on top (quotation form, then enquiry details) before
  // leaving the screen underneath. The details sheet adds its own history entry for this.
  let skipNextPop = false;
  let sheetUrl = ''; // the address of the open details sheet
  const sheetOpen = () => $('spDetailModalBackdrop').classList.contains('open');

  let detailOpener = null; // what opened the details sheet, so focus goes back to it
  // opts.quiet: the screen underneath is about to be drawn again anyway (switchTab).
  function closeDetailSheet(opts) {
    if (!sheetOpen()) return;
    $('spDetailModalBackdrop').classList.remove('open');
    if (window.history.state?.sheet) {
      skipNextPop = true;
      window.history.back();
    } else if (/[?&]enquiry=/.test(window.location.search)) {
      window.history.replaceState(window.history.state, '', addressWith('enquiry', null));
    }
    if (detailOpener && detailOpener.isConnected && typeof detailOpener.focus === 'function') detailOpener.focus({ preventScroll: true });
    detailOpener = null;
    if (!(opts && opts.quiet)) refreshUnderSheet();
  }

  // Esc closes the details sheet (tablets and phones with a keyboard), unless a pop-up is open on
  // top of it: that pop-up closes first. The unsaved-changes guard asks first when something was typed.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || !sheetOpen()) return;
    if (document.querySelector('.docs-overlay, .lx-dialog-backdrop, .unsaved-layer, #forcePasswordOverlay.open')) return;
    e.preventDefault(); // one Esc, one layer (as in the admin)
    closeDetailSheet();
  });

  window.addEventListener('popstate', () => {
    if (skipNextPop) { skipNextPop = false; return; }
    if (captureSkipPops > 0 && Date.now() < captureSkipUntil) { // the step buttons walking back
      captureSkipPops -= 1;
      if (captureFoldTo !== null) {
        window.history.replaceState({ capture: captureFoldTo, trail: [captureFoldTo] }, '', captureUrl());
        captureFoldTo = null;
      }
      return;
    }
    captureSkipPops = 0;
    captureFoldTo = null;
    if (!state.user) return;
    if (loaderOpen()) { // Back while a scan is being read cancels the scan and stays on this screen
      const step = state.currentCaptureStep || 3;
      window.history.pushState(state.activeTab === 'capture' ? { capture: step, trail: [step] } : null, '', state.appPath || window.location.pathname);
      cancelScan();
      return;
    }
    // Back with Change password open takes off its own history step: it closes, the screen stays.
    // (The unsaved-changes guard has already asked about anything typed in it.)
    if (pwModalOpen()) {
      resetAccountPassword();
      $('profileBtn').focus({ preventScroll: true });
      if (window.location.pathname === state.appPath) return;
    }
    // The profile menu has no history step of its own: Back closes it and stays on the screen.
    if (profileMenuOpen()) {
      window.history.pushState(sheetOpen() ? { sheet: true } : null, '', (sheetOpen() && sheetUrl) || state.appPath || window.location.pathname);
      closeProfileMenu();
      return;
    }
    const overlays = document.querySelectorAll('.docs-overlay');
    const closeOverlay = overlays.length && overlays[overlays.length - 1].querySelector('[data-act="close"]');
    if (closeOverlay) {
      window.history.pushState(sheetOpen() ? { sheet: true } : null, '', (sheetOpen() && sheetUrl) || state.appPath || window.location.pathname);
      closeOverlay.click();
      return;
    }
    if (sheetOpen()) {
      $('spDetailModalBackdrop').classList.remove('open');
      if (window.location.pathname === state.appPath) { // same screen underneath: keep its scroll position
        refreshUnderSheet();
        return;
      }
    }
    const entry = captureEntry();
    if (entry && window.location.pathname === tabPath('capture')) {
      state.appPath = window.location.pathname;
      showCaptureEntry(entry);
      return;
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
        if (tabPath(tabName) === window.location.pathname) closeDetailSheet({ quiet: true });
        else {
          $('spDetailModalBackdrop').classList.remove('open');
          if (window.history.state?.sheet) url = 'replace'; // take over its history step, so Back works as usual
        }
      }
    }
    // Chats comes back to the chat that was open in it, so the address says which one.
    if (url) setAppUrl(tabPath(tabName, tabName === 'chats' ? window.LiscoInbox.current : null), url);
    closeProfileMenu();
    state.activeTab = tabName;
    // The Follow-ups list (Home's "See all") is with the Calendar; Notifications belongs to the bell.
    const lit = tabName === 'followups' ? 'calendar' : tabName;
    document.querySelectorAll('.pwa-nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === lit));
    if (tabName === 'notifications') $('notifBtn').setAttribute('aria-current', 'page');
    else $('notifBtn').removeAttribute('aria-current');
    $('homeScreenPane').classList.toggle('hidden', tabName !== 'home');
    $('captureScreenPane').classList.toggle('hidden', tabName !== 'capture');
    $('historyScreenPane').classList.toggle('hidden', tabName !== 'history');
    $('chatsScreenPane').classList.toggle('hidden', tabName !== 'chats');
    $('notifScreenPane').classList.toggle('hidden', tabName !== 'notifications');
    $('followupsScreenPane').classList.toggle('hidden', tabName !== 'followups');
    $('calendarScreenPane').classList.toggle('hidden', tabName !== 'calendar');
    document.body.classList.toggle('app-chats-active', tabName === 'chats');
    syncChromeSizes();

    if (tabName !== 'capture') {
      stopCamera();
    }
    if (tabName === 'home') {
      updateDraftBanner();
      refreshHomeFollowups();
    }
    if (tabName === 'followups') loadFollowupsScreen();
    if (tabName === 'calendar') loadCalendarScreen();
    if (tabName === 'capture') {
      goToStep(state.currentCaptureStep || 3, url ? 'auto' : 'replace');
    }
    if (tabName === 'history') {
      renderMyEnquiriesList();
      if (!inFlightMyEnquiries) loadMyEnquiries();
    }
    if (tabName === 'chats') mountChats();
    if (tabName === 'notifications') loadAppNotifications();
    window.scrollTo(0, 0);
  }

  // The bottom bar's New goes through the same exhibition check as Home's buttons.
  document.querySelectorAll('.pwa-nav-btn[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => (btn.dataset.tab === 'capture' ? startCapture('ocr') : switchTab(btn.dataset.tab)));
  });
  $('homeStatToday').addEventListener('click', () => { resetHistoryFilters(); setTodayOnly(true); switchTab('history'); });
  $('homeStatTotal').addEventListener('click', () => { resetHistoryFilters(); switchTab('history'); });
  $('homeStatChats').addEventListener('click', () => switchTab('chats'));
  $('notifBtn').addEventListener('click', () => switchTab('notifications'));

  // Follow-ups due (overdue and today) on Home, and the full Follow-ups screen.
  let followupsUi = null;
  function setHomeFollowupsCount(n) {
    const el = $('homeFollowupsCount');
    el.textContent = n ? String(n) : '';
    el.classList.toggle('hidden', !n);
  }
  function refreshHomeFollowups() {
    if (!state.token) return;
    return window.LiscoFollowups.renderDue($('homeFollowups'), { limit: 4, onSeeAll: () => switchTab('followups'), onCount: setHomeFollowupsCount });
  }
  function loadFollowupsScreen() {
    const mount = $('followupsMount');
    if (!followupsUi) {
      followupsUi = window.LiscoFollowups.mountList(mount, { onCount: setHomeFollowupsCount });
      // Its To do / Done tab is in the address (?tab=done), so a refresh stays on it.
      mount.addEventListener('click', (e) => {
        const t = e.target.closest('[data-tab]');
        if (!t || !mount.contains(t) || state.activeTab !== 'followups') return;
        const url = addressWith('tab', t.dataset.tab === 'done' ? 'done' : null);
        if (url !== window.location.pathname + window.location.search + window.location.hash) window.history.replaceState(window.history.state, '', url);
      });
    } else followupsUi.reload();
    const want = new URLSearchParams(window.location.search).get('tab') === 'done' ? 'done' : 'open';
    const tabBtn = mount.querySelector(`[data-tab="${want}"]`);
    if (tabBtn && tabBtn.getAttribute('aria-selected') !== 'true') tabBtn.click();
  }
  $('homeFollowupsAll').addEventListener('click', () => switchTab('followups'));

  // Calendar tab: the month, with the chosen day's follow-ups under it (the admin's calendar, sized
  // for the phone). Its month is in the address (/app/calendar/2027-01) when it isn't this month.
  function calendarMonthInPath() {
    const parts = window.location.pathname.replace(/^\/(app|sales)\/?/, '').split('/').filter(Boolean);
    return parts[0] === 'calendar' && /^\d{4}-\d{2}$/.test(parts[1] || '') ? parts[1] : '';
  }
  function loadCalendarScreen() {
    const month = calendarMonthInPath();
    if (!calendarUi) {
      calendarUi = window.LiscoFollowups.mountCalendar($('calendarMount'), {
        compact: true,
        month,
        onMonth: () => { if (state.activeTab === 'calendar') setAppUrl(tabPath('calendar'), 'replace'); },
      });
    } else calendarUi.setMonth(month || IST.today().slice(0, 7));
  }

  // Someone typing, or with changes not saved yet: the screen is not drawn again under them.
  function typingSomewhere() {
    const a = document.activeElement;
    const field = a && (a.isContentEditable || a.tagName === 'TEXTAREA'
      || (a.tagName === 'INPUT' && !/^(button|checkbox|radio|submit|reset|file|range|color|image)$/i.test(a.type)));
    return Boolean(field) || Boolean(window.LiscoUnsaved && window.LiscoUnsaved.isDirty());
  }

  // Drawing a list again replaces its buttons: afterwards the keyboard is back on the same follow-up,
  // or on the one now in its place when it has gone (ticked done, say).
  async function redrawKeepingFocus(root, redraw) {
    const was = document.activeElement;
    const item = was && was !== document.body && root.contains(was) ? was.closest('[data-fu]') : null;
    const items = () => [...root.querySelectorAll('[data-fu]')];
    const at = item ? items().indexOf(item) : -1;
    const btn = item && was.matches('[data-fu-toggle]') ? '[data-fu-toggle]' : '[data-fu-open]';
    await redraw();
    const now = document.activeElement;
    if (!item || was.isConnected || (now && now !== document.body)) return;
    const list = items();
    const next = list.find((x) => x.dataset.fu === item.dataset.fu) || list[Math.min(at, list.length - 1)];
    const target = (next && (next.querySelector(btn) || next.querySelector('[data-fu-open]'))) || root.querySelector('button');
    if (target) target.focus({ preventScroll: true });
  }

  // A follow-up changed in the enquiry details (ticked done, added, moved) shows on the screen
  // underneath once they close: Home's "Follow-ups due" and the Follow-ups screen.
  function refreshUnderSheet() {
    if (!state.user || typingSomewhere()) return;
    if (state.activeTab === 'home') redrawKeepingFocus($('homeFollowups'), refreshHomeFollowups);
    else if (state.activeTab === 'followups' && followupsUi) redrawKeepingFocus($('followupsMount'), () => followupsUi.reload());
    else if (state.activeTab === 'calendar' && calendarUi) calendarUi.reload();
  }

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
    restartCaptureHistory(state.currentCaptureStep || 3); // Back from the new visitor leaves, not into the last one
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
  // Discarding a visitor can't be undone, so it asks first.
  $('discardDraftBtn').addEventListener('click', async () => {
    const vals = readFormVisitorValues();
    const who = [vals.contactName, vals.companyName].filter((v) => (v || '').trim()).join(', ');
    const answer = await window.LiscoUnsaved.ask({
      title: 'Discard this visitor?',
      text: `${who || 'The unfinished enquiry'} will be removed from this phone. This can't be undone.`,
      leave: 'Discard',
      keep: 'Keep it',
    });
    if (answer !== true) return;
    clearDraft();
    showToast('Unfinished enquiry discarded');
  });
  $('backToHomeBtn').addEventListener('click', () => switchTab('home'));
  // "See all" under Latest visitors: every enquiry, whatever filters were on before.
  $('homeViewAllBtn').addEventListener('click', () => { resetHistoryFilters(); switchTab('history'); });

  // Capture Flow Step Navigation (3: Scan, 4: Review, 5: Products, 6: Confirm, 7: Success)
  // how: see syncCaptureHistory ('auto' unless said otherwise).
  function goToStep(stepNum, how = 'auto') {
    state.currentCaptureStep = stepNum;
    syncCaptureHistory(stepNum, how);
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
  // `found`: how many details this scan read (what was already on the form does not count).
  async function finishScan(message, found) {
    const run = captureRun;
    if (found) await finishLoader();
    else hideLoader();
    if (run !== captureRun) return;
    goToStep(4);
    if (!found) showToast('No details could be read. Please type them in.', true);
    else if (scanDiffs.length) showToast('Some details differ from what you have: see the top of the form.');
    else showToast(message);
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

      const found = applyExtractedFields(result.fields || {}, 'ocr', result.rawText || '', {
        confidence: result.confidence,
        lowConfidence: result.lowConfidence,
        fieldSources: result.fieldSources,
      });
      if (found || !state.rawScanText) state.rawScanText = result.rawText || '';

      const flagged = markFieldWarnings(result.fieldWarnings);
      if (!found) {
        setScanStatus('<strong>Nothing could be read from this photo.</strong> Try again with the whole card in the frame and good light, or type the details in.', 'warning');
      } else if (result.lowConfidence || flagged) {
        const why = flagged ? ` ${flagged} detail${flagged === 1 ? ' needs' : 's need'} a check against the card.` : '';
        setScanStatus(`<strong>Some details were hard to read.</strong>${why} Check every detail against the card.`, 'warning');
      } else {
        setScanStatus('<strong>Card read.</strong> Check the details, then tap Verify.');
      }
      await finishScan(result.lowConfidence || flagged
        ? 'Some details were hard to read. Please check them.'
        : 'Details filled in. Please check them.', found);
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
      // A payment code, a Wi-Fi code or a single word: nothing about the visitor. The form is left
      // as it is and the scan screen says so (the code is still in front of the camera, so it isn't
      // scanned again by itself).
      if (!Object.values(result.fields || {}).some((v) => String(v || '').trim())) {
        hideLoader();
        setScanStatus('<strong>This QR code has no contact details.</strong> Scan the visiting card instead, or tap <strong>Manually</strong>.', 'warning');
        showToast('This QR code has no contact details', true);
        return;
      }
      const found = applyExtractedFields(result.fields || {}, method, rawText, result); // also records how it was scanned
      if (found || !state.rawScanText) state.rawScanText = rawText;
      markFieldWarnings(result.fieldWarnings);
      if (result.crawled) {
        setScanStatus('<strong>Company details taken from the website in the QR code.</strong> Check them.');
        message = 'Company details filled in from the website. Please check them.';
      } else if (result.crawlWarning) {
        setScanStatus(escapeHtml(result.crawlWarning), 'warning');
        message = 'QR code scanned. Please fill in the missing details.';
      } else {
        setScanStatus('<strong>QR code read.</strong> Check the details, then tap Verify.');
      }
      await finishScan(message, found);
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

  // A scan fills in only the empty boxes. A box that already holds something (typed, verified or
  // filled by an earlier scan, such as the front of the same card) is never replaced silently: when
  // this scan reads something else, it is listed over the form with Use and Use all. A scan that read
  // nothing changes nothing. Returns how many details this scan found.
  function applyExtractedFields(fields, method, rawText = '', meta = {}) {
    forgetWebsiteFetch(); // the last website's details are about what was on the form before this scan
    hideScanDiffs();
    const text = (v) => String(v || '').trim();
    const incoming = {
      contactName: text(fields.contactName),
      companyName: text(fields.companyName),
      // A WhatsApp link holds only a number: it is the mobile too when there is none yet.
      mobile: text(fields.mobile) || (!$('vMobile').value.trim() ? text(fields.whatsappNumber) : ''),
      whatsappNumber: text(fields.whatsappNumber),
      email: text(fields.email),
      designation: text(fields.designation),
      website: text(fields.website),
      address: text(foldAddressExtras(fields.address, [fields.city, fields.state, fields.country, fields.pincode])),
    };

    let found = 0;
    const diffs = [];
    const mobileBefore = $('vMobile').value.trim();
    const put = (f, value) => {
      $(f.id).value = value;
      $(f.id).removeAttribute('aria-invalid');
      state.fieldSources[f.key] = 'extracted'; // never silently 'verified'
    };
    TRACKED_FIELDS.forEach((f) => {
      if (f.key === 'whatsappNumber') return; // follows the mobile, below
      const val = fitBox($(f.id), incoming[f.key]);
      if (!val) return;
      found += 1;
      const cur = $(f.id).value.trim();
      if (!cur) put(f, val);
      else if (!sameDetail(f.key, cur, val)) diffs.push({ field: f, value: val });
    });
    // WhatsApp: "Same as mobile" keeps it on the mobile; a WhatsApp number of its own goes in an
    // empty box. One that differs from the number already there (its own, or the mobile while
    // "Same as mobile" is ticked) is listed with Use, which also unticks "Same as mobile".
    const wa = TRACKED_FIELDS.find((f) => f.key === 'whatsappNumber');
    const waVal = fitBox($('vWhatsappNumber'), incoming.whatsappNumber);
    const mobileNow = $('vMobile').value.trim();
    if (waVal) found += 1;
    if (waVal && !sameDetail('mobile', waVal, mobileNow)) {
      // Ticked, the WhatsApp number was the mobile as it was before this scan.
      const cur = $('vSameAsMobile').checked ? mobileBefore : $('vWhatsappNumber').value.trim();
      if (!cur) {
        $('vSameAsMobile').checked = false;
        put(wa, waVal);
      } else if (!sameDetail('mobile', cur, waVal)) diffs.push({ field: wa, value: waVal });
    } else if ($('vSameAsMobile').checked) {
      $('vWhatsappNumber').value = $('vMobile').value;
      if (mobileNow) state.fieldSources.whatsappNumber = state.fieldSources.mobile;
      else delete state.fieldSources.whatsappNumber;
    }
    scanDiffs = diffs;
    showScanDiffs();

    if (rawText) {
      $('rawScanSummaryBox').classList.remove('hidden');
      $('rawScanSummaryTitle').textContent = meta.crawled
        ? 'What the website in the QR code says'
        : (meta.lowConfidence
          ? 'What the card says (hard to read)'
          : `What the ${method === 'qr' ? 'QR code' : 'card'} says`);
      $('rawScanSummaryText').textContent = meta.crawlWarning ? `${meta.crawlWarning}\nRead: ${rawText}` : rawText;
    } else if (found) {
      $('rawScanSummaryBox').classList.add('hidden');
    }

    if (found || !hasNonEmptyDraftData()) state.scanMethodUsed = method;
    renderAllProvenanceBadges();
    saveDraft();
    return found;
  }

  // What a rescan read differently from what is already on the form: Use takes the scan's value.
  function hideScanDiffs() {
    scanDiffs = [];
    $('scanDiffResult').classList.add('hidden');
    $('scanDiffResult').innerHTML = '';
  }
  function showScanDiffs() {
    const box = $('scanDiffResult');
    if (!scanDiffs.length) { hideScanDiffs(); return; }
    box.innerHTML = `
      <div class="fetch-result-head">
        <b>The scan reads something else</b>
        <button type="button" class="fetch-result-close" data-scan-close aria-label="Close">&times;</button>
      </div>
      <p class="fetch-result-note">What is on the form is kept. Tap Use to take this scan's detail instead.</p>
      ${scanDiffs.map(({ field, value }) => `
        <div class="fetch-diff">
          <div class="fetch-diff-text">
            <span class="fetch-diff-label">${escapeHtml(fieldWord(field))}</span>
            <span class="fetch-diff-new">${escapeHtml(value)}</span>
            <span class="fetch-diff-old">You have: ${escapeHtml($(field.id).value.trim())}</span>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" data-scan-use="${field.key}">Use</button>
        </div>`).join('')}
      <div class="fetch-result-actions">
        ${scanDiffs.length > 1 ? '<button type="button" class="btn btn-secondary btn-sm" data-scan-use-all>Use all</button>' : ''}
        <button type="button" class="btn btn-ghost btn-sm" data-scan-close>Keep mine</button>
      </div>`;
    box.classList.remove('hidden');
  }
  $('scanDiffResult').addEventListener('click', (e) => {
    if (e.target.closest('[data-scan-close]')) { hideScanDiffs(); return; }
    const one = e.target.closest('[data-scan-use]');
    const all = e.target.closest('[data-scan-use-all]');
    if (!one && !all) return;
    const used = all ? scanDiffs : scanDiffs.filter((d) => d.field.key === one.dataset.scanUse);
    used.forEach(({ field, value }) => {
      $(field.id).value = value;
      $(field.id).removeAttribute('aria-invalid');
      state.fieldSources[field.key] = 'extracted';
      if (field.key === 'mobile' && $('vSameAsMobile').checked) {
        $('vWhatsappNumber').value = value;
        state.fieldSources.whatsappNumber = 'extracted';
      }
      if (field.key === 'whatsappNumber') $('vSameAsMobile').checked = sameDetail('mobile', value, $('vMobile').value);
    });
    renderAllProvenanceBadges();
    saveDraft();
    showToast(`Used the scan's ${used.map((d) => fieldWord(d.field, true)).join(', ')}`);
    // A row the form now already shows (e.g. WhatsApp after Use on Mobile with "Same as mobile") goes too.
    scanDiffs = scanDiffs.filter((d) => !used.includes(d)
      && !sameDetail(d.field.key === 'whatsappNumber' ? 'mobile' : d.field.key, $(d.field.id).value, d.value));
    showScanDiffs();
  });

  // ---- Fetch Info: read the company's website ----------------------------------------------------
  // Empty fields are filled from the site. A value already on the form (from the card or typed) is
  // never replaced without asking: where the website says something different, it is listed under
  // the Website field with a Use button. A website does not know who the visitor is, so name and
  // designation are only ever filled when empty.
  const FETCH_FIELDS = [
    { id: 'vCompanyName', key: 'companyName', label: 'Company' },
    { id: 'vContactName', key: 'contactName', label: 'Name', person: true },
    { id: 'vDesignation', key: 'designation', label: 'Designation', person: true },
    { id: 'vMobile', key: 'mobile', label: 'Phone' },
    { id: 'vEmail', key: 'email', label: 'Email' },
    { id: 'vAddress', key: 'address', label: 'Address' },
  ];
  const WEBSITE_RE = /^(https?:\/\/)?[^\s/@]+\.[a-z]{2,}(:\d+)?([/?#]\S*)?$/i;
  function sameDetail(key, a, b) {
    const x = String(a || '').trim();
    const y = String(b || '').trim();
    if (key === 'mobile') return x.replace(/\D/g, '').slice(-10) === y.replace(/\D/g, '').slice(-10);
    // Letters and digits of any script count (a Hindi or Gujarati name is compared, not emptied).
    const plain = (v) => v.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}@]+/gu, ' ').trim();
    return plain(x) === plain(y);
  }
  function siteName(u) {
    try { return new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`).hostname.replace(/^www\./, ''); } catch { return u; }
  }
  function setFetchedValue(field, value) {
    value = fitBox($(field.id), value);
    $(field.id).value = value;
    state.fieldSources[field.key] = 'extracted';
    if (field.key === 'mobile' && $('vSameAsMobile').checked) {
      $('vWhatsappNumber').value = value;
      state.fieldSources.whatsappNumber = 'extracted';
    }
  }
  // Closing the list also forgets its differences (fetchResult is declared near clearDraft()).
  function hideWebsiteResult() {
    $('websiteFetchResult').classList.add('hidden');
    $('websiteFetchResult').innerHTML = '';
    fetchResult.diffs = [];
  }
  function showWebsiteResult(added) {
    const box = $('websiteFetchResult');
    if (!fetchResult.diffs.length) { hideWebsiteResult(); return; }
    box.innerHTML = `
      <div class="fetch-result-head">
        <b>Different on ${escapeHtml(fetchResult.site)}</b>
        <button type="button" class="fetch-result-close" data-fetch-close aria-label="Close">&times;</button>
      </div>
      <p class="fetch-result-note">${added.length ? `Added ${escapeHtml(added.join(', '))}. ` : ''}Tap Use to take the website's detail instead of yours.</p>
      ${fetchResult.diffs.map(({ field, value }) => `
        <div class="fetch-diff">
          <div class="fetch-diff-text">
            <span class="fetch-diff-label">${escapeHtml(fieldWord(field))}</span>
            <span class="fetch-diff-new">${escapeHtml(value)}</span>
            <span class="fetch-diff-old">You have: ${escapeHtml($(field.id).value.trim())}</span>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" data-fetch-use="${field.key}">Use</button>
        </div>`).join('')}
      <div class="fetch-result-actions">
        ${fetchResult.diffs.length > 1 ? '<button type="button" class="btn btn-secondary btn-sm" data-fetch-use-all>Use all</button>' : ''}
        <button type="button" class="btn btn-ghost btn-sm" data-fetch-close>Keep mine</button>
      </div>`;
    box.classList.remove('hidden');
  }

  $('websiteFetchResult').addEventListener('click', (e) => {
    if (e.target.closest('[data-fetch-close]')) { hideWebsiteResult(); return; }
    const one = e.target.closest('[data-fetch-use]');
    const all = e.target.closest('[data-fetch-use-all]');
    if (!one && !all) return;
    const used = all ? fetchResult.diffs : fetchResult.diffs.filter((d) => d.field.key === one.dataset.fetchUse);
    used.forEach(({ field, value }) => setFetchedValue(field, value));
    renderAllProvenanceBadges();
    saveDraft();
    showToast(`Used the website's ${used.map((d) => fieldWord(d.field, true)).join(', ')}`);
    fetchResult.diffs = fetchResult.diffs.filter((d) => !used.includes(d));
    showWebsiteResult([]);
  });
  $('vWebsite').addEventListener('input', forgetWebsiteFetch);

  $('fetchWebsiteBtn').addEventListener('click', async () => {
    const rawUrl = $('vWebsite').value.trim();
    hideWebsiteResult();
    if (!rawUrl || !WEBSITE_RE.test(rawUrl)) {
      showToast(rawUrl ? 'Enter the website address, for example company.com' : 'Enter the website address first', true);
      $('vWebsite').focus();
      return;
    }
    const btn = $('fetchWebsiteBtn');
    // The answer can take 30 seconds. If the visitor or the address changes meanwhile (saved,
    // cleared, rescanned, another website typed), it belongs to nobody on the form: it is dropped.
    const run = ++fetchRun;
    btn.disabled = true;
    btn.textContent = 'Fetching...';
    // Some company sites take 20 seconds or more; say so, so it doesn't look stuck.
    const slow = setTimeout(() => { if (run === fetchRun) btn.textContent = 'Still reading...'; }, 6000);
    try {
      const res = await api('/api/scan/parse-text', {
        method: 'POST',
        body: JSON.stringify({ rawText: rawUrl, purpose: 'website' }),
      });
      if (run !== fetchRun) return;
      if (res.crawlWarning) {
        showToast(res.crawlWarning, true);
        return;
      }
      const f = res.fields || {};
      const found = { ...f, address: foldAddressExtras(f.address, [f.city, f.state, f.country, f.pincode]) };
      const added = [];
      const diffs = [];
      FETCH_FIELDS.forEach((field) => {
        const value = String(found[field.key] || '').trim();
        if (!value) return;
        const current = $(field.id).value.trim();
        if (!current) {
          setFetchedValue(field, value);
          added.push(fieldWord(field, true));
        } else if (!field.person && !sameDetail(field.key, current, value)) {
          diffs.push({ field, value });
        }
      });
      if (f.website) {
        $('vWebsite').value = f.website;
        state.fieldSources.website = state.fieldSources.website || 'extracted';
      }
      renderAllProvenanceBadges();
      saveDraft();
      fetchResult.site = siteName(f.website || rawUrl);
      fetchResult.diffs = diffs;
      showWebsiteResult(added);
      const site = fetchResult.site;
      if (diffs.length) showToast(added.length ? `Filled ${added.join(', ')}. Some details differ: see under Website.` : `${site} shows different details: see under Website.`);
      else if (added.length) showToast(`Filled ${added.join(', ')} from ${site}`);
      else if (FETCH_FIELDS.some((field) => String(found[field.key] || '').trim())) showToast(`Your details already match ${site}`);
      else showToast(`No contact details found on ${site}. Enter them by hand.`);
    } catch (err) {
      if (run === fetchRun) showToast(err.message, true);
    } finally {
      clearTimeout(slow);
      if (run === fetchRun) { // otherwise the button already belongs to the next visitor
        btn.disabled = false;
        btn.textContent = 'Fetch Info';
      }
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

  // A phone number that may be right (a foreign number, a landline, an odd length) gets a note once;
  // tapping Next again with the same numbers keeps them (phoneNotesShown).
  function showReviewAlert(lines, isNote) {
    const box = $('reviewValidationAlert');
    box.innerHTML = lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('');
    box.classList.toggle('is-note', Boolean(isNote));
    box.classList.remove('hidden');
  }

  $('goToProductsBtn').addEventListener('click', () => {
    const errBox = $('reviewValidationAlert');
    errBox.classList.add('hidden');
    errBox.classList.remove('is-note');
    TRACKED_FIELDS.forEach((f) => $(f.id).removeAttribute('aria-invalid'));
    $('vNotes').removeAttribute('aria-invalid');
    const errs = [];
    const wrong = [];
    const notes = [];

    const name = $('vContactName').value.trim();
    const company = $('vCompanyName').value.trim();
    const mobile = $('vMobile').value.trim();
    const email = $('vEmail').value.trim();

    // Each line starts with the box's name as it reads on the form, in sentence case.
    if (!name) { errs.push('Contact person name is required.'); wrong.push('vContactName'); }
    if (!company) { errs.push('Company name is required.'); wrong.push('vCompanyName'); }
    const mobileCheck = phoneCheck(mobile);
    if (!mobile) { errs.push('Mobile number is required.'); wrong.push('vMobile'); }
    else if (mobileCheck.error) { errs.push(`Mobile number: ${mobileCheck.error}`); wrong.push('vMobile'); }
    if (mobileCheck.note) notes.push(['vMobile', `Mobile number: ${mobileCheck.note}`]);
    // An empty WhatsApp box, or one copied from the mobile, is the mobile number already checked above.
    const waOwn = $('vWhatsappNumber').value.trim();
    const waCheck = waOwn && !($('vSameAsMobile').checked && waOwn === mobile) ? phoneCheck(waOwn) : {};
    if (waCheck.error) { errs.push(`WhatsApp number: ${waCheck.error}`); wrong.push('vWhatsappNumber'); }
    if (waCheck.note) notes.push(['vWhatsappNumber', `WhatsApp number: ${waCheck.note}`]);
    if (email && !EMAIL_RE.test(email)) { errs.push('Email format is invalid.'); wrong.push('vEmail'); }
    // Longer than the server takes (a value kept from before the boxes had their limits).
    Object.entries(CAPTURE_LIMITS).forEach(([id, key]) => {
      const len = $(id).value.trim().length;
      if (len <= TEXT_LIMITS[key]) return;
      const label = fieldWord(TRACKED_FIELDS.find((f) => f.id === id) || { label: 'Notes' });
      errs.push(`${label} is too long: ${len} characters, the most is ${TEXT_LIMITS[key]}.`);
      wrong.push(id);
    });

    if (errs.length > 0) {
      showReviewAlert(errs);
      wrong.forEach((id) => $(id).setAttribute('aria-invalid', 'true'));
      $(wrong[0]).focus();
      return;
    }
    const noteKey = JSON.stringify(notes.map(([id]) => [id, $(id).value.trim()]));
    if (notes.length && noteKey !== phoneNotesShown) {
      phoneNotesShown = noteKey;
      showReviewAlert([...notes.map(([, text]) => text), 'If it is right, tap Next again to keep it.'], true);
      $(notes[0][0]).focus();
      return;
    }
    goToStep(5);
  });

  $('backToReviewBtn').addEventListener('click', () => goToStep(4));
  $('backToProductsBtn').addEventListener('click', () => goToStep(5));

  // SCREEN 5: Active Product Catalogue & Selection
  // Each request gives up after `ms`. An answer cut off on the way is not an empty catalogue: it
  // fails, so the start-up tries again instead of opening the app without products.
  async function loadCatalog(ms) {
    const [catData, prodData] = await Promise.all([
      apiWithin(ms, '/api/categories?activeOnly=true'),
      apiWithin(ms, '/api/products?activeOnly=true'),
    ]);
    if (!Array.isArray(catData.categories) || !Array.isArray(prodData.products)) throw new Error('The product list did not load');
    state.categories = catData.categories;
    state.products = prodData.products;
    renderCategoryPills();
    renderProductList();
  }

  function renderCategoryPills() {
    const wrap = $('categoryPills');
    wrap.innerHTML = '';

    const allPill = document.createElement('button');
    allPill.type = 'button';
    allPill.className = `pwa-cat-pill ${state.selectedCategory === '' ? 'active' : ''}`;
    allPill.textContent = 'All products';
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
            <input type="number" inputmode="numeric" min="1" max="${QTY_MAX}" step="1" value="${sel.quantity}" class="form-control qty-input" aria-label="Quantity" />
            <button type="button" class="rep-qty-btn qty-inc" aria-label="Increase quantity">+</button>
            <input type="text" maxlength="${NOTE_MAX}" placeholder="Note, e.g. size or colour" value="${escapeHtml(sel.requirement_notes)}" class="form-control req-input" aria-label="Note for this product" />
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
          sel.quantity = Math.min(QTY_MAX, sel.quantity + 1);
          renderProductList();
          saveDraft();
        });
        // A quantity stays between 1 and 100000 (what the server takes); a bigger one is brought down.
        card.querySelector('.qty-input').addEventListener('change', (e) => {
          const typed = Math.floor(Number(e.target.value) || 1);
          sel.quantity = Math.min(QTY_MAX, Math.max(1, typed));
          e.target.value = sel.quantity;
          if (typed > QTY_MAX) showToast(`The most for one product is ${QTY_MAX}.`);
          updateSelectedSummary();
          saveDraft();
        });
        limitBox(card.querySelector('.req-input'), NOTE_MAX);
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

  // The server found this visitor at this exhibition already. The salesperson's own earlier visitor
  // (any visitor, for an admin) can be opened; another salesperson's is named only by its code.
  // Answers 'save' (a new, separate enquiry), 'open' or 'cancel'.
  // Neither choice loses anything, so nothing is drawn in red (tone 'neutral': the "leave" button is
  // the main one, the "keep" button the plain one), and the keyboard starts on the main one (focus
  // 'leave'). Another salesperson's visitor can't be opened, so saving a new enquiry is the way on
  // and the main button. One's own visitor is most likely the same person back again: opening the
  // enquiry already saved is the safe main button, and a second enquiry the plain one.
  async function askAboutDuplicate(err) {
    const dup = (err.data && err.data.duplicate) || {};
    const what = (/same (mobile number|email)/.exec(err.message || '') || [])[1] || 'details';
    const code = dup.enquiry_code ? ` (${dup.enquiry_code})` : '';
    if (dup.registered_by_other || !dup.id) {
      const answer = await window.LiscoUnsaved.ask({
        title: 'Registered by another salesperson',
        text: `A visitor with the same ${what} is already registered at this exhibition by another salesperson${code}. You can still save this visit as a new, separate enquiry.`,
        leave: 'Save as new enquiry',
        keep: 'Cancel',
        tone: 'neutral',
        focus: 'leave',
      });
      return answer === true ? 'save' : 'cancel';
    }
    const who = [dup.contact_name, dup.company_name].filter((v) => String(v || '').trim()).join(', ') || 'an earlier visitor';
    const when = IST.date(dup.created_at);
    const answer = await window.LiscoUnsaved.ask({
      title: 'Visitor already saved',
      text: `A visitor with the same ${what} is already registered at this exhibition: ${who}${code}${when ? `, saved on ${when}` : ''}. Open that enquiry, or save this visit as a new, separate one.`,
      leave: 'Open existing enquiry',
      keep: 'Save as new enquiry',
      tone: 'neutral',
      focus: 'leave',
    });
    if (answer === true) return 'open';
    return answer === 'keep' ? 'save' : 'cancel';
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
          btn.textContent = 'Save enquiry';
          const choice = await askAboutDuplicate(err);
          if (choice === 'open') openMyEnquiryDetail(Number(err.data.duplicate.id), err.data.duplicate.enquiry_code);
          if (choice !== 'save') return;
          btn.textContent = 'Saving...';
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

  $('newEnquiryBtn').addEventListener('click', () => startCapture('ocr'));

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
      // Chats' own requests find an ended sign-in too (an account turned off): signed out the same way.
      onSessionEnded: (msg) => { if (state.token) sessionEnded(msg || ''); },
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
      onCurrentChange: chatChanged,
    });
    chatsUi.mounted = true;
  }

  // A chat opened from the Chats list is one step on from the list: Back (or the chat's own back
  // arrow) returns to it. A chat that could not be opened leaves no step of its own behind.
  function chatChanged(id) {
    if (state.activeTab !== 'chats') return;
    const path = tabPath('chats', id);
    if (path === window.location.pathname) {
      state.appPath = path;
      return;
    }
    if (id) {
      window.history.pushState({ chat: Number(id), fromList: true }, '', path + window.location.hash);
      state.appPath = path;
    } else if (window.history.state?.fromList) {
      skipNextPop = true; // the list is the entry before this one
      window.history.back();
      state.appPath = path;
    } else {
      setAppUrl(path, 'replace');
    }
  }

  // A chat opened from elsewhere (an enquiry, the details, the success screen, Notifications) is one
  // step from there, so one Back returns. From the details sheet it takes over the sheet's step.
  function openChat(id) {
    const chatId = Number(id);
    document.querySelectorAll('.docs-overlay [data-act="close"]').forEach((b) => b.click());
    let replace = false;
    if (sheetOpen()) {
      $('spDetailModalBackdrop').classList.remove('open');
      replace = Boolean(window.history.state?.sheet);
    }
    const path = tabPath('chats', chatId);
    // Already on the Chats list (an alert opened the chat there): Back returns to the list.
    const fromList = !replace && state.activeTab === 'chats' && window.location.pathname === tabPath('chats');
    if (path !== window.location.pathname || replace) {
      window.history[replace ? 'replaceState' : 'pushState']({ chat: chatId, fromList }, '', path + window.location.hash);
    }
    state.appPath = path;
    switchTab('chats', { url: null });
    window.LiscoInbox.open(chatId);
  }

  function loadAppNotifications() {
    return window.LiscoInbox.renderNotifications($('notifMount'), { onOpen: openChat, mode: 'app' });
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
    else text = forStall(st?.error) || 'Not sent.';
    const [badgeWord, cls] = WELCOME_LABEL[status] || ['not sent', 'badge-gray'];
    const badgeLabel = badgeWord.replace(/^./, (c) => c.toUpperCase());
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
        // A number is found by its digits however it was saved or typed ("98765 43210", "+91 9876543210").
        const phoneDigits = /^[\d\s+\-().\/]+$/.test(q) ? q.replace(/\D/g, '') : '';
        const tail = phoneDigits.length > 10 ? phoneDigits.slice(-10) : phoneDigits;
        const byPhone = tail.length >= 4 && `${e.mobile || ''}|${e.whatsapp_number || ''}`.replace(/[\s+\-().\/]/g, '').includes(tail);
        if (!hay.includes(q) && !byPhone) return false;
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
  const CRUMB_FROM = { home: 'Home', history: 'Enquiries', followups: 'Follow-ups', notifications: 'Notifications', chats: 'Chats', account: 'Account', capture: 'New enquiry' };
  function setDetailCrumbs(code, editing, backToEnquiry) {
    const from = CRUMB_FROM[state.activeTab] || 'Enquiries';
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
      <div id="spFollowups" class="sp-fu"></div>
      <div class="detail-head"><h4>Quotes &amp; invoices</h4></div>
      <div id="spDocsPanel"></div>`;
    window.LiscoFollowups.renderSection(body.querySelector('#spFollowups'), {
      enquiry: { id: Number(en.id), code: en.enquiry_code, name: en.contact_name || '', company: en.company_name || '', salesperson_id: Number(en.salesperson_id) || null },
    });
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
              ? `<textarea id="ed_${f.key}" class="form-control" rows="3" maxlength="${TEXT_LIMITS[f.key]}" placeholder="${f.placeholder || ''}">${escapeHtml(en[f.key] || '')}</textarea>`
              : `<input type="${f.type}" id="ed_${f.key}" class="form-control" maxlength="${TEXT_LIMITS[f.key]}" placeholder="${f.placeholder || ''}" value="${escapeHtml(en[f.key] || '')}" />`}
            <div class="field-error hidden" id="err_${f.key}" style="font-size:11.5px; color:var(--status-danger-text); margin-top:3px;"></div>
            ${f.type === 'tel' ? `<div class="field-note hidden" id="note_${f.key}" role="status"></div>` : ''}
          </div>`).join('')}
        <div class="sheet-save">
          <button type="submit" class="btn btn-primary" id="saveEnqEditsBtn">Save changes</button>
          <button type="button" class="btn btn-secondary" id="cancelEnqEditsBtn" data-guard-close>Cancel</button>
        </div>
      </form>`;
    EDITABLE_ENQUIRY_FIELDS.forEach((f) => limitBox($(`ed_${f.key}`), TEXT_LIMITS[f.key]));
    $('cancelEnqEditsBtn').addEventListener('click', () => renderMyEnquiryDetail(en));
    const notes = { shown: '' }; // the numbers whose note was shown: Save again keeps them
    // What each box was filled with: only what the person changed is sent.
    notes.filled = Object.fromEntries(EDITABLE_ENQUIRY_FIELDS.map((f) => [f.key, $(`ed_${f.key}`).value.trim()]));
    // A WhatsApp number that is only a copy of the mobile follows the mobile as it is corrected, so
    // the form shows what will be saved. Once the person types in the WhatsApp box it is theirs, and
    // it is saved as typed, even when that is the old number.
    const mobileBox = $('ed_mobile');
    const waBox = $('ed_whatsapp_number');
    if (mobileBox && waBox) {
      // notes.waFollows: the box is still only a copy, so Save leaves it to the server, which moves
      // the WhatsApp number only while it is still a copy there too (someone else's change stays).
      notes.waFollows = Boolean(notes.filled.whatsapp_number) && sameDetail('mobile', notes.filled.whatsapp_number, notes.filled.mobile);
      waBox.addEventListener('input', () => { notes.waFollows = false; notes.waTyped = true; });
      mobileBox.addEventListener('input', () => { if (notes.waFollows) waBox.value = mobileBox.value; });
    }
    $('editEnqForm').addEventListener('submit', (ev) => {
      ev.preventDefault();
      saveEnquiryEdits(en, notes);
    });
  }

  // The same rules as the capture form and the server: phone numbers have no letters and 7 to 15
  // digits (an unusual one gets a note, and Save again keeps it), the server's email rule, and the
  // server's lengths.
  // Only the details the person changed are sent. An untouched WhatsApp number that was only a copy
  // of the mobile then follows a corrected mobile on the server, so the welcome message and new
  // chats go to the right phone; one typed here (or cleared, so the mobile is used) is kept as typed.
  // Nor does a save put back a detail someone else changed meanwhile.
  async function saveEnquiryEdits(en, notes = { shown: '' }) {
    const payload = {};
    const filled = notes.filled || {};
    let firstInvalid = null;
    const noted = [];
    EDITABLE_ENQUIRY_FIELDS.forEach((f) => {
      const input = $(`ed_${f.key}`);
      const errEl = $(`err_${f.key}`);
      const noteEl = $(`note_${f.key}`);
      const val = input.value.trim();
      const changed = f.key === 'whatsapp_number' && notes.waFollows
        ? false
        : !(f.key in filled) || val !== filled[f.key] || (f.key === 'whatsapp_number' && Boolean(notes.waTyped));
      errEl.classList.add('hidden');
      if (noteEl) noteEl.classList.add('hidden');
      input.removeAttribute('aria-invalid');
      let msg = '';
      if (f.required && !val) {
        msg = `${fieldWord(f)} is required`;
      } else if (val.length > TEXT_LIMITS[f.key]) {
        msg = `Too long: ${val.length} characters, the most is ${TEXT_LIMITS[f.key]}`;
      } else if (f.key === 'email' && val && !EMAIL_RE.test(val)) {
        msg = 'Enter a valid email address';
      } else if ((f.key === 'mobile' || f.key === 'whatsapp_number') && val) {
        const digits = val.replace(/\D/g, '');
        if (/\p{L}/u.test(val)) msg = 'Letters are not allowed in a phone number';
        else if (digits.length < 7 || digits.length > 15) msg = 'Enter 7 to 15 digits';
        // A number left as it was is not asked about again, nor a WhatsApp copy of the mobile (the
        // note shows under the mobile).
        else if (phoneCheck(val).note && noteEl && changed
          && !(f.key === 'whatsapp_number' && !notes.waTyped && sameDetail('mobile', val, $('ed_mobile').value))) {
          noteEl.textContent = `${phoneCheck(val).note} If it is right, tap Save again.`;
          noteEl.classList.remove('hidden');
          noted.push([f.key, val]);
        }
      }
      if (msg) {
        errEl.textContent = msg;
        errEl.classList.remove('hidden');
        input.setAttribute('aria-invalid', 'true');
        if (!firstInvalid) firstInvalid = input;
      }
      if (changed) payload[f.key] = val;
    });
    if (firstInvalid) {
      firstInvalid.focus();
      return;
    }
    const noteKey = JSON.stringify(noted);
    if (noted.length && noteKey !== notes.shown) {
      notes.shown = noteKey;
      $(`ed_${noted[0][0]}`).focus();
      return;
    }
    if (!Object.keys(payload).length) { // only spaces changed: nothing to save
      renderMyEnquiryDetail(en);
      showToast('Nothing was changed');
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
        box.textContent = forStall(err.message);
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
              <div class="rep-qty-error hidden" data-qty-error="${i}" role="alert"></div>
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

    // A quantity box holding something that can't be saved (0, blank, negative, a fraction, over
    // 100000) says so under its line, and Save stops there: nothing is dropped without a word.
    const qtyBad = new Set();
    const showQtyError = (idx, bad) => {
      const input = body.querySelector(`.rep-prod-qty[data-idx="${idx}"]`);
      const note = body.querySelector(`[data-qty-error="${idx}"]`);
      if (bad) qtyBad.add(idx); else qtyBad.delete(idx);
      if (input) {
        if (bad) input.setAttribute('aria-invalid', 'true');
        else input.removeAttribute('aria-invalid');
      }
      if (note) {
        note.textContent = bad ? `Enter a whole number from 1 to ${QTY_MAX}.` : '';
        note.classList.toggle('hidden', !bad);
      }
    };

    const render = () => {
      qtyBad.clear();
      body.innerHTML = repProductLinesHtml(lines);
      $('repProdTotal').innerHTML = repProductTotals(lines);
      const differs = linesKey() !== startKey;
      window.LiscoSaveState?.ready($('repProdForm'), differs);
      // Added or removed lines are an edit: closing asks first.
      if (differs && window.LiscoUnsaved) window.LiscoUnsaved.mark($('repProdForm'));

      const clampQty = (idx, value) => {
        const line = lines[idx];
        if (!line) return;
        const v = Math.round(Number(value));
        line.quantity = Number.isFinite(v) && v >= 1 ? Math.min(v, QTY_MAX) : 1;
        const input = body.querySelector(`.rep-prod-qty[data-idx="${idx}"]`);
        if (input) input.value = line.quantity;
        showQtyError(idx, false);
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
      body.querySelectorAll('.rep-prod-qty').forEach((inp) => {
        const check = (strict) => {
          const i = Number(inp.dataset.idx);
          const raw = String(inp.value).trim();
          const v = Number(raw);
          const ok = raw !== '' && Number.isInteger(v) && v >= 1 && v <= QTY_MAX;
          if (ok) {
            lines[i].quantity = v;
            $('repProdTotal').innerHTML = repProductTotals(lines);
          }
          // While typing, an empty box is left alone; leaving it empty is not.
          if (ok || strict || raw !== '') showQtyError(i, !ok);
        };
        inp.addEventListener('input', () => check(false));
        inp.addEventListener('change', () => check(true));
        inp.addEventListener('blur', () => check(true));
      });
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
        body.querySelectorAll('.rep-prod-qty').forEach((inp) => {
          const raw = String(inp.value).trim();
          const v = Number(raw);
          showQtyError(Number(inp.dataset.idx), !(raw !== '' && Number.isInteger(v) && v >= 1 && v <= QTY_MAX));
        });
        const badIdx = [...qtyBad].sort((a, b) => a - b)[0];
        const bad = badIdx !== undefined ? lines[badIdx]
          : lines.find((l) => !Number.isInteger(Number(l.quantity)) || Number(l.quantity) < 1 || Number(l.quantity) > QTY_MAX);
        if (bad) {
          errBox.textContent = `Check the quantity for ${bad.product_name}.`;
          errBox.classList.remove('hidden');
          const input = body.querySelector(`.rep-prod-qty[data-idx="${lines.indexOf(bad)}"]`);
          if (input) input.focus();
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
          errBox.textContent = forStall(err.message);
          errBox.classList.remove('hidden');
          btn.disabled = false;
          btn.textContent = 'Save products';
        }
      });
    };

    render();
  }

  // The sheet is in the address (?enquiry=<id>), so a refresh opens it again. opts.restore: opened
  // by that refresh (or Forward), with the screen itself as the entry under it.
  async function openMyEnquiryDetail(id, code, opts = {}) {
    const backdrop = $('spDetailModalBackdrop');
    const body = $('spDetailModalBody');
    // Name the record straight away so the sheet never shows the previous enquiry's code while loading.
    setDetailCrumbs(code || 'Enquiry');
    body.innerHTML = '<div class="skeleton-line"></div><div class="skeleton-line" style="width:70%;"></div>';
    if (!sheetOpen()) {
      detailOpener = document.activeElement;
      const here = addressWith('enquiry', null);
      const url = addressWith('enquiry', id);
      sheetUrl = url;
      if (!opts.restore) window.history.pushState({ sheet: true }, '', url);
      else if (!window.history.state?.sheet) {
        window.history.replaceState(window.history.state, '', here);
        window.history.pushState({ sheet: true }, '', url);
      }
    }
    backdrop.classList.add('open');
    body.scrollTop = 0;
    // Keyboard and screen-reader users start inside the sheet.
    setTimeout(() => { if (sheetOpen() && !backdrop.contains(document.activeElement)) $('spDetailModalClose').focus({ preventScroll: true }); }, 40);
    try {
      const { enquiry: en } = await api(`/api/enquiries/${id}`);
      renderMyEnquiryDetail(en);
    } catch (err) {
      body.innerHTML = `<div style="color:var(--status-danger-text); font-size:13px;">${escapeHtml(forStall(err.message))}</div>`;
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
