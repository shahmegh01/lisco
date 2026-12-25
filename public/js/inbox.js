// LISCO inbox: WhatsApp and email conversations, shared by the admin and the salesperson app.
//
//   LiscoInbox.init({ token, toast, user, onOpenEnquiry, onNewDocument, onSessionEnded })   once, after sign-in
//     onSessionEnded(message): the server said the sign-in has ended (turned off, signed out
//     elsewhere); called once for that sign-in, with the server's words ('' if it gave none)
//   LiscoInbox.mount(element, { mode: 'admin' | 'app', channel: null | 'whatsapp' | 'email' })
//   LiscoInbox.open(conversationId)        show one conversation
//   LiscoInbox.showList({ channel, status, tab, exhibition })   a channel's list with these settings
//   LiscoInbox.live.on(fn)                 badge numbers ({ unread, unreadByChannel, open, notifications })
//   LiscoInbox.renderNotifications(element, { onOpen, mode: 'app' })
(() => {
  const cfg = { token: () => '', toast: () => {}, user: null, onOpenEnquiry: null, onNewDocument: null, onSessionEnded: null };
  const S = {
    root: null, mode: 'admin', channel: null, tab: 'all', status: 'open', q: '', label: '', exhibition: '', exhibitions: [], unreadOnly: false,
    assignee: '', // filter: '' anyone, 'none' unassigned, or a person's id (admins)
    list: [], hasMore: false, offset: 0, current: null, detail: null, messages: [], hasOlder: false,
    labels: [], canned: [], cannedLoaded: false, templates: null, people: [], peopleFor: null, peopleReq: null, team: null,
    composer: 'reply', files: [], drafts: {}, showDetails: false,
    sending: new Set(), // "<chat id>:<tab>" while a reply or note from that tab is being sent
    summary: null, blobUrls: new Map(), loadingList: false, narrow: false, openSeq: 0, listSeq: 0,
  };

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = (name, cls = 'icon') => (window.LeadProIcon ? window.LeadProIcon(name, cls) : '');
  const $ = (sel, el = S.root) => (el ? el.querySelector(sel) : null);
  const $$ = (sel, el = S.root) => (el ? Array.from(el.querySelectorAll(sel)) : []);
  const isAdmin = () => cfg.user && cfg.user.role === 'admin';
  // Only admins can open Settings, so the server's "See Settings › Channels" hint is reworded for everyone else.
  function forReader(msg) {
    if (typeof msg !== 'string' || isAdmin()) return msg;
    return msg.replace(/\s*See Settings\s*[›>]\s*Channels\.?/g, ' Ask your admin to set it up.').trim();
  }
  // Admins start new chats from the admin inbox ("New chat").
  const canStart = () => isAdmin() && S.mode === 'admin';

  // The thread pane when no conversation is open.
  function emptyThreadHtml() {
    return `<div class="lx-empty-state">
      <div class="lx-empty-icon">${icon('chat')}</div>
      <h3>Choose a conversation</h3>
      <p>WhatsApp chats and emails with your visitors appear here as they arrive.</p>
      ${canStart() ? `<button type="button" class="lx-btn lx-btn-secondary lx-empty-new" data-new-chat>${icon('plus', 'icon')}Start a new chat</button>` : ''}
    </div>`;
  }

  function linkify(text) {
    return esc(text).replace(/\bhttps?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/g, (url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`)
      .replace(/\n/g, '<br>');
  }

  function initials(name) {
    const parts = String(name || '?').replace(/^\+/, '').trim().split(/\s+/).filter(Boolean);
    return ((parts[0] || '?')[0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
  }

  function fmtTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
    const y = new Date(now);
    y.setDate(now.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return 'Yesterday';
    return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
  }

  function fmtDay(iso) {
    const d = new Date(iso);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return 'Today';
    const y = new Date(now);
    y.setDate(now.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return 'Yesterday';
    return d.toLocaleDateString('en-IN', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });
  }

  function fmtClock(iso) {
    return iso ? new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) : '';
  }

  function fmtSize(n) {
    if (n > 1048576) return `${(n / 1048576).toFixed(1)} MB`;
    if (n > 1024) return `${Math.round(n / 1024)} KB`;
    return `${n} B`;
  }

  function contactTitle(c) {
    return c.contactName || c.companyName || (c.contactPhone && (String(c.contactPhone).startsWith('+') ? c.contactPhone : `+${c.contactPhone}`)) || c.contactEmail || 'Visitor';
  }

  const channelName = (ch) => (ch === 'email' ? 'Email' : 'WhatsApp');
  const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';

  // A live update draws part of the chat screen again (the list, the chat's header, its messages,
  // the reply box, the contact panel) while the person may be typing. The focus is never taken:
  // anywhere outside `box` it is left alone; inside it, it goes back to the same control (the same
  // element when it was kept, else the one with the same id or data-* key), with the same caret and
  // selection in a text box, or to `fallback()` when that control is gone.
  function focusKey(el) {
    const q = (v) => (window.CSS && CSS.escape ? CSS.escape(v) : String(v).replace(/["\\]/g, '\\$&'));
    if (el.id) return `#${q(el.id)}`;
    const attrs = Array.from(el.attributes).filter((a) => a.name.startsWith('data-'));
    if (!attrs.length && el.tagName === 'A' && el.getAttribute('href')) return `a[href="${q(el.getAttribute('href'))}"]`;
    return attrs.length ? el.tagName.toLowerCase() + attrs.map((a) => `[${a.name}="${q(a.value)}"]`).join('') : null;
  }

  function keepFocus(box, redraw, fallback) {
    const a = document.activeElement;
    if (!box || !a || a === document.body || !box.contains(a)) { redraw(); return; }
    const key = focusKey(a);
    const sel = typeof a.value === 'string' && typeof a.selectionStart === 'number'
      ? { value: a.value, start: a.selectionStart, end: a.selectionEnd, dir: a.selectionDirection, top: a.scrollTop } : null;
    redraw();
    let el = a.isConnected && box.contains(a) ? a : null;
    if (!el && key) { try { el = box.querySelector(key); } catch { el = null; } }
    if (!el && fallback) el = fallback();
    if (!el || typeof el.focus !== 'function') return;
    if (document.activeElement !== el) el.focus({ preventScroll: true });
    if (sel && el.value === sel.value && typeof el.setSelectionRange === 'function') {
      try { el.setSelectionRange(sel.start, sel.end, sel.dir || 'none'); } catch { /* not a text box */ }
      el.scrollTop = sel.top;
    }
  }

  // The unsaved-changes guard (unsaved.js) asks "keep editing or leave?" while a reply or note is typed.
  const unsaved = () => window.LiscoUnsaved || null;
  function markEdited(el) {
    const U = unsaved();
    if (el && U && U.mark) U.mark(el);
  }
  // True when nothing typed would be lost, or the person chose to leave it.
  async function confirmLeave() {
    const U = unsaved();
    if (!U || !U.isDirty || !U.isDirty()) return true;
    return (await U.ask()) === true;
  }

  // A salesperson only sees the chats given to them; an old link or notification may point elsewhere.
  const GIVEN_AWAY = 'This chat was given to someone else, so you can no longer open it.';

  // The server said the sign-in a request was sent with has ended (the account was turned off, or
  // it was signed out elsewhere). The page is told once for that sign-in, with the server's words,
  // so it can sign out and say why; not for a sign-in made since the request was sent.
  let endedToken = '';
  function sessionEnded(sent, message) {
    if (!sent || sent !== cfg.token() || sent === endedToken) return;
    endedToken = sent;
    if (typeof cfg.onSessionEnded !== 'function') return;
    try { cfg.onSessionEnded(typeof message === 'string' ? message : ''); } catch { /* the page's own handler */ }
  }
  const errorText = (res) => res.json().then((d) => (d && d.error) || '').catch(() => '');

  async function api(path, opts = {}) {
    const sent = cfg.token();
    const headers = { Authorization: `Bearer ${sent}` };
    let body = opts.body;
    if (body && !(body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    const res = await fetch(path, { method: opts.method || 'GET', headers, body });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) sessionEnded(sent, data && data.error);
    if (!res.ok && !opts.allowError) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  async function blobUrl(attId) {
    if (S.blobUrls.has(attId)) return S.blobUrls.get(attId);
    const sent = cfg.token();
    const res = await fetch(`/api/inbox/attachments/${attId}`, { headers: { Authorization: `Bearer ${sent}` } });
    if (res.status === 401) sessionEnded(sent, await errorText(res));
    if (!res.ok) throw new Error('File not available');
    const url = URL.createObjectURL(await res.blob());
    S.blobUrls.set(attId, url);
    return url;
  }

  async function downloadAttachment(att) {
    try {
      const url = await blobUrl(att.id);
      const a = document.createElement('a');
      a.href = url;
      a.download = att.fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (err) {
      cfg.toast(err.message, true);
    }
  }

  async function openAttachment(att) {
    try {
      const url = await blobUrl(att.id);
      window.open(url, '_blank', 'noopener');
    } catch (err) {
      cfg.toast(err.message, true);
    }
  }

  // ---------------------------------------------------------------------------
  // Live updates: one authenticated event stream per page, plus badge numbers.
  // ---------------------------------------------------------------------------
  const live = {
    listeners: new Set(),
    eventListeners: new Set(),
    controller: null,
    retry: 1000,
    summaryTimer: null,
    on(fn) { this.listeners.add(fn); if (S.summary) fn(S.summary); return () => this.listeners.delete(fn); },
    onEvent(fn) { this.eventListeners.add(fn); return () => this.eventListeners.delete(fn); },
    async refreshSummary() {
      try {
        S.summary = await api('/api/inbox/summary');
        this.listeners.forEach((fn) => { try { fn(S.summary); } catch { /* listener error */ } });
      } catch { /* signed out or offline */ }
    },
    scheduleSummary() {
      clearTimeout(this.summaryTimer);
      this.summaryTimer = setTimeout(() => this.refreshSummary(), 400);
    },
    async connect() {
      this.disconnect();
      if (!cfg.token()) return;
      const controller = new AbortController();
      this.controller = controller;
      this.refreshSummary();
      try {
        const sent = cfg.token();
        const res = await fetch('/api/inbox/stream', { headers: { Authorization: `Bearer ${sent}` }, signal: controller.signal });
        if (res.status === 401) sessionEnded(sent, await errorText(res));
        if (!res.ok || !res.body) throw new Error('stream');
        this.retry = 1000;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const dataLine = chunk.split('\n').find((l) => l.startsWith('data: '));
            const isInbox = chunk.split('\n').some((l) => l === 'event: inbox');
            if (isInbox && dataLine) {
              try { handleEvent(JSON.parse(dataLine.slice(6))); } catch { /* bad event */ }
            }
          }
        }
      } catch (err) {
        if (controller.signal.aborted) return;
      }
      if (this.controller !== controller || controller.signal.aborted) return;
      setTimeout(() => this.connect(), this.retry);
      this.retry = Math.min(this.retry * 2, 30000);
    },
    disconnect() {
      if (this.controller) this.controller.abort();
      this.controller = null;
    },
  };

  let listTimer = null;
  function scheduleListReload() {
    clearTimeout(listTimer);
    listTimer = setTimeout(() => { if (S.root && document.body.contains(S.root)) loadList(false); }, 350);
  }

  let threadTimer = null;
  function scheduleThreadReload() {
    clearTimeout(threadTimer);
    threadTimer = setTimeout(() => { if (S.current) refreshThread(); }, 250);
  }

  function handleEvent(ev) {
    live.eventListeners.forEach((fn) => { try { fn(ev); } catch { /* listener */ } });
    live.scheduleSummary();
    if (ev.type === 'notification') {
      alertUser(ev);
      return;
    }
    if (ev.type === 'read') return;
    if (S.root) scheduleListReload();
    if (S.current && Number(ev.conversationId) === Number(S.current)) {
      if (ev.type === 'conversation.updated') {
        // Handed to someone else: a salesperson can no longer see it.
        if (!isAdmin() && ev.assigneeId !== Number(cfg.user.id)) {
          cfg.toast(ev.assigneeId ? GIVEN_AWAY : 'This chat is no longer assigned to you, so you can no longer open it.');
          closeThread();
          return;
        }
        loadDetail(S.current).catch(() => {});
      } else {
        scheduleThreadReload();
      }
    }
  }

  // Sound and desktop alert for new messages, mentions and assignments.
  let audioCtx = null;
  function beep() {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = 'sine';
      o.frequency.value = 880;
      g.gain.setValueAtTime(0.0001, audioCtx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.15, audioCtx.currentTime + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.35);
      o.connect(g).connect(audioCtx.destination);
      o.start();
      o.stop(audioCtx.currentTime + 0.4);
    } catch { /* no audio */ }
  }

  const prefs = {
    get sound() { return localStorage.getItem('lisco_inbox_sound') !== 'off'; },
    set sound(v) { localStorage.setItem('lisco_inbox_sound', v ? 'on' : 'off'); },
  };

  async function alertUser(ev) {
    const viewing = S.current && Number(ev.conversationId) === Number(S.current) && document.visibilityState === 'visible';
    if (viewing) return;
    if (prefs.sound) beep();
    if ('Notification' in window && Notification.permission === 'granted' && document.visibilityState !== 'visible') {
      try {
        const data = await api('/api/inbox/notifications?limit=1');
        const n = data.notifications[0];
        if (n) await showAlert(n);
      } catch { /* ignore */ }
    }
  }

  // Phones (Android) only show alerts through the service worker; desktop browsers allow both.
  async function showAlert(n) {
    const options = { body: n.body, tag: `lisco-${n.id}`, data: { conversationId: n.conversationId || null, url: window.location.pathname } };
    const reg = navigator.serviceWorker && navigator.serviceWorker.controller ? await navigator.serviceWorker.getRegistration() : null;
    if (reg && reg.showNotification) { await reg.showNotification('LISCO', options); return; }
    const note = new Notification('LISCO', options);
    note.onclick = () => { window.focus(); if (n.conversationId) openFromOutside(n.conversationId); note.close(); };
  }
  // A tapped alert shown by the service worker asks this page to open its chat.
  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data && e.data.type === 'lisco-open-conversation' && Number(e.data.id) > 0) openFromOutside(Number(e.data.id));
    });
  }

  let outsideOpener = null;
  function openFromOutside(id) {
    if (outsideOpener) outsideOpener(id);
    else open(id);
  }

  // ---------------------------------------------------------------------------
  // Layout
  // ---------------------------------------------------------------------------
  function mount(el, opts = {}) {
    S.root = el;
    S.mode = opts.mode || 'admin';
    S.channel = opts.channel || null;
    outsideOpener = opts.onOpenFromNotification || null;
    S.onCurrent = opts.onCurrentChange || null;
    S.onChannel = opts.onChannelChange || null;
    // A reload keeps the list as it was: tab, status, search and filters (and, in the phone app, the channel chip).
    const saved = readListState(S.channel);
    applyListState(saved);
    if (!S.onChannel && !opts.channel && saved && ['whatsapp', 'email'].includes(saved.channel)) S.channel = saved.channel;
    el.classList.add('lx');
    el.classList.toggle('lx-app', S.mode === 'app');
    el.innerHTML = `
      <div class="lx-shell">
        <aside class="lx-list">
          <div class="lx-list-head">
            <div class="lx-list-title-row">
              <h2 class="lx-list-title" id="lxTitle"></h2>
              <div class="lx-title-actions">
                <select class="lx-select lx-select-sm lx-status-select" id="lxStatus" aria-label="Conversation status">
                  <option value="open">Open</option>
                  <option value="pending">Pending</option>
                  <option value="snoozed">Snoozed</option>
                  <option value="resolved">Resolved</option>
                  <option value="all">All</option>
                </select>
                ${canStart() ? `<button type="button" class="lx-btn lx-btn-primary lx-btn-sm lx-new-btn" id="lxNewChat" data-new-chat aria-label="New chat" title="New chat: start a WhatsApp chat or an email">${icon('plus', 'icon')}<span>New chat</span></button>` : ''}
              </div>
            </div>
            ${isAdmin() ? `
            <div class="lx-tabs" role="tablist">
              <button type="button" class="lx-tab" data-tab="mine">Mine <span class="lx-tab-count" data-count="mine"></span></button>
              <button type="button" class="lx-tab" data-tab="unassigned">Unassigned <span class="lx-tab-count" data-count="unassigned"></span></button>
              <button type="button" class="lx-tab" data-tab="all">All <span class="lx-tab-count" data-count="all"></span></button>
            </div>` : ''}
            ${S.onChannel ? '' : `
            <div class="lx-chips" id="lxChannelChips">
              <button type="button" class="lx-chip" data-channel="">All</button>
              <button type="button" class="lx-chip" data-channel="whatsapp">${icon('whatsapp', 'icon lx-chip-icon')}WhatsApp</button>
              <button type="button" class="lx-chip" data-channel="email">${icon('mail', 'icon lx-chip-icon')}Email</button>
            </div>`}
            <div class="lx-search-row">
              <div class="lx-search">
                ${icon('search', 'icon lx-search-icon')}
                <input type="search" id="lxSearch" placeholder="Search chats" autocomplete="off" />
              </div>
              <button type="button" class="lx-filter-btn" id="lxFilterBtn" aria-haspopup="dialog" aria-expanded="false">
                ${icon('filter', 'icon')}<span class="lx-filter-btn-text">Filters</span><span class="lx-filter-badge" id="lxFilterCount" hidden></span>
              </button>
            </div>
            <div class="lx-active-filters" id="lxActiveFilters" hidden></div>
          </div>
          <div class="lx-items" id="lxItems"></div>
        </aside>
        <section class="lx-thread" id="lxThread">${emptyThreadHtml()}</section>
        <aside class="lx-details" id="lxDetails"></aside>
      </div>`;

    $('#lxStatus').value = S.status;
    $('#lxSearch').value = S.q;
    el.addEventListener('click', (e) => { if (e.target.closest('[data-new-chat]')) openNewChat(); });
    $('#lxStatus').addEventListener('change', (e) => { S.status = e.target.value; loadList(true); });
    $$('.lx-tab').forEach((b) => b.addEventListener('click', () => {
      S.tab = b.dataset.tab;
      // "Mine" and "Unassigned" already say who it is assigned to.
      if (S.tab !== 'all') S.assignee = '';
      loadList(true);
    }));
    $('#lxSearch').addEventListener('input', (e) => {
      clearTimeout(S.searchTimer);
      S.searchTimer = setTimeout(() => { S.q = e.target.value.trim(); loadList(true); }, 300);
    });
    $$('#lxChannelChips .lx-chip').forEach((b) => b.addEventListener('click', () => {
      const ch = b.dataset.channel || null;
      if (S.onChannel) { S.onChannel(ch, 'push'); return; } // the page switches channel (sidebar + address)
      setChannel(ch);
    }));
    $('#lxFilterBtn').addEventListener('click', () => (S.fpop ? closeFilters() : openFilters()));
    $('#lxActiveFilters').addEventListener('click', (e) => {
      const b = e.target.closest('[data-clear]');
      if (b) clearFilter(b.dataset.clear);
    });
    $('#lxItems').addEventListener('scroll', (e) => {
      const t = e.target;
      if (S.hasMore && !S.loadingList && t.scrollTop + t.clientHeight > t.scrollHeight - 120) loadList(false, true);
    });

    const ro = new ResizeObserver(() => applyWidth());
    ro.observe(el);
    applyWidth();
    // A filter restored after a reload may point at a label, fair or person that is gone.
    const dropStale = (key, gone) => { if (S[key] && gone()) { S[key] = ''; loadList(true); } else renderActiveFilters(); };
    loadLabels().then((ok) => dropStale('label', () => ok && !S.labels.some((l) => String(l.id) === String(S.label))));
    loadExhibitions().then((ok) => dropStale('exhibition', () => ok && S.exhibition !== 'none' && !S.exhibitions.some((x) => String(x.id) === String(S.exhibition))));
    if (isAdmin()) loadTeam().then((ok) => dropStale('assignee', () => ok && S.assignee !== 'none' && !S.team.some((t) => String(t.id) === String(S.assignee))));
    loadList(true);
    live.on(renderCounts);
  }

  function applyWidth() {
    if (!S.root) return;
    const w = S.root.clientWidth;
    S.narrow = S.mode === 'app' || w < 760;
    S.root.classList.toggle('lx-narrow', S.narrow);
    S.root.classList.toggle('lx-medium', !S.narrow && w < 1180);
    S.root.classList.toggle('lx-has-current', Boolean(S.current));
  }

  function setChannel(channel) {
    const changed = (channel || null) !== S.channel;
    S.channel = channel || null;
    if (!S.root) return;
    // In the admin each channel is its own page with its own list settings; the phone app's
    // channel chips are just another filter, so the rest stays as it is there.
    if (changed && S.onChannel) {
      clearTimeout(S.searchTimer);
      applyListState(readListState(S.channel));
      $('#lxStatus').value = S.status;
      $('#lxSearch').value = S.q;
    }
    renderCounts(S.summary);
    // A chat from another channel doesn't belong to this list any more.
    if (S.current && S.channel && S.detail && S.detail.conversation.channel !== S.channel) closeThread();
    loadList(true);
  }

  // ---------------------------------------------------------------------------
  // The list's settings, kept for this browser tab (sessionStorage) so a reload shows the same list.
  // ---------------------------------------------------------------------------
  const STATUSES = ['open', 'pending', 'snoozed', 'resolved', 'all'];
  const TABS = ['mine', 'unassigned', 'all'];

  // perChannel: each channel keeps its own settings (the admin, whose channels are pages of their
  // own); the phone app keeps one set, with the channel chip in it.
  function listStateKey(channel, perChannel = Boolean(S.onChannel)) {
    const who = cfg.user && cfg.user.id ? cfg.user.id : 'anon';
    return `lisco.inbox.list.${who}.${S.mode}${perChannel ? `.${channel || 'all'}` : ''}`;
  }

  function readListState(channel) {
    try { return JSON.parse(window.sessionStorage.getItem(listStateKey(channel)) || 'null'); } catch { return null; }
  }

  function writeListState(key, st) {
    try { window.sessionStorage.setItem(key, JSON.stringify(st)); } catch { /* storage off or full */ }
  }

  function saveListState() {
    const st = { tab: S.tab, status: S.status, q: S.q, label: S.label, exhibition: S.exhibition, unreadOnly: S.unreadOnly, assignee: S.assignee };
    if (!S.onChannel) st.channel = S.channel;
    writeListState(listStateKey(S.channel), st);
  }

  // Anything missing or unknown falls back to the normal start: all chats (an admin's own for a salesperson), open, no filters.
  function cleanListState(saved) {
    const st = saved && typeof saved === 'object' ? saved : {};
    return {
      tab: isAdmin() ? (TABS.includes(st.tab) ? st.tab : 'all') : 'mine',
      status: STATUSES.includes(st.status) ? st.status : 'open',
      q: typeof st.q === 'string' ? st.q.trim().slice(0, 80) : '',
      label: /^\d+$/.test(String(st.label || '')) ? String(st.label) : '',
      exhibition: /^(\d+|none)$/.test(String(st.exhibition || '')) ? String(st.exhibition) : '',
      unreadOnly: st.unreadOnly === true,
      assignee: isAdmin() && /^(\d+|none)$/.test(String(st.assignee || '')) ? String(st.assignee) : '',
    };
  }

  function applyListState(saved) {
    Object.assign(S, cleanListState(saved));
  }

  // One channel's list with the given settings (the Dashboard's "Open conversations" tile): status,
  // tab and exhibition as asked; the label, person and unread-only filters and the search are
  // cleared. They are saved where that list keeps its settings, so it opens with them. A list
  // showing that channel now closes its open chat (as going back to the list does) and loads again.
  // Resolves once that list has loaded, or at once when it is not on screen.
  function showList(opts = {}) {
    const channel = ['whatsapp', 'email'].includes(opts.channel) ? opts.channel : null;
    const st = cleanListState({
      tab: opts.tab || 'all',
      status: opts.status || 'open',
      exhibition: opts.exhibition == null ? '' : String(opts.exhibition),
    });
    // Not mounted yet (or reset): the admin keeps each channel's settings apart, the phone app not.
    const perChannel = S.root ? Boolean(S.onChannel) : S.mode !== 'app';
    const here = Boolean(S.root) && (!perChannel || S.channel === channel);
    if (!here) {
      writeListState(listStateKey(channel, perChannel), perChannel ? st : { ...st, channel });
      return Promise.resolve();
    }
    clearTimeout(S.searchTimer);
    Object.assign(S, st);
    if (!perChannel) S.channel = channel;
    $('#lxStatus').value = S.status;
    $('#lxSearch').value = S.q;
    renderCounts(S.summary);
    if (S.current) closeThread();
    loadList(true);
    return listSettled();
  }

  // Waits for the list load under way, and for any started while it ran (the page's own, e.g.).
  async function listSettled() {
    let run;
    do {
      run = S.listLoad;
      await run;
    } while (run !== S.listLoad);
  }

  function titleText() {
    if (S.channel === 'whatsapp') return 'WhatsApp';
    if (S.channel === 'email') return 'Email';
    return isAdmin() ? 'Conversations' : 'My conversations';
  }

  function renderCounts(sum) {
    if (!S.root || !sum) return;
    $$('[data-count]').forEach((el) => {
      const src = (S.channel && sum.openByChannel && sum.openByChannel[S.channel]) || sum.open;
      const n = src[el.dataset.count];
      el.textContent = n ? String(n) : '';
    });
  }

  // ---------------------------------------------------------------------------
  // Conversation list
  // ---------------------------------------------------------------------------
  // Each returns true when the list arrived (false: offline or no access).
  async function loadLabels() {
    try {
      S.labels = (await api('/api/inbox/labels')).labels;
      return true;
    } catch { S.labels = []; return false; }
  }

  // Archived exhibitions too (the server lists them for admins only), so a filter on one (from the
  // Dashboard, or kept from before it was archived) stays.
  async function loadExhibitions() {
    try {
      S.exhibitions = (await api('/api/exhibitions?includeArchived=1')).exhibitions || [];
      return true;
    } catch { S.exhibitions = []; return false; }
  }

  // The people a chat can be assigned to: the same list as the "Assigned to" box in the contact panel.
  async function loadTeam() {
    if (!isAdmin()) return false;
    if (S.team) return true;
    if (S.detail && Array.isArray(S.detail.team)) { S.team = S.detail.team; return true; }
    try {
      S.team = ((await api('/api/inbox/team')).team || []).map((t) => ({ id: Number(t.id), name: t.name, role: t.role }));
      return true;
    } catch { return false; }
  }

  function assigneeText(value) {
    if (value === 'none') return 'Unassigned';
    const t = (S.team || []).find((p) => String(p.id) === String(value));
    if (!t) return 'Assigned to someone';
    return Number(t.id) === Number(cfg.user && cfg.user.id) ? 'Assigned to you' : `Assigned to ${t.name}`;
  }

  const filtersOn = () => Boolean(S.exhibition || S.label || S.unreadOnly || S.assignee);

  function clearFilter(which) {
    if (which === 'exhibition' || which === 'all') S.exhibition = '';
    if (which === 'label' || which === 'all') S.label = '';
    if (which === 'unread' || which === 'all') S.unreadOnly = false;
    if (which === 'assignee' || which === 'all') S.assignee = '';
    loadList(true);
  }

  function setFilter(key, value) {
    if (key === 'exhibition') S.exhibition = value;
    if (key === 'label') S.label = value;
    if (key === 'unread') S.unreadOnly = value;
    if (key === 'assignee') {
      S.assignee = value;
      // A person picked here is looked for among all chats, not only "Mine" or "Unassigned".
      if (value && S.tab !== 'all') S.tab = 'all';
    }
    loadList(true);
  }

  // Live and upcoming fairs first, then finished ones, then archived ones; newest first inside each.
  const isArchived = (e) => Boolean(e && (e.archived || e.archived_at));
  function sortedExhibitions() {
    const rank = { active: 0, upcoming: 1 };
    const order = (e) => (isArchived(e) ? 3 : (rank[e.status] ?? 2));
    return S.exhibitions.slice().sort((a, b) => (order(a) - order(b))
      || String(b.start_date || '').localeCompare(String(a.start_date || '')));
  }
  // An exhibition's name as the filter shows it: "(archived)" after an archived one.
  function exhibitionName(e) {
    return `${e.name}${isArchived(e) ? ' (archived)' : ''}`;
  }

  function exhibitionWhen(e) {
    const d = (v) => (v ? new Date(`${String(v).slice(0, 10)}T00:00:00`) : null);
    const s = d(e.start_date); const en = d(e.end_date);
    if (!s || Number.isNaN(s.getTime())) return e.city || '';
    const f = (x, y) => x.toLocaleDateString('en-IN', y ? { day: 'numeric', month: 'short', year: 'numeric' } : { day: 'numeric', month: 'short' });
    const range = en && !Number.isNaN(en.getTime()) && en.getTime() !== s.getTime() ? `${f(s)} – ${f(en, true)}` : f(s, true);
    return [e.city, range].filter(Boolean).join(' · ');
  }

  function useSheet() {
    return S.mode === 'app' || window.matchMedia('(max-width: 640px), (pointer: coarse)').matches;
  }

  // Filters open over the list: a popover next to the button on desktop, a bottom sheet on phones.
  function openFilters() {
    if (S.fpop || !S.root) return;
    const sheet = useSheet();
    const wrap = document.createElement('div');
    wrap.className = `lx-fpop-layer${sheet ? ' lx-fpop-sheet' : ''}${S.mode === 'app' ? ' lx-fpop-app' : ''}`;
    wrap.innerHTML = `<div class="lx-fpop-backdrop" data-close></div>
      <div class="lx-fpop" role="dialog" aria-modal="${sheet}" aria-labelledby="lxFpopTitle">
        ${sheet ? '<div class="lx-fpop-grip" aria-hidden="true"></div>' : ''}
        <div class="lx-fpop-head"></div>
        <div class="lx-fpop-body"></div>
        <div class="lx-fpop-foot"><button type="button" class="lx-fpop-done" data-close>Done</button></div>
      </div>`;
    document.body.appendChild(wrap);
    S.fpop = wrap;
    S.fpopQuery = '';
    S.fpopView = 'main';
    renderFilterBody();
    positionFilters();
    requestAnimationFrame(() => wrap.classList.add('open'));
    const btn = $('#lxFilterBtn');
    if (btn) { btn.setAttribute('aria-expanded', 'true'); btn.classList.add('open'); }

    wrap.addEventListener('click', (e) => {
      const t = e.target;
      if (t.closest('[data-close]')) { closeFilters(); return; }
      if (t.closest('[data-reset]')) { clearFilter('all'); return; }
      if (t.closest('[data-view-exhibitions]')) { showFilterView(S.fpopView === 'exhibitions' ? 'main' : 'exhibitions'); return; }
      if (t.closest('[data-back]')) { showFilterView('main'); return; }
      const ex = t.closest('[data-ex]');
      if (ex) { S.fpopView = 'main'; S.fpopQuery = ''; setFilter('exhibition', ex.dataset.ex); renderFilterBody(); focusFilterStart(); return; }
      const lb = t.closest('[data-lb]');
      if (lb) { setFilter('label', lb.dataset.lb === String(S.label) ? '' : lb.dataset.lb); return; }
      const as = t.closest('[data-as]');
      if (as) { if (as.dataset.as !== S.assignee) setFilter('assignee', as.dataset.as); return; }
      if (t.closest('[data-unread]')) setFilter('unread', !S.unreadOnly);
    });
    if (isAdmin() && !S.team) loadTeam().then(() => renderFilterBody());
    wrap.addEventListener('input', (e) => {
      if (e.target.matches('.lx-fpop-search input')) { S.fpopQuery = e.target.value; renderExhibitionOptions(); }
    });
    S.fpopKey = (e) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      if (S.fpopView === 'exhibitions') showFilterView('main'); else closeFilters(true);
    };
    S.fpopDown = (e) => {
      if (!S.fpop || sheet) return;
      if (e.target.closest('.lx-fpop') || e.target.closest('#lxFilterBtn')) return;
      closeFilters();
    };
    S.fpopPos = () => positionFilters();
    document.addEventListener('keydown', S.fpopKey, true);
    document.addEventListener('mousedown', S.fpopDown, true);
    window.addEventListener('resize', S.fpopPos);
    if (!sheet) focusFilterStart();
  }

  function closeFilters(focusButton) {
    const wrap = S.fpop;
    if (!wrap) return;
    S.fpop = null;
    document.removeEventListener('keydown', S.fpopKey, true);
    document.removeEventListener('mousedown', S.fpopDown, true);
    window.removeEventListener('resize', S.fpopPos);
    wrap.classList.remove('open');
    setTimeout(() => wrap.remove(), 180);
    const btn = $('#lxFilterBtn');
    if (btn) { btn.setAttribute('aria-expanded', 'false'); btn.classList.remove('open'); if (focusButton) btn.focus(); }
  }

  function positionFilters() {
    const wrap = S.fpop; const btn = $('#lxFilterBtn');
    if (!wrap || !btn || wrap.classList.contains('lx-fpop-sheet')) return;
    const pop = wrap.querySelector('.lx-fpop');
    const r = btn.getBoundingClientRect();
    const w = Math.min(340, window.innerWidth - 16);
    const left = Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8));
    pop.style.width = `${w}px`;
    pop.style.left = `${left}px`;
    pop.style.top = `${r.bottom + 6}px`;
    pop.style.maxHeight = `${Math.max(240, window.innerHeight - r.bottom - 18)}px`;
    positionSidePanel();
  }

  // The exhibition list opens beside the Filters popup: on its right, or on its left when there is no room.
  function positionSidePanel() {
    if (!S.fpop) return;
    const side = S.fpop.querySelector('.lx-fpop-side');
    const pop = S.fpop.querySelector('.lx-fpop:not(.lx-fpop-side)');
    const row = S.fpop.querySelector('[data-view-exhibitions]');
    if (!side || !pop || !row) return;
    const pr = pop.getBoundingClientRect(); const rr = row.getBoundingClientRect();
    const w = Math.min(340, window.innerWidth - 16);
    let left = pr.right + 8;
    side.classList.toggle('lx-side-left', left + w > window.innerWidth - 8);
    if (left + w > window.innerWidth - 8) left = Math.max(8, pr.left - w - 8);
    const top = Math.max(8, Math.min(rr.top - 54, window.innerHeight - 320));
    side.style.width = `${w}px`;
    side.style.left = `${left}px`;
    side.style.top = `${top}px`;
    side.style.maxHeight = `${window.innerHeight - top - 12}px`;
  }

  function showFilterView(view) {
    if (!S.fpop) return;
    S.fpopView = view;
    if (view === 'main') S.fpopQuery = '';
    renderFilterBody();
    if (view === 'exhibitions') {
      const inp = S.fpop.querySelector('.lx-fpop-search input');
      if (inp && !useSheet()) inp.focus({ preventScroll: true });
    } else {
      focusFilterStart();
    }
  }

  function focusFilterStart() {
    if (!S.fpop || useSheet()) return;
    const row = S.fpop.querySelector('[data-view-exhibitions]');
    if (row) row.focus({ preventScroll: true });
  }

  function exhibitionChoiceText() {
    if (!S.exhibition) return 'All exhibitions';
    if (S.exhibition === 'none') return 'Not from an exhibition';
    const ex = S.exhibitions.find((e) => String(e.id) === String(S.exhibition));
    return ex ? exhibitionName(ex) : 'All exhibitions';
  }

  function exhibitionListHtml() {
    return `<div class="lx-fpop-exview">
        <div class="lx-fpop-search">${icon('search', 'icon')}<input type="search" placeholder="Search exhibition or city" value="${esc(S.fpopQuery || '')}" aria-label="Search exhibitions" /></div>
        <div class="lx-fpop-opts" role="radiogroup" aria-label="Exhibition"></div>
      </div>`;
  }

  function renderFilterBody() {
    if (!S.fpop) return;
    const sheet = S.fpop.classList.contains('lx-fpop-sheet');
    const pop = S.fpop.querySelector('.lx-fpop:not(.lx-fpop-side)');
    const head = pop.querySelector('.lx-fpop-head');
    const body = pop.querySelector('.lx-fpop-body');
    const view = S.fpopView || 'main';
    pop.classList.toggle('lx-fpop-sub', sheet && view !== 'main');

    // Phone sheet: the exhibition list replaces the filters, with a back arrow.
    if (sheet && view === 'exhibitions') {
      head.innerHTML = `
        <button type="button" class="lx-fpop-back" data-back aria-label="Back to filters">${icon('back', 'icon')}</button>
        <h3 id="lxFpopTitle">Exhibition</h3>
        <span class="lx-fpop-head-spacer"></span>`;
      const keep = body.querySelector('.lx-fpop-opts') ? body.querySelector('.lx-fpop-opts').scrollTop : 0;
      if (!body.querySelector('.lx-fpop-exview')) body.innerHTML = exhibitionListHtml();
      renderExhibitionOptions();
      body.querySelector('.lx-fpop-opts').scrollTop = keep;
      return;
    }

    const active = filtersOn();
    head.innerHTML = `
      <h3 id="lxFpopTitle">Filters</h3>
      <button type="button" class="lx-link-btn" data-reset${active ? '' : ' hidden'}>Reset</button>`;
    const exOn = Boolean(S.exhibition);
    const sideOpen = !sheet && view === 'exhibitions';
    // Admins: who the chat is assigned to (Anyone / Unassigned / each person).
    const asChip = (value, text) => {
      const on = String(S.assignee) === String(value);
      return `<button type="button" class="lx-fpop-chip${on ? ' on' : ''}" role="radio" aria-checked="${on}" data-as="${esc(value)}">${on ? icon('check', 'icon') : ''}${esc(text)}</button>`;
    };
    const assigneeSec = isAdmin() ? `
      <section class="lx-fpop-sec">
        <h4 class="lx-fpop-sec-title" id="lxFpopAsTitle">${icon('user', 'icon')}Assigned to</h4>
        <div class="lx-fpop-chips" role="radiogroup" aria-labelledby="lxFpopAsTitle">
          ${asChip('', 'Anyone')}${asChip('none', 'Unassigned')}
          ${S.team ? S.team.map((p) => asChip(String(p.id), Number(p.id) === Number(cfg.user && cfg.user.id) ? `${p.name} (you)` : p.name)).join('') : '<span class="lx-hint">Loading people…</span>'}
        </div>
      </section>` : '';
    body.innerHTML = `
      <section class="lx-fpop-sec">
        <h4 class="lx-fpop-sec-title">${icon('exhibitions', 'icon')}Exhibition</h4>
        <button type="button" class="lx-fpop-nav${exOn ? ' on' : ''}${sideOpen ? ' open' : ''}" data-view-exhibitions aria-haspopup="true" aria-expanded="${sideOpen}">
          <span class="lx-fpop-nav-text">${esc(exhibitionChoiceText())}</span>
          ${icon('back', 'icon lx-fpop-nav-chev')}
        </button>
      </section>
      ${assigneeSec}
      <section class="lx-fpop-sec">
        <h4 class="lx-fpop-sec-title">${icon('tag', 'icon')}Label</h4>
        <div class="lx-fpop-labels">
          ${S.labels.length ? S.labels.map((l) => `<button type="button" class="lx-label lx-fpop-label${String(l.id) === String(S.label) ? ' on' : ''}" style="--lc:${esc(l.color)}" data-lb="${l.id}" aria-pressed="${String(l.id) === String(S.label)}">${String(l.id) === String(S.label) ? icon('check', 'icon') : ''}${esc(l.name)}</button>`).join('') : '<span class="lx-hint">No labels yet.</span>'}
        </div>
      </section>
      <section class="lx-fpop-sec lx-fpop-switch-row">
        <div class="lx-fpop-switch-text"><strong>Unread only</strong><span>Chats with messages nobody has opened</span></div>
        <button type="button" class="lx-switch${S.unreadOnly ? ' on' : ''}" role="switch" aria-checked="${S.unreadOnly}" aria-label="Unread only" data-unread><span></span></button>
      </section>`;

    // Desktop: the exhibition list opens in its own panel beside the popup.
    let side = S.fpop.querySelector('.lx-fpop-side');
    if (!sideOpen) { if (side) side.remove(); return; }
    if (!side) {
      side = document.createElement('div');
      side.className = 'lx-fpop lx-fpop-side';
      side.setAttribute('role', 'dialog');
      side.setAttribute('aria-label', 'Choose an exhibition');
      side.innerHTML = `<div class="lx-fpop-head"><h3>Exhibition</h3>
          <button type="button" class="lx-fpop-back lx-fpop-side-close" data-back aria-label="Close exhibition list">${icon('x', 'icon')}</button></div>
        <div class="lx-fpop-body">${exhibitionListHtml()}</div>`;
      S.fpop.appendChild(side);
    }
    renderExhibitionOptions();
    positionSidePanel();
  }

  function renderExhibitionOptions() {
    if (!S.fpop) return;
    const box = S.fpop.querySelector('.lx-fpop-opts');
    if (!box) return;
    const q = (S.fpopQuery || '').trim().toLowerCase();
    const opt = (value, title, sub, badge) => {
      const on = String(S.exhibition) === String(value);
      return `<button type="button" class="lx-fopt${on ? ' on' : ''}" role="radio" aria-checked="${on}" data-ex="${esc(value)}">
        <span class="lx-fopt-radio" aria-hidden="true"></span>
        <span class="lx-fopt-text"><span class="lx-fopt-title">${esc(title)}</span>${sub ? `<span class="lx-fopt-sub">${esc(sub)}</span>` : ''}</span>
        ${badge || ''}
      </button>`;
    };
    const list = sortedExhibitions().filter((e) => !q || e.name.toLowerCase().includes(q) || String(e.city || '').toLowerCase().includes(q));
    const badge = (e) => (isArchived(e) ? '<span class="lx-fopt-badge archived">Archived</span>'
      : e.status === 'active' ? '<span class="lx-fopt-badge live">Live</span>'
        : e.status === 'upcoming' ? '<span class="lx-fopt-badge soon">Upcoming</span>' : '');
    box.innerHTML = (q ? '' : opt('', 'All exhibitions', ''))
      + list.map((e) => opt(e.id, e.name, exhibitionWhen(e), badge(e))).join('')
      + (q ? '' : opt('none', 'Not from an exhibition', 'People who messaged you first'))
      + (q && !list.length ? '<div class="lx-fpop-empty">No exhibition matches.</div>' : '');
  }

  // The filters in use, as removable chips under the search box, and the count on the button.
  function renderActiveFilters() {
    if (!S.root) return;
    const chips = [];
    if (S.exhibition) {
      const ex = S.exhibitions.find((e) => String(e.id) === String(S.exhibition));
      chips.push({ key: 'exhibition', icon: 'exhibitions', text: S.exhibition === 'none' ? 'Not from an exhibition' : (ex ? exhibitionName(ex) : 'Exhibition') });
    }
    if (S.assignee) chips.push({ key: 'assignee', icon: 'user', text: assigneeText(S.assignee) });
    if (S.label) {
      const lb = S.labels.find((l) => String(l.id) === String(S.label));
      chips.push({ key: 'label', icon: 'tag', text: lb ? lb.name : 'Label' });
    }
    if (S.unreadOnly) chips.push({ key: 'unread', icon: 'bell', text: 'Unread only' });
    const box = $('#lxActiveFilters');
    // A live refresh redraws the chips and the open Filters popup: the keyboard focus inside them
    // stays on the same control (keepFocus).
    if (box) keepFocus(box, () => {
      box.hidden = !chips.length;
      box.innerHTML = chips.map((c) => `<span class="lx-active-chip">${icon(c.icon, 'icon')}<span class="lx-active-chip-text" title="${esc(c.text)}">${esc(c.text)}</span><button type="button" class="lx-active-chip-x" data-clear="${c.key}" aria-label="Remove filter: ${esc(c.text)}">${icon('x', 'icon')}</button></span>`).join('')
        + (chips.length > 1 ? '<button type="button" class="lx-link-btn" data-clear="all">Clear all</button>' : '');
    }, () => $('#lxFilterBtn'));
    const badge = $('#lxFilterCount');
    if (badge) { badge.hidden = !chips.length; badge.textContent = String(chips.length); }
    const btn = $('#lxFilterBtn');
    if (btn) btn.classList.toggle('has-filters', chips.length > 0);
    if (S.fpop) keepFocus(S.fpop, renderFilterBody);
  }

  // The latest load is kept (S.listLoad), so showList() can tell when the list is drawn.
  function loadList(reset = true, append = false) {
    const run = fetchList(reset, append);
    S.listLoad = run;
    return run;
  }

  async function fetchList(reset, append) {
    if (!S.root) return;
    $('#lxTitle').textContent = titleText();
    $$('.lx-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === S.tab));
    $$('#lxChannelChips .lx-chip').forEach((b) => b.classList.toggle('active', (b.dataset.channel || null) === S.channel));
    renderActiveFilters();
    const params = new URLSearchParams({ status: S.status, tab: S.tab, limit: '40' });
    if (S.channel) params.set('channel', S.channel);
    if (S.q) params.set('q', S.q);
    if (S.label) params.set('label', S.label);
    if (S.exhibition) params.set('exhibition', S.exhibition);
    if (S.unreadOnly) params.set('unread', '1');
    if (S.assignee && isAdmin()) params.set('assignee', S.assignee);
    if (reset) saveListState();
    // A live refresh keeps everything already loaded in view.
    const offset = append ? S.list.length : 0;
    params.set('offset', String(offset));
    if (!append && !reset) params.set('limit', String(Math.max(40, S.list.length)));
    // Only the newest request may draw the list (a slow answer for an older search arrives late).
    const seq = ++S.listSeq;
    S.loadingList = true;
    if (reset) $('#lxItems').innerHTML = '<div class="lx-loading">Loading…</div>';
    try {
      const data = await api(`/api/inbox/conversations?${params}`);
      if (seq !== S.listSeq || !S.root) return;
      S.list = append ? S.list.concat(data.conversations) : data.conversations;
      S.hasMore = data.hasMore;
      renderList();
    } catch (err) {
      if (seq !== S.listSeq || !S.root) return;
      $('#lxItems').innerHTML = `<div class="lx-empty-list">${esc(forReader(err.message))}</div>`;
    } finally {
      if (seq === S.listSeq) S.loadingList = false;
    }
  }

  function statusTicks(status) {
    if (status === 'pending') return `<span class="lx-tick lx-tick-pending" title="Sending">${icon('clock', 'icon')}</span>`;
    if (status === 'failed') return '<span class="lx-tick lx-tick-failed" title="Not delivered">!</span>';
    if (status === 'read') return '<span class="lx-tick lx-tick-read" title="Read">✓✓</span>';
    if (status === 'delivered') return '<span class="lx-tick" title="Delivered">✓✓</span>';
    if (status === 'sent') return '<span class="lx-tick" title="Sent">✓</span>';
    return '';
  }

  // Who wrote the last message, as the list shows it: "You", a teammate's first name or "Automatic"
  // (welcome messages). A server without those fields gets the old rule: every outgoing one is "You".
  function lastAuthor(c) {
    if (c.lastDirection !== 'out') return '';
    if (!('lastAuthorId' in c) && !('lastAuto' in c)) return 'You';
    if (c.lastAuto) return 'Automatic';
    if (c.lastAuthorId != null && cfg.user && Number(c.lastAuthorId) === Number(cfg.user.id)) return 'You';
    return firstName(c.lastAuthorName);
  }

  function previewHtml(c) {
    const text = c.channel === 'email' && c.subject && !c.preview ? c.subject : c.preview || 'No messages yet';
    const who = lastAuthor(c);
    const failed = Boolean(c.lastFailed);
    return `<span class="lx-item-preview${failed ? ' lx-preview-failed' : ''}">`
      + (failed ? '<span class="lx-preview-flag"><span class="lx-preview-flag-mark" aria-hidden="true">!</span>Not delivered</span> ' : '')
      + (who ? `<span class="lx-you">${esc(who)}:</span> ` : '')
      + `${esc(text)}</span>`;
  }

  function renderList() {
    const box = $('#lxItems');
    if (box) keepFocus(box, () => drawList(box));
  }

  function drawList(box) {
    if (!S.list.length) {
      const what = S.status === 'open' ? 'open conversations' : 'conversations';
      const filtered = filtersOn();
      box.innerHTML = `<div class="lx-empty-list">${icon('inbox')}<p>No ${what}${S.q || filtered ? ' match your search and filters' : ''}.</p>`
        + `${filtered ? '<button type="button" class="lx-link-btn" data-empty-clear>Clear filters</button>' : ''}</div>`;
      const clr = box.querySelector('[data-empty-clear]');
      if (clr) clr.addEventListener('click', () => clearFilter('all'));
      return;
    }
    box.innerHTML = S.list.map((c) => `
      <button type="button" class="lx-item${Number(c.id) === Number(S.current) ? ' active' : ''}${c.unread ? ' unread' : ''}" data-id="${c.id}">
        <span class="lx-avatar lx-avatar-${c.channel}">${esc(initials(contactTitle(c)))}<span class="lx-avatar-badge">${icon(c.channel === 'email' ? 'mail' : 'whatsapp', 'icon')}</span></span>
        <span class="lx-item-main">
          <span class="lx-item-top">
            <span class="lx-item-name">${esc(contactTitle(c))}</span>
            <span class="lx-item-time">${esc(fmtTime(c.lastMessageAt))}</span>
          </span>
          ${(() => {
            const parts = [c.companyName && c.companyName !== c.contactName ? c.companyName : '', !S.exhibition && c.exhibitionName ? c.exhibitionName : ''].filter(Boolean);
            return parts.length ? `<span class="lx-item-company">${parts.map(esc).join(' · ')}</span>` : '';
          })()}
          <span class="lx-item-bottom">
            ${previewHtml(c)}
            ${c.unread ? `<span class="lx-unread">${c.unread > 99 ? '99+' : c.unread}</span>` : ''}
          </span>
          <span class="lx-item-meta">
            ${c.status === 'snoozed' ? `<span class="lx-meta-pill">${icon('clock', 'icon')}Snoozed</span>` : ''}
            ${c.status === 'pending' ? '<span class="lx-meta-pill">Pending</span>' : ''}
            ${c.labels.map((l) => `<span class="lx-label" style="--lc:${esc(l.color)}">${esc(l.name)}</span>`).join('')}
            ${isAdmin() ? `<span class="lx-item-assignee">${c.assignee ? esc(c.assignee.name) : 'Unassigned'}</span>` : ''}
          </span>
        </span>
      </button>`).join('') + (S.hasMore ? '<div class="lx-loading">Scroll for more…</div>' : '');
    $$('.lx-item', box).forEach((b) => b.addEventListener('click', () => open(Number(b.dataset.id))));
  }

  // ---------------------------------------------------------------------------
  // One conversation
  // ---------------------------------------------------------------------------
  // The chat on screen is drawn and loaded (not still loading, not cleared by a new mount).
  const onScreen = (id) => Boolean(S.current && Number(id) === Number(S.current) && S.detail
    && Number(S.detail.conversation.id) === Number(id) && $('.lx-thread-head'));

  async function open(id) {
    if (!S.root) return;
    // The chat already on screen (its row clicked again, an alert about it): nothing is reset, so a
    // typed reply, its files, the email subject and a note waiting in the other tab all stay. Its
    // messages are only fetched again.
    if (onScreen(id)) {
      if (S.onCurrent) S.onCurrent(S.current); // the address shows the chat (after an alert opened the list page)
      // As when a chat is opened: the "More" menu and the contact panel lying over the chat close,
      // so the chat that was asked for is in view.
      closeMoreMenu();
      if (S.root.classList.contains('lx-details-open')) { S.root.classList.remove('lx-details-open'); syncDetailsToggle(); }
      // What is kept still counts for "keep editing or leave?" (a "Discard" answered for this click
      // cleared it, but nothing was discarded).
      const t = $('#lxText'); const subj = $('#lxSubject');
      if ((t && t.value.trim()) || (subj && subj.value.trim())) markEdited($('#lxComposer'));
      if (S.files.length) markEdited($('#lxFiles'));
      $$('.lx-ctab-dot').forEach(markEdited);
      await refreshThread(); // also marks it as read
      const item = S.list.find((c) => Number(c.id) === Number(id));
      if (item && item.unread) { item.unread = 0; renderList(); }
      return;
    }
    const seq = ++S.openSeq; // a later open (or Back) wins over this one
    closeMoreMenu();
    S.current = Number(id);
    if (S.onCurrent) S.onCurrent(S.current);
    S.composer = 'reply';
    S.files = [];
    S.drafts = {};
    // The contact panel lying over the chat closes, so the chat that was asked for is in view.
    S.root.classList.remove('lx-details-open');
    applyWidth();
    $$('.lx-item').forEach((b) => b.classList.toggle('active', Number(b.dataset.id) === S.current));
    $('#lxThread').innerHTML = '<div class="lx-loading lx-loading-center">Loading conversation…</div>';
    try {
      await Promise.all([loadDetail(id), loadMessages(id)]);
      if (seq !== S.openSeq) return;
      // Opened from a link or a notification into the other channel's list: follow the chat's channel.
      const ch = S.detail && S.detail.conversation.channel;
      if (S.onChannel && ch && S.channel !== ch) S.onChannel(ch, 'replace');
      renderThread();
      api(`/api/inbox/conversations/${id}/read`, { method: 'POST', allowError: true }).then(() => live.scheduleSummary());
      const item = S.list.find((c) => Number(c.id) === Number(id));
      if (item) { item.unread = 0; renderList(); }
      loadCanned();
    } catch (err) {
      if (seq !== S.openSeq) return;
      // Not found: given to someone else (a salesperson), or gone. Either way, back to the list with a plain reason.
      const gone = [400, 403, 404].includes(err.status);
      let msg = forReader(err.message);
      if (gone) msg = isAdmin() ? 'This chat no longer exists.' : GIVEN_AWAY;
      else if (!err.status) msg = "Couldn't open the chat. Check the internet connection and try again.";
      else if (err.status >= 500) msg = "Couldn't open the chat just now. Try again in a moment.";
      closeThread();
      cfg.toast(msg, !gone);
      if (gone) scheduleListReload();
    }
  }

  function closeThread() {
    S.openSeq += 1;
    closeMoreMenu();
    S.root.classList.remove('lx-details-open');
    S.current = null;
    S.detail = null;
    if (S.onCurrent) S.onCurrent(null);
    applyWidth();
    $('#lxThread').innerHTML = emptyThreadHtml();
    $('#lxDetails').innerHTML = '';
    renderList();
  }

  async function loadDetail(id) {
    const d = await api(`/api/inbox/conversations/${id}`);
    if (S.current !== Number(id)) return; // another chat was opened meanwhile
    const before = S.detail && Number(S.detail.conversation.id) === Number(id) ? S.detail.conversation : null;
    S.detail = d;
    if (Array.isArray(d.team)) S.team = d.team;
    // Who can be @mentioned depends on who the chat is assigned to.
    const was = before && before.assignee ? before.assignee.id : null;
    const now = d.conversation.assignee ? d.conversation.assignee.id : null;
    if (before && was !== now) S.peopleFor = null;
    if ($('.lx-thread-head')) {
      keepFocus($('.lx-thread-head'), renderHeader);
      renderBanner();
      syncSubjectHint();
      // WhatsApp's 24-hour window opened (the visitor wrote) or closed: the reply box changes with it,
      // only where it has to. The Private note tab doesn't depend on the window, and a reply being
      // typed (text or files) is not swept away when the window closes; sending then explains why.
      const openBefore = Boolean(before && before.window && before.window.open);
      const openNow = Boolean(d.conversation.window && d.conversation.window.open);
      if (before && d.conversation.channel === 'whatsapp' && openBefore !== openNow && S.composer === 'reply' && $('#lxComposer')) {
        const closedShown = Boolean($('#lxComposer .lx-closed'));
        const ta = $('#lxText');
        const typed = Boolean((ta && ta.value.trim()) || S.files.length);
        if (openNow ? closedShown : (!closedShown && !typed)) redrawComposer();
      }
    }
    keepFocus($('#lxDetails'), renderDetails);
  }

  async function loadMessages(id, before = 0) {
    const data = await api(`/api/inbox/conversations/${id}/messages?limit=60${before ? `&before=${before}` : ''}`);
    if (S.current !== Number(id)) return;
    S.messages = before ? data.messages.concat(S.messages) : data.messages;
    S.hasOlder = data.hasMore;
  }

  // What an empty Subject box does: the first email gets a standard subject, later ones answer in the
  // same thread with "Re: " and the subject used last (as server/utils/outbox.js does).
  function subjectHint() {
    const sent = S.messages.filter((m) => !m.private);
    if (!sent.length) return 'Subject (if left empty: "Following up on your visit")';
    const lastSubject = [...sent].reverse().filter((m) => m.status !== 'failed').map((m) => String(m.subject || '').trim()).find(Boolean)
      || String((S.detail && S.detail.conversation.subject) || '').trim();
    if (!lastSubject) return 'Subject (leave empty to reply in the same thread)';
    return `Subject (if left empty: "${/^re:/i.test(lastSubject) ? lastSubject : `Re: ${lastSubject}`}")`;
  }

  function syncSubjectHint() {
    const subj = $('#lxSubject');
    if (subj) subj.placeholder = subjectHint();
  }

  async function refreshThread() {
    const id = S.current;
    if (!id) return;
    const box = $('#lxMessages');
    const atBottom = box ? box.scrollTop + box.clientHeight > box.scrollHeight - 80 : true;
    try {
      const data = await api(`/api/inbox/conversations/${id}/messages?limit=${Math.max(60, S.messages.length)}`);
      if (S.current !== id) return;
      S.messages = data.messages;
      S.hasOlder = data.hasMore;
      keepFocus($('#lxMessages'), () => renderMessages(atBottom));
      if (document.visibilityState === 'visible') api(`/api/inbox/conversations/${id}/read`, { method: 'POST', allowError: true }).then(() => live.scheduleSummary());
      const conv = S.detail && S.detail.conversation;
      syncSubjectHint();
      // WhatsApp: the 24-hour window may have changed. Email: the first email gives the chat its subject,
      // which the header and the Subject box show at once (loadDetail redraws them).
      if (conv && (conv.channel === 'whatsapp' || !conv.subject)) loadDetail(id).catch(() => {});
    } catch { /* next event retries */ }
  }

  function renderThread() {
    const c = S.detail.conversation;
    $('#lxThread').innerHTML = `
      <header class="lx-thread-head"></header>
      <div class="lx-banner" id="lxBanner"></div>
      <div class="lx-messages" id="lxMessages"></div>
      <div class="lx-composer" id="lxComposer"></div>`;
    renderHeader();
    renderBanner();
    renderMessages(true);
    renderComposer();
    $('#lxMessages').addEventListener('scroll', async (e) => {
      if (e.target.scrollTop < 40 && S.hasOlder && !S.loadingOlder) {
        S.loadingOlder = true;
        const h = e.target.scrollHeight;
        try {
          await loadMessages(c.id, S.messages[0].id);
          renderMessages(false);
          e.target.scrollTop = e.target.scrollHeight - h;
        } finally {
          S.loadingOlder = false;
        }
      }
    });
  }

  function renderHeader() {
    const d = S.detail;
    const c = d.conversation;
    // The number or address, unless it is already the title (a new contact with no name).
    const sub = [c.channel === 'whatsapp' ? `+${c.contactPhone}` : c.contactEmail, d.enquiry ? d.enquiry.company_name : '']
      .filter((v) => v && v !== contactTitle(c)).join(' · ');
    const head = $('.lx-thread-head');
    // A live update redraws the header; an open More menu stays open (with its new choices).
    const keepMenu = moreMenu.open;
    head.innerHTML = `
      <button type="button" class="lx-icon-btn lx-back" id="lxBack" aria-label="Back to conversations">${icon('back')}</button>
      <span class="lx-avatar lx-avatar-${c.channel}">${esc(initials(contactTitle(c)))}<span class="lx-avatar-badge">${icon(c.channel === 'email' ? 'mail' : 'whatsapp', 'icon')}</span></span>
      <div class="lx-head-text">
        <div class="lx-head-name">${esc(contactTitle(c))}</div>
        <div class="lx-head-sub">${esc(sub)}${c.channel === 'email' && c.subject ? ` · <span class="lx-head-subject">${esc(c.subject)}</span>` : ''}</div>
      </div>
      <div class="lx-head-actions">
        ${c.status === 'resolved'
          ? '<button type="button" class="lx-btn lx-btn-secondary" data-act="open">Reopen</button>'
          : '<button type="button" class="lx-btn lx-btn-primary" data-act="resolved" title="Resolve" aria-label="Resolve">' + icon('check', 'icon') + '<span class="lx-btn-label">Resolve</span></button>'}
        <div class="lx-menu-wrap">
          <button type="button" class="lx-icon-btn" id="lxMore" aria-label="More actions" aria-haspopup="true" aria-expanded="false" aria-controls="lxMoreMenu">⋯</button>
          <div class="lx-menu hidden" id="lxMoreMenu" role="menu">
            ${c.status !== 'open' ? '<button type="button" data-act="open">Mark as open</button>' : ''}
            ${c.status !== 'pending' ? '<button type="button" data-act="pending">Mark as pending</button>' : ''}
            <div class="lx-menu-label">Snooze until</div>
            <button type="button" data-snooze="1h">In 1 hour</button>
            <button type="button" data-snooze="tomorrow">Tomorrow, 9:00</button>
            <button type="button" data-snooze="week">Next Monday, 9:00</button>
            <button type="button" data-snooze="custom">Pick a date and time…</button>
          </div>
        </div>
        <button type="button" class="lx-icon-btn lx-details-toggle" id="lxDetailsToggle" aria-label="Show contact details" aria-controls="lxDetails" aria-expanded="false">${icon('user')}</button>
      </div>`;
    $('#lxBack').addEventListener('click', closeThread);
    $$('.lx-head-actions [data-act]').forEach((b) => b.addEventListener('click', () => {
      closeMoreMenu();
      const st = b.dataset.act;
      patchConversation({ status: st }, st === 'resolved' ? 'Conversation resolved' : st === 'pending' ? 'Marked as pending' : 'Conversation reopened');
    }));
    $('#lxMore').addEventListener('click', () => (moreMenu.open ? closeMoreMenu() : openMoreMenu()));
    $$('[data-snooze]').forEach((b) => b.addEventListener('click', () => snooze(b.dataset.snooze)));
    $('#lxDetailsToggle').addEventListener('click', toggleDetails);
    S.root.classList.toggle('lx-details-hidden', !S.showDetails);
    syncDetailsToggle();
    if (keepMenu) openMoreMenu();
  }

  // The More (⋯) menu: while it is open, one listener on the page closes it on a click outside it
  // or on Esc; closing it removes that listener again (redrawing the header closes it too).
  const moreMenu = { open: false };
  function onMoreOutside(e) {
    const wrap = e.target && e.target.closest ? e.target.closest('.lx-menu-wrap') : null;
    if (wrap && S.root && S.root.contains(wrap)) return; // the ⋯ button and the menu handle their own clicks
    closeMoreMenu();
  }
  function onMoreKey(e) {
    if (e.key !== 'Escape') return;
    // Only the menu closes: nothing underneath it (the contact panel, a drawer) hears this Esc.
    e.preventDefault();
    e.stopPropagation();
    closeMoreMenu(true);
  }
  function openMoreMenu() {
    const m = $('#lxMoreMenu');
    if (!m) return;
    m.classList.remove('hidden');
    const b = $('#lxMore');
    if (b) b.setAttribute('aria-expanded', 'true');
    if (!moreMenu.open) {
      moreMenu.open = true;
      document.addEventListener('click', onMoreOutside, true);
      document.addEventListener('keydown', onMoreKey, true);
    }
  }
  function closeMoreMenu(focusButton) {
    if (moreMenu.open) {
      moreMenu.open = false;
      document.removeEventListener('click', onMoreOutside, true);
      document.removeEventListener('keydown', onMoreKey, true);
    }
    const m = $('#lxMoreMenu');
    if (m) m.classList.add('hidden');
    const b = $('#lxMore');
    if (b) {
      b.setAttribute('aria-expanded', 'false');
      if (focusButton === true) b.focus();
    }
  }

  // Wide screens: a column that can be hidden. Smaller screens: a panel that slides over the chat.
  const detailsOverlay = () => Boolean(S.root && (S.root.classList.contains('lx-narrow') || S.root.classList.contains('lx-medium')));
  function detailsShown() {
    if (!S.root) return false;
    return detailsOverlay() ? S.root.classList.contains('lx-details-open') : Boolean(S.showDetails);
  }
  function syncDetailsToggle() {
    const t = $('#lxDetailsToggle');
    if (!t) return;
    const on = detailsShown();
    t.setAttribute('aria-expanded', String(on));
    t.setAttribute('aria-label', on ? 'Hide contact details' : 'Show contact details');
  }
  function toggleDetails() {
    if (detailsOverlay()) {
      S.root.classList.remove('lx-details-hidden');
      const opening = !S.root.classList.contains('lx-details-open');
      S.root.classList.toggle('lx-details-open', opening);
      syncDetailsToggle();
      // The panel lies over the chat: the focus goes into it, and back to the profile button after.
      if (opening) {
        const x = $('#lxDetailsClose');
        if (x) x.focus({ preventScroll: true });
      } else {
        const t = $('#lxDetailsToggle');
        if (t) t.focus({ preventScroll: true });
      }
      return;
    }
    S.showDetails = !S.showDetails;
    S.root.classList.toggle('lx-details-hidden', !S.showDetails);
    syncDetailsToggle();
    // Closed with its own x: the focus goes back to the profile button rather than getting lost.
    const panel = $('#lxDetails');
    if (!S.showDetails && panel && panel.contains(document.activeElement)) {
      const t = $('#lxDetailsToggle');
      if (t) t.focus({ preventScroll: true });
    }
  }

  // Esc closes the contact panel lying over the chat (medium and narrow screens), unless something
  // above it (a dialog, the filters, "keep editing or leave?", a drawer) takes this Esc first, or the
  // focus is somewhere else on the page.
  function onDetailsKey(e) {
    if (e.key !== 'Escape' || e.defaultPrevented || !S.root || !S.root.isConnected) return;
    if (!detailsOverlay() || !S.root.classList.contains('lx-details-open')) return;
    if (document.querySelector('.lx-dialog-backdrop, .unsaved-layer, .lx-fpop-layer, .docs-overlay')) return;
    const a = document.activeElement;
    if (a && a !== document.body && !S.root.contains(a)) return;
    e.preventDefault();
    e.stopPropagation();
    toggleDetails();
  }

  function snoozeTime(kind) {
    const d = new Date();
    if (kind === '1h') return new Date(d.getTime() + 3600 * 1000);
    if (kind === 'tomorrow') { d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return d; }
    if (kind === 'week') { const add = ((8 - d.getDay()) % 7) || 7; d.setDate(d.getDate() + add); d.setHours(9, 0, 0, 0); return d; }
    return null;
  }

  function snooze(kind) {
    closeMoreMenu();
    if (kind !== 'custom') {
      const when = snoozeTime(kind);
      patchConversation({ status: 'snoozed', snoozedUntil: when.toISOString() }, `Snoozed until ${when.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}`);
      return;
    }
    const min = new Date(Date.now() + 5 * 60000);
    const local = new Date(min.getTime() - min.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    dialog('Snooze until', `<label class="lx-field"><span>Date and time</span><input type="datetime-local" id="lxSnoozeAt" min="${local}" value="${local}" class="lx-input"/></label>
      <p class="lx-hint">The conversation leaves the open list and comes back at this time, or earlier if the visitor writes.</p>`, 'Snooze', async (box) => {
      const v = $('#lxSnoozeAt', box).value;
      if (!v) throw new Error('Choose a date and time');
      const when = new Date(v);
      await patchConversation({ status: 'snoozed', snoozedUntil: when.toISOString() }, `Snoozed until ${when.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}`);
    });
  }

  async function patchConversation(body, okText) {
    try {
      await api(`/api/inbox/conversations/${S.current}`, { method: 'PATCH', body });
      if (okText) cfg.toast(okText);
      if (body.status && body.status !== 'open' && S.status === 'open') {
        // It leaves the open list; stay on it until the person moves on.
      }
      if (body.assigneeId !== undefined && !isAdmin()) { closeThread(); return; }
      await loadDetail(S.current);
      scheduleListReload();
    } catch (err) {
      cfg.toast(err.message, true);
      if (S.current) loadDetail(S.current).catch(() => {});
    }
  }

  function renderBanner() {
    const c = S.detail.conversation;
    const box = $('#lxBanner');
    if (!box) return;
    const parts = [];
    if (c.status === 'snoozed' && c.snoozedUntil) parts.push(`<div class="lx-banner-row lx-banner-info">${icon('clock', 'icon')}Snoozed until ${esc(new Date(c.snoozedUntil).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }))}. It reopens then, or when the visitor writes.</div>`);
    if (c.status === 'resolved') parts.push(`<div class="lx-banner-row lx-banner-info">${icon('check', 'icon')}Resolved. It reopens by itself if the visitor writes again.</div>`);
    if (c.channel === 'whatsapp') {
      if (c.window.open) {
        const hrs = Math.max(0, Math.round((new Date(c.window.closesAt) - Date.now()) / 3600000));
        parts.push(`<div class="lx-banner-row lx-banner-ok">${icon('clock', 'icon')}You can reply freely for ${hrs < 1 ? 'less than an hour' : `about ${hrs} hour${hrs === 1 ? '' : 's'}`}${S.mode === 'app' ? '' : " (WhatsApp's 24-hour window)"}.</div>`);
      } else if (c.window.closesAt) {
        // (Someone who has never written: the composer explains that a template comes first.)
        parts.push(`<div class="lx-banner-row lx-banner-warn">${icon('clock', 'icon')}The visitor has not written in the last 24 hours, so WhatsApp only allows an approved template. When they reply, you can chat normally.</div>`);
      }
    }
    box.innerHTML = parts.join('');
  }

  function attachmentHtml(a) {
    if (/^image\//.test(a.mime)) return `<button type="button" class="lx-att-img" data-att="${a.id}" title="${esc(a.fileName)}"><img alt="${esc(a.fileName)}" data-src-att="${a.id}"/></button>`;
    if (/^audio\//.test(a.mime)) return `<div class="lx-att-audio"><audio controls preload="none" data-src-att="${a.id}"></audio><button type="button" class="lx-att-dl" data-dl="${a.id}">${icon('download', 'icon')}</button></div>`;
    if (/^video\//.test(a.mime)) return `<div class="lx-att-audio"><video controls preload="none" data-src-att="${a.id}"></video></div>`;
    return `<div class="lx-att-file">
      <span class="lx-att-file-icon">${icon('file', 'icon')}</span>
      <button type="button" class="lx-att-name" data-att="${a.id}">${esc(a.fileName)}</button>
      <span class="lx-att-size">${fmtSize(a.size)}</span>
      <button type="button" class="lx-att-dl" data-dl="${a.id}" aria-label="Download ${esc(a.fileName)}">${icon('download', 'icon')}</button>
    </div>`;
  }

  function senderLabel(m) {
    if (m.direction === 'in') return '';
    if (!m.sender) return 'Automatic';
    return Number(m.sender.id) === Number(cfg.user.id) ? 'You' : m.sender.name;
  }

  function renderMessages(scrollToEnd) {
    const box = $('#lxMessages');
    if (!box) return;
    const c = S.detail.conversation;
    let lastDay = '';
    const html = [];
    if (S.hasOlder) html.push('<div class="lx-older">Scroll up for older messages</div>');
    if (!S.messages.length) html.push('<div class="lx-no-messages">No messages yet. Start the conversation below.</div>');
    for (const m of S.messages) {
      const day = new Date(m.createdAt).toDateString();
      if (day !== lastDay) {
        html.push(`<div class="lx-day"><span>${esc(fmtDay(m.createdAt))}</span></div>`);
        lastDay = day;
      }
      const cls = m.private ? 'note' : m.direction === 'in' ? 'in' : 'out';
      const all = S.messages.find((x) => x.id === m.id);
      const atts = (all.attachments || []).map(attachmentHtml).join('');
      const subject = c.channel === 'email' && m.subject && !m.private ? `<div class="lx-msg-subject">${esc(m.subject)}</div>` : '';
      const tag = m.private ? `<span class="lx-msg-tag">${icon('note', 'icon')}Private note</span>` : m.kind === 'template' ? '<span class="lx-msg-tag">Template</span>' : '';
      html.push(`
        <div class="lx-msg lx-msg-${cls}${m.status === 'failed' ? ' lx-msg-failed' : ''}" data-mid="${m.id}">
          <div class="lx-bubble">
            ${tag}${subject}
            ${m.body ? `<div class="lx-msg-body">${linkify(m.body)}</div>` : ''}
            ${atts ? `<div class="lx-atts">${atts}</div>` : ''}
            <div class="lx-msg-foot">
              ${senderLabel(m) ? `<span class="lx-msg-sender">${esc(senderLabel(m))}</span>` : ''}
              <span class="lx-msg-time">${esc(fmtClock(m.createdAt))}</span>
              ${m.direction === 'out' && !m.private ? statusTicks(m.status) : ''}
            </div>
          </div>
          ${m.status === 'failed' ? `<div class="lx-msg-error">Not delivered: ${esc(forReader(m.error) || 'unknown reason')}</div>` : ''}
        </div>`);
    }
    box.innerHTML = html.join('');
    $$('[data-src-att]', box).forEach(async (el) => {
      try { el.src = await blobUrl(Number(el.dataset.srcAtt)); } catch { el.replaceWith(document.createTextNode('(file not available)')); }
    });
    $$('[data-att]', box).forEach((b) => b.addEventListener('click', () => {
      const att = findAttachment(Number(b.dataset.att));
      if (att) openAttachment(att);
    }));
    $$('[data-dl]', box).forEach((b) => b.addEventListener('click', () => {
      const att = findAttachment(Number(b.dataset.dl));
      if (att) downloadAttachment(att);
    }));
    if (scrollToEnd) {
      // Again after layout settles: the contact panel and images change the thread's height.
      const end = () => { box.scrollTop = box.scrollHeight; };
      end();
      requestAnimationFrame(end);
      setTimeout(end, 250);
    }
  }

  function findAttachment(id) {
    for (const m of S.messages) {
      const a = (m.attachments || []).find((x) => Number(x.id) === id);
      if (a) return a;
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Composer: reply / private note, canned replies (/), mentions (@), files, templates
  // ---------------------------------------------------------------------------
  // One draft per composer tab: Reply (text, files and, for email, the subject) and Private note (text).
  // Switching tabs keeps each; the tab holding a hidden draft shows a dot, which the unsaved-changes
  // guard also counts (it only reads the visible box otherwise).
  const draftHasContent = (d) => Boolean(d && ((d.text && d.text.trim()) || (d.files && d.files.length)));

  function captureDraft() {
    const ta = $('#lxText');
    if (!ta) return; // WhatsApp's closed window shows no text box: nothing typed to keep
    const d = { text: ta.value };
    if (S.composer === 'reply') {
      d.files = S.files.slice();
      const subj = $('#lxSubject');
      if (subj) d.subject = subj.value;
    }
    S.drafts[S.composer] = d;
  }

  // Puts the draft of the tab on screen back into the box just drawn.
  function restoreDraft() {
    const ta = $('#lxText');
    const d = S.drafts[S.composer];
    if (!ta || !d) return;
    ta.value = d.text || '';
    const subj = $('#lxSubject');
    if (subj && d.subject) subj.value = d.subject;
    autoGrow(ta);
    syncSend();
    // Text put back by the page (not typed) still counts as an edit for "keep editing or leave?".
    if (ta.value.trim()) markEdited($('#lxComposer'));
  }

  function switchComposer(mode) {
    if (mode === S.composer || !S.detail) return;
    captureDraft();
    S.composer = mode;
    const d = S.drafts[mode];
    S.files = mode === 'reply' && d && d.files ? d.files.slice() : [];
    renderComposer();
    restoreDraft();
    const ta = $('#lxText');
    if (ta) ta.focus();
  }

  // Draws the composer again on the same tab (the WhatsApp window changed), keeping what was typed.
  // A live redraw: the focus stays where it is, and if it was in the composer it goes back to the
  // same place (the same caret in the box), or into the box when the button it was on is gone.
  function redrawComposer() {
    const box = $('#lxComposer');
    if (!box || !S.detail) return;
    keepFocus(box, () => {
      captureDraft();
      const d = S.drafts[S.composer];
      S.files = S.composer === 'reply' && d && d.files ? d.files.slice() : [];
      renderComposer({ focus: false });
      restoreDraft();
    }, () => $('#lxText') || $('#lxTemplateBtn2') || $('#lxComposer .lx-ctab.active'));
  }

  // The dot (and the words for screen readers) on a tab whose draft is not on screen.
  const DRAFT_DOT = '<span class="lx-ctab-dot" aria-hidden="true"></span><span class="lx-sr"> (unsent draft)</span>';
  const draftDot = (mode) => (mode !== S.composer && draftHasContent(S.drafts[mode]) ? DRAFT_DOT : '');

  // The dots drawn again on their own, so the box, its focus and its caret stay as they are.
  function syncDraftDots() {
    $$('#lxComposer .lx-ctab[data-mode]').forEach((b) => {
      const want = Boolean(draftDot(b.dataset.mode));
      if (want === Boolean(b.querySelector('.lx-ctab-dot'))) return;
      b.querySelectorAll('.lx-ctab-dot, .lx-sr').forEach((x) => x.remove());
      if (want) {
        b.insertAdjacentHTML('beforeend', DRAFT_DOT);
        markEdited(b.querySelector('.lx-ctab-dot'));
      }
    });
  }

  const sendKey = (conv, mode) => `${Number(conv)}:${mode}`;
  const sendLabel = () => `${icon('send', 'icon')}${S.composer === 'note' ? 'Add note' : 'Send'}`;

  // `focus: false` for a redraw the person didn't ask for (see redrawComposer).
  function renderComposer({ focus = true } = {}) {
    const c = S.detail.conversation;
    const box = $('#lxComposer');
    // A reply typed before the window closed stays on screen (sending explains why it can't go).
    const waClosed = c.channel === 'whatsapp' && !c.window.open && !draftHasContent(S.drafts.reply);
    const note = S.composer === 'note';
    box.classList.toggle('lx-composer-note', note);
    box.innerHTML = `
      <div class="lx-composer-tabs">
        <button type="button" class="lx-ctab${note ? '' : ' active'}" data-mode="reply" aria-pressed="${!note}">${icon('reply', 'icon')}Reply${draftDot('reply')}</button>
        <button type="button" class="lx-ctab${note ? ' active' : ''}" data-mode="note" aria-pressed="${note}">${icon('note', 'icon')}Private note${draftDot('note')}</button>
        ${c.channel === 'whatsapp' ? `<button type="button" class="lx-ctab lx-ctab-right" id="lxTemplateBtn">${icon('layers', 'icon')}Template</button>` : ''}
      </div>
      ${!note && waClosed ? `
        <div class="lx-closed">
          <p>${c.window && c.window.closesAt
            ? "WhatsApp's 24-hour window is closed. Send an approved template to start the conversation again."
            : (S.messages.some((m) => !m.private)
              ? "The visitor hasn't replied yet. Until they do, WhatsApp only allows approved templates."
              : 'WhatsApp lets you start a chat only with an approved template. Send one to begin.')}</p>
          <button type="button" class="lx-btn lx-btn-primary" id="lxTemplateBtn2">${icon('layers', 'icon')}Choose a template</button>
        </div>` : `
        ${!note && c.channel === 'email' ? `<input type="text" class="lx-input lx-subject" id="lxSubject" maxlength="300" placeholder="${esc(subjectHint())}"/>` : ''}
        <div class="lx-compose-area">
          <div class="lx-popup hidden" id="lxPopup" role="listbox"></div>
          <textarea id="lxText" rows="2" placeholder="${note ? 'Note for your team. Only LISCO users see it. Type @ to mention someone.' : (S.mode === 'app' ? 'Type a message…' : 'Type a message. Type / for a saved reply. Ctrl+Enter sends.')}"></textarea>
          <div class="lx-files" id="lxFiles"></div>
          <div class="lx-compose-actions">
            ${note ? '' : `<label class="lx-icon-btn" title="Attach files">${icon('paperclip')}<input type="file" id="lxFileInput" multiple hidden/></label>`}
            <button type="button" class="lx-icon-btn" id="lxCannedBtn" title="Saved replies">/</button>
            <span class="lx-compose-hint">${note ? 'Private' : c.channel === 'email' ? `To ${esc(c.contactEmail)}` : `To +${esc(c.contactPhone)}`}</span>
            <button type="button" class="lx-btn lx-btn-primary lx-send" id="lxSend">${sendLabel()}</button>
          </div>
        </div>`}`;
    $$('.lx-ctab[data-mode]', box).forEach((b) => b.addEventListener('click', () => switchComposer(b.dataset.mode)));
    // The guard sees the draft waiting in the other tab through its dot.
    $$('.lx-ctab-dot', box).forEach(markEdited);
    ['#lxTemplateBtn', '#lxTemplateBtn2'].forEach((sel) => { const b = $(sel, box); if (b) b.addEventListener('click', openTemplatePicker); });
    const ta = $('#lxText', box);
    if (!ta) return;
    ta.addEventListener('input', () => { autoGrow(ta); updatePopup(ta); syncSend(); });
    ta.addEventListener('keydown', (e) => {
      const popup = $('#lxPopup');
      if (!popup.classList.contains('hidden')) {
        const items = $$('.lx-popup-item', popup);
        let idx = items.findIndex((i) => i.classList.contains('active'));
        if (e.key === 'ArrowDown') { e.preventDefault(); idx = Math.min(items.length - 1, idx + 1); }
        else if (e.key === 'ArrowUp') { e.preventDefault(); idx = Math.max(0, idx - 1); }
        else if (e.key === 'Enter' || e.key === 'Tab') { if (items[idx]) { e.preventDefault(); items[idx].click(); return; } }
        // This Esc only closes the list (not the contact panel or anything else on the page).
        else if (e.key === 'Escape') { e.preventDefault(); popup.classList.add('hidden'); return; }
        items.forEach((i, n) => i.classList.toggle('active', n === idx));
        return;
      }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); }
    });
    $('#lxSend', box).addEventListener('click', send);
    $('#lxCannedBtn', box).addEventListener('click', () => { ta.value = `/${ta.value.replace(/^\//, '')}`; ta.focus(); updatePopup(ta); syncSend(); });
    const fi = $('#lxFileInput', box);
    if (fi) fi.addEventListener('change', () => { S.files = S.files.concat(Array.from(fi.files)).slice(0, 10); fi.value = ''; renderFiles(); });
    renderFiles();
    if (focus) ta.focus({ preventScroll: true });
  }

  // Send (or Add note) stays off until there is text or a file, like Save buttons elsewhere, and
  // while this tab's reply or note is being sent (also in a box drawn again meanwhile), so the same
  // message can't go twice.
  function syncSend() {
    const btn = $('#lxSend');
    const ta = $('#lxText');
    if (!btn || !ta) return;
    const sending = S.sending.has(sendKey(S.current, S.composer));
    if (sending !== Boolean(btn.dataset.sending)) {
      if (sending) { btn.dataset.sending = '1'; btn.textContent = 'Sending…'; } else { delete btn.dataset.sending; btn.innerHTML = sendLabel(); }
    }
    if (sending) { btn.disabled = true; btn.title = ''; return; }
    const empty = !ta.value.trim() && !S.files.length;
    btn.disabled = empty;
    btn.title = empty ? (S.composer === 'note' ? 'Write the note first' : 'Write a message or attach a file') : '';
  }

  function autoGrow(ta) {
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(220, ta.scrollHeight)}px`;
  }

  function renderFiles() {
    const box = $('#lxFiles');
    if (!box) return;
    box.innerHTML = S.files.map((f, i) => `<span class="lx-file-chip">${icon('paperclip', 'icon')}${esc(f.name)} <small>${fmtSize(f.size)}</small><button type="button" data-rm="${i}" aria-label="Remove ${esc(f.name)}">×</button></span>`).join('');
    $$('[data-rm]', box).forEach((b) => b.addEventListener('click', () => { S.files.splice(Number(b.dataset.rm), 1); renderFiles(); }));
    // Attached files count for "keep editing or leave?" like typed text (the empty list hides itself).
    if (S.files.length) markEdited(box);
    syncSend();
  }

  // The saved replies and the people a note can @mention are fetched once (one request at a time,
  // shared by every keystroke that waits for it) and kept.
  function loadCanned() {
    if (S.cannedLoaded) return Promise.resolve(S.canned);
    if (S.cannedReq) return S.cannedReq;
    const req = api('/api/inbox/canned')
      .then((d) => { S.canned = d.canned || []; S.cannedLoaded = true; return S.canned; })
      .catch(() => S.canned)
      .finally(() => { if (S.cannedReq === req) S.cannedReq = null; });
    S.cannedReq = req;
    return req;
  }

  function loadPeople() {
    const conv = S.current;
    if (S.peopleFor === conv) return Promise.resolve(S.people);
    if (S.peopleReq && S.peopleReq.conv === conv) return S.peopleReq.promise;
    const promise = api(`/api/inbox/conversations/${conv}/mentionable`)
      .then((d) => {
        const people = d.people || [];
        if (S.current === conv) { S.people = people; S.peopleFor = conv; }
        return people;
      })
      .catch(() => [])
      .finally(() => { if (S.peopleReq && S.peopleReq.promise === promise) S.peopleReq = null; });
    S.peopleReq = { conv, promise };
    return promise;
  }

  const SLASH_RE = /(^|\s)\/([\w-]*)$/;
  const MENTION_RE = /(^|\s)@([\w.-]*)$/;

  async function updatePopup(ta) {
    const popup = $('#lxPopup');
    const before = ta.value.slice(0, ta.selectionStart);
    const mode = S.composer;
    const conv = S.current;
    const slash = mode === 'reply' ? SLASH_RE.exec(before) : null;
    const mention = mode === 'note' ? MENTION_RE.exec(before) : null;
    // After each wait for the server: if the text before the cursor changed (another keystroke, a
    // pick, Send), another tab or chat is on screen, this answer is stale. The call for the newer text
    // draws the list; a late answer never rewrites the text or pops up after the note was sent.
    const stale = () => !ta.isConnected || S.composer !== mode || S.current !== conv || ta.value.slice(0, ta.selectionStart) !== before;
    let items = [];
    if (slash) {
      const canned = await loadCanned();
      if (stale()) return;
      const q = slash[2].toLowerCase();
      items = canned.filter((c) => c.shortCode.includes(q) || c.content.toLowerCase().includes(q)).slice(0, 8)
        .map((c) => ({ html: `<b>/${esc(c.shortCode)}</b><span>${esc(c.content.slice(0, 90))}</span>`, apply: () => replaceToken(ta, SLASH_RE, c.content) }));
      if (!items.length) items = [{ html: `<span>No saved reply matches. ${isAdmin() ? 'Add them under Settings → Saved replies & labels.' : 'Ask an admin to add saved replies.'}</span>`, apply: () => popup.classList.add('hidden') }];
    } else if (mention) {
      const people = await loadPeople();
      if (stale()) return;
      const q = mention[2].toLowerCase();
      items = people.filter((p) => p.username.toLowerCase().includes(q) || p.name.toLowerCase().includes(q)).slice(0, 8)
        .map((p) => ({ html: `<b>@${esc(p.username)}</b><span>${esc(p.name)}</span>`, apply: () => replaceToken(ta, MENTION_RE, `@${p.username} `) }));
    }
    if (!items.length) { popup.classList.add('hidden'); return; }
    popup.innerHTML = items.map((it, i) => `<button type="button" class="lx-popup-item${i === 0 ? ' active' : ''}" data-i="${i}">${it.html}</button>`).join('');
    popup.classList.remove('hidden');
    $$('.lx-popup-item', popup).forEach((b) => b.addEventListener('mousedown', (e) => { e.preventDefault(); items[Number(b.dataset.i)].apply(); popup.classList.add('hidden'); autoGrow(ta); }));
    $$('.lx-popup-item', popup).forEach((b) => b.addEventListener('click', () => { items[Number(b.dataset.i)].apply(); popup.classList.add('hidden'); autoGrow(ta); }));
  }

  // Replaces the "/word" or "@name" just before the cursor, as it is now (never an older match).
  function replaceToken(ta, re, value) {
    const cursor = ta.selectionStart;
    const match = re.exec(ta.value.slice(0, cursor));
    if (!match) return;
    const start = cursor - match[0].length + match[1].length;
    ta.value = ta.value.slice(0, start) + value + ta.value.slice(cursor);
    const pos = start + value.length;
    ta.setSelectionRange(pos, pos);
    ta.focus();
    syncSend();
  }

  async function send() {
    const ta = $('#lxText');
    const btn = $('#lxSend');
    if (!ta || !btn || btn.disabled) return;
    // The chat and tab this goes from: the answer may come when another tab (or chat) is on screen.
    const conv = S.current;
    const mode = S.composer;
    const key = sendKey(conv, mode);
    if (S.sending.has(key)) return;
    const note = mode === 'note';
    const raw = ta.value;
    const textValue = raw.trim();
    const files = S.files.slice();
    if (!textValue && !files.length) { cfg.toast(note ? 'Write the note first' : 'Write a message or attach a file', true); return; }
    const subj = $('#lxSubject');
    const subject = subj ? subj.value.trim() : '';
    const fd = new FormData();
    fd.append('text', textValue);
    if (note) fd.append('private', 'true');
    if (subject) fd.append('subject', subject);
    files.forEach((f) => fd.append('files', f, f.name));
    const failed = note ? "Couldn't add the note" : "Couldn't send the message";
    S.sending.add(key);
    syncSend();
    try {
      const res = await api(`/api/inbox/conversations/${conv}/messages`, { method: 'POST', body: fd, allowError: true })
        .catch(() => { throw new Error(`${failed}. Check the internet connection and try again.`); });
      // Sent means the server answered with the message (WhatsApp may still not have delivered it).
      if (!(res.messages && res.messages.length)) throw new Error(res.error || `${failed} just now. Try again in a moment.`);
      if (res.error) cfg.toast(`Not delivered: ${res.error}`, true);
      dropSent(conv, mode, { raw, text: textValue, subject, files });
      if (S.current === conv) await refreshThread();
    } catch (err) {
      // Not sent: it stays, in its box or as the draft of its tab (with the dot).
      cfg.toast(err.message, true);
    } finally {
      S.sending.delete(key);
      syncSend();
    }
  }

  // After a send, what was sent stops being a draft of the tab it went from, wherever that draft is
  // now: in the box on screen, or kept for the tab while the other one is shown. So it never comes
  // back to be sent twice. Text typed after it and files attached meanwhile stay.
  function dropSent(conv, mode, sent) {
    if (S.current !== conv) return; // another chat is open now: its drafts are its own
    const textLeft = (t) => {
      const s = String(t || '');
      if (s.startsWith(sent.raw)) return s.slice(sent.raw.length).replace(/^\s+/, '');
      return s.trim() === sent.text ? '' : s;
    };
    const unsent = (files) => (files || []).filter((f) => !sent.files.includes(f));
    const d = S.drafts[mode];
    if (S.composer !== mode && d) {
      d.text = textLeft(d.text);
      d.files = unsent(d.files);
      if (d.subject && d.subject.trim() === sent.subject) d.subject = '';
      if (!draftHasContent(d) && !d.subject) delete S.drafts[mode];
    }
    if (S.composer === mode) {
      delete S.drafts[mode]; // the tab is on screen: its draft is what its box holds
      S.files = unsent(S.files);
      const ta = $('#lxText');
      if (ta) {
        const left = textLeft(ta.value);
        if (left !== ta.value) ta.value = left;
        autoGrow(ta);
      }
      const subj = $('#lxSubject');
      if (subj && subj.value.trim() === sent.subject) subj.value = '';
      renderFiles();
    }
    syncDraftDots();
  }

  // Only approved templates without a document, picture or video header can be sent from a chat.
  const MEDIA_HEADER = { DOCUMENT: 'a document', IMAGE: 'a picture', VIDEO: 'a video' };
  const sendableTemplate = (t) => String(t.status || 'APPROVED').toUpperCase() === 'APPROVED' && !MEDIA_HEADER[String(t.headerFormat || '').toUpperCase()];

  // Why the other templates are not in the list, e.g. "2 others are waiting for Meta's approval."
  function hiddenTemplatesText(all) {
    const others = all.filter((t) => !sendableTemplate(t));
    if (!others.length) return '';
    const status = (t) => String(t.status || 'APPROVED').toUpperCase();
    const waiting = others.filter((t) => ['PENDING', 'IN_APPEAL'].includes(status(t))).length;
    const media = others.filter((t) => status(t) === 'APPROVED');
    const refused = others.length - waiting - media.length;
    const kinds = [...new Set(media.map((t) => MEDIA_HEADER[String(t.headerFormat).toUpperCase()]))];
    const needs = kinds.length === 1 ? kinds[0] : `${kinds.slice(0, -1).join(', ')} or ${kinds[kinds.length - 1]}`;
    const parts = [];
    if (waiting) parts.push([waiting, `${waiting === 1 ? 'is' : 'are'} waiting for Meta's approval`]);
    if (refused) parts.push([refused, `${refused === 1 ? 'was' : 'were'} not approved by Meta`]);
    if (media.length) parts.push([media.length, `${media.length === 1 ? 'needs' : 'need'} ${needs}`]);
    const n = others.length;
    // "others" next to templates that can be sent; "templates" when none can.
    const noun = others.length === all.length ? `template${n === 1 ? '' : 's'}` : `other${n === 1 ? '' : 's'}`;
    if (parts.length === 1) return `${n} ${noun} ${parts[0][1]}.`;
    const list = parts.map(([k, text]) => `${k} ${text}`);
    return `${n} ${noun} are not offered: ${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}.`;
  }

  async function openTemplatePicker() {
    if (!S.templates) {
      // Admins also get the templates that are not approved yet, to say why they are missing.
      try { S.templates = (await api(`/api/inbox/templates${isAdmin() ? '?all=1' : ''}`)).templates; } catch (err) { cfg.toast(err.message, true); return; }
    }
    const usable = S.templates.filter(sendableTemplate);
    const why = hiddenTemplatesText(S.templates);
    if (!usable.length) {
      const what = S.templates.length ? `Only approved text templates can be sent here. ${why}` : 'No approved WhatsApp templates yet.';
      dialog('Send a template', `<p class="lx-hint" id="lxTplNote">${esc(what)} ${isAdmin() ? 'Create one under Templates → WhatsApp, or in WhatsApp Manager, then click "Refresh from Meta".' : 'Ask an admin to add one.'}</p>`, null);
      return;
    }
    const d = S.detail;
    const guess = [d.conversation.contactName || 'there', d.enquiry ? d.enquiry.exhibition_name : '', cfg.user.name];
    dialog('Send a WhatsApp template', `
      <label class="lx-field"><span>Template</span>
        <select class="lx-input" id="lxTplSel">${usable.map((t, i) => `<option value="${i}">${esc(t.name)} (${esc(t.language)})</option>`).join('')}</select>
      </label>
      ${why ? `<p class="lx-hint lx-tpl-note" id="lxTplNote">Only approved text templates can be sent here. ${esc(why)}</p>` : ''}
      <div id="lxTplVars"></div>
      <div class="lx-tpl-preview" id="lxTplPreview"></div>`, 'Send template', async (box) => {
      const t = usable[Number($('#lxTplSel', box).value)];
      const params = $$('[data-var]', box).map((i) => i.value.trim());
      const res = await api(`/api/inbox/conversations/${S.current}/template`, { method: 'POST', body: { name: t.name, language: t.language, params }, allowError: true });
      if (res.error && !(res.messages && res.messages.length)) throw new Error(res.error);
      if (res.error) cfg.toast(`Not delivered: ${res.error}`, true);
      else cfg.toast('Template sent');
      await refreshThread();
    }, (box) => {
      const draw = () => {
        const t = usable[Number($('#lxTplSel', box).value)];
        $('#lxTplVars', box).innerHTML = Array.from({ length: t.variableCount }, (_, i) => `
          <label class="lx-field"><span>Value for {{${i + 1}}}</span><input class="lx-input" data-var="${i}" value="${esc(guess[i] || '')}" maxlength="1024"/></label>`).join('');
        const preview = () => {
          const vals = $$('[data-var]', box).map((x) => x.value || `{{${Number(x.dataset.var) + 1}}}`);
          $('#lxTplPreview', box).innerHTML = `<div class="lx-tpl-bubble">${linkify(t.body.replace(/\{\{\s*(\d+)\s*\}\}/g, (m, n) => vals[Number(n) - 1] ?? m))}</div>`;
        };
        $$('[data-var]', box).forEach((x) => x.addEventListener('input', preview));
        preview();
      };
      $('#lxTplSel', box).addEventListener('change', draw);
      draw();
    });
  }

  // ---------------------------------------------------------------------------
  // New chat (admins): pick a visitor from the enquiries, or type a new email address / WhatsApp number
  // ---------------------------------------------------------------------------
  function typedEmail(v) {
    const e = String(v || '').trim().toLowerCase();
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : '';
  }

  function typedPhone(v) {
    const raw = String(v || '').trim();
    if (!/^\+?[\d\s()-]{8,}$/.test(raw)) return '';
    let d = raw.replace(/\D/g, '');
    if (d.length === 10) d = `91${d}`;
    if (d.length === 11 && d.startsWith('0')) d = `91${d.slice(1)}`;
    return d.length >= 8 && d.length <= 15 ? d : '';
  }

  function openNewChat() {
    if (!canStart()) return;
    // resultsFor: the search (on st.channel) the rows on screen belong to.
    const st = { channel: S.channel || 'whatsapp', q: '', contacts: [], loading: true, pick: null, seq: 0, timer: null, resultsFor: null };
    // Back in the reply box of the chat on screen (after "Keep editing", or when that chat was picked).
    const backToReply = () => setTimeout(() => { const t = $('#lxText'); if (t) t.focus(); }, 0);
    const wrap = dialog('New chat', `
      <div class="lx-seg" role="radiogroup" aria-label="Channel">
        <button type="button" class="lx-seg-btn" role="radio" data-nc-channel="whatsapp">${icon('whatsapp', 'icon')}WhatsApp</button>
        <button type="button" class="lx-seg-btn" role="radio" data-nc-channel="email">${icon('mail', 'icon')}Email</button>
      </div>
      <div class="lx-search">
        ${icon('search', 'icon lx-search-icon')}
        <input type="search" id="lxNcSearch" autocomplete="off" aria-label="Search visitors" />
      </div>
      <div class="lx-nc-list" id="lxNcList" role="listbox" aria-label="Visitors"></div>
      <label class="lx-field hidden" id="lxNcNameWrap"><span>Name <em class="lx-optional">(optional)</em></span>
        <input class="lx-input" id="lxNcName" maxlength="200" placeholder="Who are you writing to?" />
      </label>
      <p class="lx-hint" id="lxNcHint"></p>`, 'Start chat', async (box) => {
      if (!st.pick) throw new Error('Choose who to chat with.');
      // The chat already on screen: nothing to open, and what is typed in it stays.
      if (st.pick.conversationId && Number(st.pick.conversationId) === Number(S.current)) { backToReply(); return; }
      // Opening another chat would throw away a reply or note typed here: "keep editing or leave?" first.
      // "Keep editing" closes this window and goes back to the reply.
      if (!(await confirmLeave())) { backToReply(); return; }
      const body = { channel: st.channel };
      if (st.pick.enquiryId) body.enquiryId = st.pick.enquiryId;
      else {
        body[st.channel === 'email' ? 'email' : 'phone'] = st.pick.key;
        body.name = $('#lxNcName', box).value.trim();
      }
      const res = await api('/api/inbox/conversations', { method: 'POST', body });
      if (Number(res.id) === Number(S.current)) { backToReply(); return; }
      await open(res.id);
      loadList(true);
      if (res.created) cfg.toast(st.channel === 'email' ? 'Chat started. Write the subject and message.' : 'Chat started. Send a template to begin.');
    });
    wrap.querySelector('.lx-dialog').classList.add('lx-dialog-newchat');
    // Fixed at the top, so the search box and the rows never move while the list grows or shrinks.
    wrap.classList.add('lx-dialog-top');
    const ok = wrap.querySelector('[data-ok]');
    const search = $('#lxNcSearch', wrap);
    const list = $('#lxNcList', wrap);

    const keyOf = (c) => (st.channel === 'email' ? c.email : c.phone);
    const showPhone = (p) => (p ? `+${p}` : '');
    const fresh = () => !st.loading && st.resultsFor === `${st.channel}|${st.q}`;

    function draw() {
      const isMail = st.channel === 'email';
      $$('[data-nc-channel]', wrap).forEach((b) => {
        const on = b.dataset.ncChannel === st.channel;
        b.classList.toggle('active', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
      });
      search.placeholder = isMail ? 'Search visitors, or type an email address' : 'Search visitors, or type a WhatsApp number';
      // "New contact" or "Has a chat" for a typed number or address only once the search for exactly
      // that text has answered: no row (and Name box) that appears and goes again a moment later.
      const typedKey = fresh() ? (isMail ? typedEmail(st.q) : typedPhone(st.q)) : '';
      const exact = typedKey && st.contacts.some((c) => keyOf(c) === typedKey);
      const known = typedKey && !exact && st.existing && st.existing.key === typedKey ? st.existing : null;
      const newRow = Boolean(typedKey && !exact && !known);
      const rows = [];
      if (known) {
        const sel = st.pick && st.pick.conversationId === known.id && !st.pick.enquiryId ? ' selected' : '';
        rows.push(`<button type="button" class="lx-nc-item${sel}" role="option" aria-selected="${sel ? 'true' : 'false'}" data-nc-known>
          <span class="lx-avatar lx-avatar-${st.channel} lx-nc-avatar">${esc(initials(known.name || typedKey))}</span>
          <span class="lx-nc-main"><span class="lx-nc-name">${esc(known.name || (isMail ? typedKey : showPhone(typedKey)))}</span><span class="lx-nc-sub">${esc(isMail ? typedKey : showPhone(typedKey))}</span></span>
          <span class="lx-nc-tag">Has a chat</span>
        </button>`);
      } else if (typedKey && !exact) {
        const sel = st.pick && !st.pick.enquiryId ? ' selected' : '';
        rows.push(`<button type="button" class="lx-nc-item lx-nc-new${sel}" role="option" aria-selected="${sel ? 'true' : 'false'}" data-nc-new>
          <span class="lx-avatar lx-avatar-${st.channel} lx-nc-avatar">${icon('plus', 'icon')}</span>
          <span class="lx-nc-main"><span class="lx-nc-name">New contact</span><span class="lx-nc-sub">${esc(isMail ? typedKey : showPhone(typedKey))}</span></span>
        </button>`);
      }
      st.contacts.forEach((c, i) => {
        const sel = st.pick && st.pick.enquiryId === c.enquiryId ? ' selected' : '';
        const reach = isMail ? (c.email || 'No email address') : (c.phone ? showPhone(c.phone) : 'No WhatsApp number');
        rows.push(`<button type="button" class="lx-nc-item${sel}" role="option" aria-selected="${sel ? 'true' : 'false'}" data-nc-i="${i}" ${c.reachable ? '' : 'disabled'}>
          <span class="lx-avatar lx-avatar-${st.channel} lx-nc-avatar">${esc(initials(c.name))}</span>
          <span class="lx-nc-main">
            <span class="lx-nc-name">${esc(c.name)}${c.company ? `<span class="lx-nc-company"> · ${esc(c.company)}</span>` : ''}</span>
            <span class="lx-nc-sub">${esc(reach)}${c.exhibition ? ` · ${esc(c.exhibition)}` : ''}</span>
          </span>
          ${c.conversationId ? '<span class="lx-nc-tag">Has a chat</span>' : ''}
        </button>`);
      });
      if (!rows.length) {
        rows.push(`<div class="lx-nc-empty">${st.loading ? 'Searching…' : (st.q
          ? (isMail ? 'No visitor matches. Type a full email address to write to someone new.' : 'No visitor matches. Type a full WhatsApp number, with the country code, to message someone new.')
          : 'No visitors yet.')}</div>`);
      }
      list.innerHTML = rows.join('');
      const isNew = st.pick && !st.pick.enquiryId && !st.pick.conversationId;
      // The Name box shows with the "New contact" row (not only once it is picked), so picking it
      // doesn't make the window grow; it goes when a visitor from the list is picked instead.
      $('#lxNcNameWrap', wrap).classList.toggle('hidden', !(newRow && (!st.pick || isNew)));
      ok.disabled = !st.pick;
      ok.textContent = st.pick && st.pick.conversationId ? 'Open chat' : 'Start chat';
      $('#lxNcHint', wrap).textContent = isMail
        ? 'You write the subject and message next. Their replies come back here.'
        : "WhatsApp only lets businesses start a chat with an approved template, so you'll pick one next.";
    }

    async function fetchContacts() {
      const seq = ++st.seq;
      const want = `${st.channel}|${st.q}`;
      st.loading = true;
      draw();
      try {
        const data = await api(`/api/inbox/contacts?channel=${st.channel}&q=${encodeURIComponent(st.q)}`);
        if (seq !== st.seq) return;
        const contacts = data.contacts || [];
        // Someone who isn't a visitor may already have a chat with this exact number or address.
        let existing = null;
        const key = st.channel === 'email' ? typedEmail(st.q) : typedPhone(st.q);
        if (key && !contacts.some((c) => keyOf(c) === key)) {
          const found = await api(`/api/inbox/conversations?channel=${st.channel}&tab=all&status=all&limit=20&q=${encodeURIComponent(st.channel === 'email' ? key : key.slice(-10))}`).catch(() => null);
          if (seq !== st.seq) return;
          const conv = found && (found.conversations || []).find((c) => (st.channel === 'email' ? c.contactEmail : c.contactPhone) === key);
          if (conv) existing = { key, id: Number(conv.id), name: conv.contactName || '' };
        }
        st.contacts = contacts;
        st.existing = existing;
      } catch (err) {
        if (seq !== st.seq) return;
        st.contacts = [];
        st.existing = null;
        cfg.toast(err.message, true);
      }
      st.loading = false;
      st.resultsFor = want;
      list.style.minHeight = '';
      // Keep the choice only if it is still on screen.
      if (st.pick && st.pick.enquiryId && !st.contacts.some((c) => c.enquiryId === st.pick.enquiryId)) st.pick = null;
      draw();
    }

    function pickNew() {
      const key = st.channel === 'email' ? typedEmail(st.q) : typedPhone(st.q);
      st.pick = key ? { key } : null;
      draw();
      if (st.pick) $('#lxNcName', wrap).focus();
    }

    $$('[data-nc-channel]', wrap).forEach((b) => b.addEventListener('click', () => {
      if (st.channel === b.dataset.ncChannel) return;
      // The other channel's list never shows under this tab, not even for a moment: the rows go at
      // once and the box keeps its height until this channel's visitors arrive.
      list.style.minHeight = `${list.offsetHeight}px`;
      st.channel = b.dataset.ncChannel;
      st.pick = null;
      st.contacts = [];
      st.existing = null;
      st.resultsFor = null;
      clearTimeout(st.timer);
      fetchContacts();
      search.focus();
    }));
    search.addEventListener('input', () => {
      st.q = search.value.trim();
      if (st.pick && !st.pick.enquiryId) st.pick = null;
      draw();
      clearTimeout(st.timer);
      st.timer = setTimeout(fetchContacts, 250);
    });
    search.addEventListener('keydown', async (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      if (st.pick) { ok.click(); return; }
      // Enter right after typing: look the text up now rather than picking a row of the last search.
      if (!fresh()) { clearTimeout(st.timer); await fetchContacts(); }
      if (st.pick) return;
      const first = list.querySelector('.lx-nc-item:not(:disabled)');
      if (first) first.click();
    });
    const nameBox = $('#lxNcName', wrap);
    // Typing a name is choosing the new contact it belongs to.
    nameBox.addEventListener('input', () => {
      if (st.pick && (st.pick.enquiryId || st.pick.conversationId)) return;
      if (!st.pick) { const key = st.channel === 'email' ? typedEmail(st.q) : typedPhone(st.q); if (key) { st.pick = { key }; draw(); } }
    });
    nameBox.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      if (!st.pick) { const key = st.channel === 'email' ? typedEmail(st.q) : typedPhone(st.q); if (key) { st.pick = { key }; draw(); } }
      ok.click();
    });
    list.addEventListener('click', (e) => {
      const item = e.target.closest('.lx-nc-item');
      if (!item || item.disabled) return;
      if (item.hasAttribute('data-nc-new')) { pickNew(); return; }
      if (item.hasAttribute('data-nc-known')) { st.pick = { key: st.existing.key, conversationId: st.existing.id }; draw(); return; }
      const c = st.contacts[Number(item.dataset.ncI)];
      st.pick = { enquiryId: c.enquiryId, conversationId: c.conversationId };
      draw();
    });
    list.addEventListener('dblclick', (e) => {
      const item = e.target.closest('.lx-nc-item');
      if (item && !item.disabled && st.pick) ok.click();
    });
    fetchContacts();
    // The search box gets the cursor, unless the person is already typing in another box here.
    setTimeout(() => {
      const a = document.activeElement;
      if (a && a !== search && wrap.contains(a) && a.matches('input, textarea, select')) return;
      search.focus();
    }, 30);
  }

  // ---------------------------------------------------------------------------
  // Details panel: contact, enquiry, labels, quotations, earlier conversations
  // ---------------------------------------------------------------------------
  function renderDetails() {
    const box = $('#lxDetails');
    if (!box || !S.detail) return;
    const d = S.detail;
    const c = d.conversation;
    const en = d.enquiry;
    const row = (k, v) => (v ? `<div class="lx-kv"><span>${esc(k)}</span><span>${v}</span></div>` : '');
    const selected = new Set(c.labels.map((l) => l.id));
    // The follow-ups block is kept as it is when the panel is redrawn for the same chat (a new message).
    const keptFu = box.querySelector('#lxFollowups');
    if (keptFu) keptFu.remove();
    box.innerHTML = `
      <div class="lx-details-head">
        <span class="lx-avatar lx-avatar-lg lx-avatar-${c.channel}">${esc(initials(contactTitle(c)))}</span>
        <div class="lx-details-name">${esc(contactTitle(c))}</div>
        ${en && en.designation ? `<div class="lx-details-sub">${esc(en.designation)}${en.company_name ? `, ${esc(en.company_name)}` : ''}</div>` : (en && en.company_name ? `<div class="lx-details-sub">${esc(en.company_name)}</div>` : '')}
        <button type="button" class="lx-icon-btn lx-details-close" id="lxDetailsClose" aria-label="Close details">${icon('x')}</button>
      </div>
      ${isAdmin() ? `
      <div class="lx-section">
        <label class="lx-section-title" for="lxAssign">Assigned to</label>
        <select class="lx-select lx-assign-select" id="lxAssign">
          <option value="">Unassigned</option>
          ${d.team.map((t) => `<option value="${t.id}">${esc(t.name)}${t.role === 'admin' ? ' (admin)' : ''}</option>`).join('')}
        </select>
      </div>` : ''}
      <div class="lx-section">
        <div class="lx-section-title">Contact</div>
        ${row('Phone', c.contactPhone ? esc(`+${c.contactPhone}`) : '')}
        ${row('Email', c.contactEmail ? `<a href="mailto:${esc(c.contactEmail)}">${esc(c.contactEmail)}</a>` : '')}
        ${en ? row('Website', en.website ? `<a href="${esc(/^https?:/i.test(en.website) ? en.website : `https://${en.website}`)}" target="_blank" rel="noopener noreferrer">${esc(en.website)}</a>` : '') : ''}
        ${en ? row('City', esc([en.city, en.state, en.country].filter(Boolean).join(', '))) : ''}
      </div>
      ${otherChatsHtml(d.previous)}
      ${en ? `
      <div class="lx-section">
        <div class="lx-section-title">Enquiry</div>
        ${row('Enquiry ID', esc(en.enquiry_code))}
        ${row('Exhibition', esc(en.exhibition_name))}
        ${row('Captured by', esc(en.salesperson_name))}
        ${row('Products', esc(en.products.join(', ')))}
        ${row('Lead status', esc(en.status))}
        ${en.notes ? `<div class="lx-notes">${linkify(en.notes)}</div>` : ''}
        <div class="lx-section-actions">
          ${cfg.onOpenEnquiry ? '<button type="button" class="lx-btn lx-btn-secondary lx-btn-sm" id="lxOpenEnquiry">Open enquiry</button>' : ''}
          ${cfg.onNewDocument ? '<button type="button" class="lx-btn lx-btn-secondary lx-btn-sm" id="lxNewQuote">Quotation / proforma</button>' : ''}
        </div>
        ${d.documents.length ? `<div class="lx-docs">${d.documents.map((doc) => `<div class="lx-doc"><span>${esc(doc.doc_number)}</span><span class="lx-doc-status lx-doc-${esc(doc.status)}">${esc(doc.status)}</span></div>`).join('')}</div>` : ''}
      </div>` : `<div class="lx-section"><div class="lx-section-title">Enquiry</div><p class="lx-hint">Not linked to an enquiry: this ${c.channel === 'email' ? 'address' : 'number'} wrote in first.</p></div>`}
      ${window.LiscoFollowups ? '<div class="lx-section lx-fu-slot"></div>' : ''}
      <div class="lx-section">
        <div class="lx-section-title">Labels</div>
        <div class="lx-label-picker">
          ${S.labels.map((l) => `<button type="button" class="lx-label lx-label-toggle${selected.has(l.id) ? ' on' : ''}" style="--lc:${esc(l.color)}" data-label="${l.id}">${esc(l.name)}</button>`).join('') || '<span class="lx-hint">No labels yet.</span>'}
        </div>
      </div>
      <div class="lx-section">
        <div class="lx-section-title">Conversation</div>
        ${row('Channel', c.channel === 'email' ? 'Email' : 'WhatsApp')}
        ${row('Status', esc(c.status))}
        ${isAdmin() ? '' : row('Assigned to', esc(c.assignee ? c.assignee.name : 'Unassigned'))}
      </div>`;
    $('#lxDetailsClose', box).addEventListener('click', toggleDetails);
    const fuSlot = $('.lx-fu-slot', box);
    if (fuSlot) {
      if (keptFu && keptFu.dataset.conv === String(c.id)) {
        fuSlot.appendChild(keptFu);
      } else {
        const fuEl = document.createElement('div');
        fuEl.id = 'lxFollowups';
        fuEl.dataset.conv = String(c.id);
        fuSlot.appendChild(fuEl);
        // Whom the chat is assigned to and its visitor's salesperson, as this chat says now (a new
        // follow-up's "Assigned to" starts there, without asking the server again); not known once
        // another chat is open.
        const convId = Number(c.id);
        const liveDetail = () => (S.detail && Number(S.detail.conversation.id) === convId ? S.detail : null);
        window.LiscoFollowups.renderSection(fuEl, {
          conversation: {
            id: convId, name: contactTitle(c), channel: c.channel, enquiry_id: en ? Number(en.id) : null,
            get assignee_id() {
              const live = liveDetail();
              if (!live) return undefined;
              return live.conversation.assignee ? Number(live.conversation.assignee.id) : null;
            },
            get salesperson_id() {
              const live = liveDetail();
              if (!live) return undefined;
              return live.enquiry && live.enquiry.salesperson_id != null ? Number(live.enquiry.salesperson_id) : null;
            },
          },
        });
      }
    }
    if ($('#lxAssign', box)) {
      $('#lxAssign', box).value = c.assignee ? String(c.assignee.id) : '';
      $('#lxAssign', box).addEventListener('change', (e) => patchConversation({ assigneeId: e.target.value ? Number(e.target.value) : null }, 'Assigned'));
    }
    $$('.lx-label-toggle', box).forEach((b) => b.addEventListener('click', () => {
      const id = Number(b.dataset.label);
      if (selected.has(id)) selected.delete(id); else selected.add(id);
      patchConversation({ labelIds: Array.from(selected) });
    }));
    if ($('#lxOpenEnquiry', box)) $('#lxOpenEnquiry', box).addEventListener('click', () => cfg.onOpenEnquiry(en.id));
    if ($('#lxNewQuote', box)) $('#lxNewQuote', box).addEventListener('click', () => cfg.onNewDocument(en.id, en));
    // Another chat with the same visitor (the unsaved-changes guard asks first: data-guard-nav).
    $$('[data-other-chat]', box).forEach((b) => b.addEventListener('click', () => open(Number(b.dataset.otherChat))));
  }

  const STATUS_TEXT = { open: 'Open', pending: 'Pending', snoozed: 'Snoozed', resolved: 'Resolved' };

  // The visitor's other chats this person may open (the other channel, an older enquiry), newest first.
  function otherChatsHtml(previous) {
    const others = Array.isArray(previous) ? previous : [];
    if (!others.length) return '';
    return `
      <div class="lx-section">
        <div class="lx-section-title">Other chats with this visitor</div>
        <div class="lx-others">
          ${others.map((o) => `
          <button type="button" class="lx-other" data-other-chat="${Number(o.id)}" data-guard-nav title="Open this ${channelName(o.channel)} chat">
            <span class="lx-other-icon lx-other-${o.channel === 'email' ? 'email' : 'whatsapp'}" aria-hidden="true">${icon(o.channel === 'email' ? 'mail' : 'whatsapp', 'icon')}</span>
            <span class="lx-other-main">
              <span class="lx-other-top">
                <span class="lx-other-channel">${channelName(o.channel)}</span>
                ${o.status && o.status !== 'open' ? `<span class="lx-other-status">${esc(STATUS_TEXT[o.status] || o.status)}</span>` : ''}
                <span class="lx-other-time">${esc(fmtTime(o.lastMessageAt))}</span>
              </span>
              <span class="lx-other-preview">${esc(o.preview || 'No messages yet')}</span>
            </span>
            <span class="lx-other-open" aria-hidden="true">Open</span>
          </button>`).join('')}
        </div>
      </div>`;
  }

  // ---------------------------------------------------------------------------
  // Small dialog (no dependency on the page's own modal)
  // ---------------------------------------------------------------------------
  function dialog(title, bodyHtml, okLabel, onOk, onRender) {
    const wrap = document.createElement('div');
    wrap.className = 'lx-dialog-backdrop';
    wrap.innerHTML = `
      <div class="lx-dialog" role="dialog" aria-modal="true" aria-label="${esc(title)}">
        <div class="lx-dialog-head"><h3>${esc(title)}</h3><button type="button" class="lx-icon-btn" data-close aria-label="Close">${icon('x')}</button></div>
        <div class="lx-dialog-body">${bodyHtml}</div>
        <div class="lx-dialog-error hidden"></div>
        <div class="lx-dialog-foot">
          <button type="button" class="lx-btn lx-btn-secondary" data-close>${okLabel ? 'Cancel' : 'Close'}</button>
          ${okLabel ? `<button type="button" class="lx-btn lx-btn-primary" data-ok>${esc(okLabel)}</button>` : ''}
        </div>
      </div>`;
    const opener = document.activeElement;
    document.body.appendChild(wrap);
    // Esc closes the top dialog wherever the focus is; focus goes back to what opened it.
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if ([...document.querySelectorAll('.lx-dialog-backdrop')].pop() !== wrap) return;
      e.stopPropagation();
      close();
    };
    const close = () => {
      document.removeEventListener('keydown', onKey);
      wrap.remove();
      if (opener && opener.isConnected && typeof opener.focus === 'function') opener.focus({ preventScroll: true });
    };
    document.addEventListener('keydown', onKey);
    // A click that starts inside (selecting text) and ends on the backdrop doesn't close it.
    wrap.addEventListener('mousedown', (e) => { wrap.dataset.downOnBackdrop = e.target === wrap ? '1' : ''; });
    wrap.addEventListener('click', (e) => { if (e.target === wrap && wrap.dataset.downOnBackdrop) close(); });
    wrap.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', close));
    if (onRender) onRender(wrap);
    const box = wrap.querySelector('.lx-dialog');
    box.setAttribute('tabindex', '-1');
    setTimeout(() => { if (wrap.isConnected && !wrap.contains(document.activeElement)) box.focus({ preventScroll: true }); }, 40);
    const ok = wrap.querySelector('[data-ok]');
    if (ok) ok.addEventListener('click', async () => {
      ok.disabled = true;
      const errBox = wrap.querySelector('.lx-dialog-error');
      errBox.classList.add('hidden');
      try {
        await onOk(wrap);
        close();
      } catch (err) {
        errBox.textContent = forReader(err.message);
        errBox.classList.remove('hidden');
        ok.disabled = false;
      }
    });
    return wrap;
  }

  // ---------------------------------------------------------------------------
  // Notifications list
  // ---------------------------------------------------------------------------
  const NOTE_ICON = { message: 'chat', assigned: 'user', mention: 'note', failed: 'x', snooze: 'clock', account: 'whatsapp' };

  async function renderNotifications(el, opts = {}) {
    el.classList.add('lx-notifs');
    el.innerHTML = '<div class="lx-loading">Loading…</div>';
    let data;
    try {
      data = await api('/api/inbox/notifications?limit=100');
    } catch (err) {
      el.innerHTML = `<div class="lx-empty-list">${esc(forReader(err.message))}</div>`;
      return;
    }
    const canDesktop = 'Notification' in window;
    const phone = (opts.mode || S.mode) === 'app';
    const alertLabel = (p) => (p === 'granted' ? `✓ ${phone ? 'Alerts' : 'Desktop alerts'} on`
      : p === 'denied' ? 'Alerts blocked in this browser' : `Turn on ${phone ? '' : 'desktop '}alerts`);
    el.innerHTML = `
      <div class="lx-notifs-bar">
        <div class="lx-notifs-count">${data.unread ? `${data.unread} unread` : 'All caught up'}</div>
        <div class="lx-notifs-actions">
          <label class="lx-check"><input type="checkbox" id="lxSoundPref" ${prefs.sound ? 'checked' : ''}/> Sound</label>
          ${canDesktop ? `<button type="button" class="lx-btn lx-btn-secondary lx-btn-sm" id="lxDesktopBtn" ${Notification.permission === 'default' ? '' : 'disabled'} title="${Notification.permission === 'denied' ? 'Allow notifications for this site in the browser settings, then reload the page' : ''}">${alertLabel(Notification.permission)}</button>` : ''}
          <button type="button" class="lx-btn lx-btn-secondary lx-btn-sm" id="lxReadAll" ${data.unread ? '' : 'disabled'}>Mark all as read</button>
        </div>
      </div>
      <div class="lx-notifs-list">
        ${data.notifications.map((n) => `
          <button type="button" class="lx-notif${n.read ? '' : ' unread'}" data-n="${n.id}" data-c="${n.conversationId || ''}">
            <span class="lx-notif-icon lx-notif-${esc(n.type)}">${icon(NOTE_ICON[n.type] || 'bell')}</span>
            <span class="lx-notif-body">${esc(n.body)}</span>
            <span class="lx-notif-time">${esc(fmtTime(n.createdAt))}</span>
          </button>`).join('') || `<div class="lx-empty-list">${icon('bell')}<p>No notifications yet. New messages, assignments and @mentions show up here.</p></div>`}
      </div>`;
    el.querySelector('#lxSoundPref').addEventListener('change', (e) => {
      prefs.sound = e.target.checked;
      if (prefs.sound) beep();
      cfg.toast(prefs.sound ? 'Sound on for new messages' : 'Sound off');
    });
    const deskBtn = el.querySelector('#lxDesktopBtn');
    if (deskBtn) deskBtn.addEventListener('click', async () => {
      deskBtn.disabled = true;
      let p;
      try { p = await Notification.requestPermission(); } catch { p = Notification.permission; }
      deskBtn.textContent = alertLabel(p);
      deskBtn.disabled = p !== 'default';
      if (p === 'granted') cfg.toast(`Alerts are on. You'll get one when a message comes in while LISCO is in the background.`);
      else if (p === 'denied') cfg.toast('Notifications are blocked for this site. Allow them in the browser settings, then reload.', true);
      else cfg.toast('Allow notifications when the browser asks, to get alerts.');
    });
    el.querySelector('#lxReadAll').addEventListener('click', async () => {
      await api('/api/inbox/notifications/read', { method: 'POST', body: {} });
      live.refreshSummary();
      renderNotifications(el, opts);
    });
    el.querySelectorAll('.lx-notif').forEach((b) => b.addEventListener('click', async () => {
      await api('/api/inbox/notifications/read', { method: 'POST', body: { ids: [Number(b.dataset.n)] } }).catch(() => {});
      live.refreshSummary();
      if (b.dataset.c && opts.onOpen) opts.onOpen(Number(b.dataset.c));
      else renderNotifications(el, opts);
    }));
  }

  function init(options) {
    Object.assign(cfg, options);
    if (options && typeof options.toast === 'function') {
      const show = options.toast;
      cfg.toast = (msg, isError) => show(forReader(msg), isError);
    }
    if (!S.escBound) {
      S.escBound = true;
      document.addEventListener('keydown', onDetailsKey);
    }
  }

  function reset() {
    closeFilters();
    closeMoreMenu();
    clearTimeout(S.searchTimer);
    live.disconnect();
    S.openSeq += 1;
    S.listSeq += 1;
    S.root = null;
    S.current = null;
    S.detail = null;
    S.list = [];
    S.templates = null;
    S.canned = [];
    S.cannedLoaded = false;
    S.cannedReq = null;
    S.people = [];
    S.peopleFor = null;
    S.peopleReq = null;
    S.team = null;
    S.drafts = {};
    S.summary = null;
    S.blobUrls.forEach((u) => URL.revokeObjectURL(u));
    S.blobUrls.clear();
  }

  // Opens (creating if needed) the conversation with an enquiry's visitor; returns its id.
  async function conversationForEnquiry(enquiryId, channel) {
    const res = await api('/api/inbox/conversations', { method: 'POST', body: { enquiryId, channel } });
    return res.id;
  }

  window.LiscoInbox = {
    init, mount, open, setChannel, live, renderNotifications, reset, conversationForEnquiry, dialog,
    reloadLabels: () => loadLabels().then(() => renderActiveFilters()),
    invalidateTemplates: () => { S.templates = null; S.canned = []; S.cannedLoaded = false; },
    close: () => { if (S.root && S.current) closeThread(); },
    showList,
    // True when this chat is open and drawn in the inbox (not still loading).
    showing: (id) => Boolean(S.root) && onScreen(id),
    get current() { return S.current; },
  };
})();
