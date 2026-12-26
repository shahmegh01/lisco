// Follow-ups, shared by the admin and the salesperson app:
//  - openEditor(): the pop-up to add or change a follow-up (from the calendar, enquiry details, a chat
//    or the app's Follow-ups list);
//  - mountCalendar(): the admin Calendar page (month grid with the chosen day beside it, or an agenda);
//  - mountList() / renderDue(): the app's Follow-ups screen and the "Due" block on its home screen;
//  - renderSection(): the follow-ups of one enquiry or chat, with "Add follow-up".
// Dates are wall-clock ("2026-12-28", "11:30"), exactly as the person picked them.
(function () {
  'use strict';
  if (window.LiscoFollowups) return;

  const cfg = {
    token: () => '',
    toast: () => {},
    isAdmin: false,
    userId: () => null,
    openEnquiry: null, // (id) => open the enquiry's details
    openChat: null, // (conversationId, channel) => open the chat
    onSessionEnded: null, // (message) => sign out (the server said the sign-in has ended, in these words); else the page reloads
  };

  const TYPES = [
    ['call', 'Call', 'phone'],
    ['whatsapp', 'WhatsApp', 'whatsapp'],
    ['email', 'Email', 'mail'],
    ['meeting', 'Meeting', 'users'],
    ['demo', 'Demo', 'sparkle'],
    ['task', 'To-do', 'check'],
  ];
  const TYPE = Object.fromEntries(TYPES.map(([k, label, ic]) => [k, { label, icon: ic }]));
  const LIST_LIMIT = 1000; // the most follow-ups one list asks for (the server's own limit)
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = (name, cls = '') => (window.LeadProIcon ? window.LeadProIcon(name, `icon${cls ? ` ${cls}` : ''}`) : '');

  // A request that failed, with what kind of failure it was: 'offline', 'session' (the sign-in has
  // ended), 'missing' (an older server without follow-ups), 'refused' (the server said no, in its
  // own words) or 'failed'.
  function failure(message, kind, status = 0) {
    const err = new Error(message);
    err.kind = kind;
    err.status = status;
    return err;
  }
  const MISSING_TEXT = "Follow-ups can't be used yet: the server needs an update.";
  const SESSION_TEXT = 'Your session has ended. Sign in again to see your follow-ups.';

  // The sign-in has ended: the app signs out (its own handler, or its start-up check after a reload).
  // The handler is given the server's words ("Account is inactive or not found"), so it can say why.
  let endedText = '';
  function signInAgain() {
    if (typeof cfg.onSessionEnded === 'function') cfg.onSessionEnded(endedText);
    else window.location.reload();
  }

  async function api(path, opts = {}) {
    const sent = cfg.token();
    let res;
    try {
      res = await fetch(path, {
        method: opts.method || 'GET',
        headers: { Authorization: `Bearer ${sent}`, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
      });
    } catch {
      throw navigator.onLine === false
        ? failure("You're offline. Check the connection and try again.", 'offline')
        : failure("The server couldn't be reached. Try again in a moment.", 'failed');
    }
    const data = await res.json().catch(() => null);
    // Only the sign-in this was sent with has ended (not one made since).
    if (res.status === 401 && sent && sent === cfg.token()) {
      endedText = (data && typeof data.error === 'string' && data.error) || '';
      if (typeof cfg.onSessionEnded === 'function') cfg.onSessionEnded(endedText);
      throw failure('Your session has ended. Sign in again.', 'session', 401);
    }
    // An older server has no follow-ups at all: its answer for any address it doesn't know says
    // just "Not found".
    if (res.status === 404 && (!data || !data.error || data.error === 'Not found')) throw failure(MISSING_TEXT, 'missing', 404);
    if (!res.ok) throw failure((data && data.error) || `Request failed (${res.status})`, 'refused', res.status);
    if (!data || typeof data !== 'object') throw failure("The server's answer couldn't be read.", 'failed', res.status);
    return data;
  }

  // A list of follow-ups from the server, or a failure when the answer has none.
  async function apiList(path) {
    const data = await api(path);
    if (!Array.isArray(data.followups)) throw failure("The server's answer couldn't be read.", 'failed');
    return data;
  }

  // Follow-ups that couldn't be loaded. The server's own words ("Not found", "Failed to fetch")
  // mean nothing to the reader, so say it plainly and offer to try again. After the sign-in has
  // ended, trying again can't work: the button signs in again instead.
  const loadFailText = (err) => {
    if (err && err.kind === 'session') return SESSION_TEXT;
    return navigator.onLine === false
      ? "You're offline, so follow-ups can't be shown."
      : "Follow-ups couldn't be loaded, so none are shown.";
  };
  const failButton = (err, attr = 'data-fu-retry') => (err && err.kind === 'session'
    ? '<button type="button" class="btn btn-primary btn-sm" data-fu-signin>Sign in again</button>'
    : `<button type="button" class="btn btn-secondary btn-sm" ${attr}>Try again</button>`);
  const loadFailHtml = (err) => `<div class="fu-load-fail" role="alert"><span>${esc(loadFailText(err))}</span>${failButton(err)}</div>`;
  const LOADING_HTML = '<div class="fu-empty">Loading…</div>';
  document.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('[data-fu-signin]')) signInAgain(); });

  // After a Try again, the keyboard focus is put back only if the person left it there: still on
  // the button, or lost because the answer redrew it (on <body>, or on something no longer on the
  // page). Moved elsewhere while the answer was slow, it stays where they put it.
  function focusLeftOn(btn) {
    const a = document.activeElement;
    return !a || a === btn || a === document.body || a === document.documentElement || !a.isConnected;
  }

  // Try again: the button says it is trying and ignores more presses until the answer is drawn.
  // Then the keyboard is where it was: on the new Try again, or on the list that loaded.
  async function retry(btn, box, load) {
    if (btn.getAttribute('aria-disabled') === 'true') return;
    const hadFocus = document.activeElement === btn;
    btn.setAttribute('aria-disabled', 'true'); // not `disabled`: that would drop the focus
    btn.textContent = 'Trying again…';
    await load();
    if (!hadFocus || !focusLeftOn(btn) || !box.isConnected) return;
    const again = box.querySelector('[data-fu-retry], [data-fu-signin], [data-cal="retry"]');
    const first = again || box.querySelector('button:not([disabled])');
    if (first) { first.focus({ preventScroll: true }); return; }
    box.tabIndex = -1;
    box.focus({ preventScroll: true });
  }

  // ---------------------------------------------------------------------------
  // Dates
  // ---------------------------------------------------------------------------
  // "Today", "now" and the day a row was added are India's (LiscoTime, from ist.js), whatever the
  // device's clock is set to; a follow-up's own day and time are India's as typed. Before ist.js is
  // on the page: the device's clock.
  const IST = () => window.LiscoTime;
  const pad = (n) => String(n).padStart(2, '0');
  const dayStr = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const toDate = (s) => { const [y, m, d] = String(s).split('-').map(Number); return new Date(y, m - 1, d); };
  const today = () => (IST() ? IST().today() : dayStr(new Date()));
  const addDays = (s, n) => { const d = toDate(s); d.setDate(d.getDate() + n); return dayStr(d); };
  const nowTime = () => {
    const T = IST();
    if (T) {
      const mins = Math.floor((Date.now() - T.parse(T.dayStartUtc(T.today())).getTime()) / 60000);
      return `${pad(Math.floor(mins / 60))}:${pad(mins % 60)}`;
    }
    const d = new Date();
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const weekdayIdx = (s) => (toDate(s).getDay() + 6) % 7; // Monday = 0
  const monthOf = (s) => String(s).slice(0, 7);
  const monthStart = (m) => `${m}-01`;
  const monthEnd = (m) => { const [y, mo] = m.split('-').map(Number); return dayStr(new Date(y, mo, 0)); };
  const shiftMonth = (m, n) => { const [y, mo] = m.split('-').map(Number); const d = new Date(y, mo - 1 + n, 1); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; };
  const monthLabel = (m) => { const [y, mo] = m.split('-').map(Number); return `${MONTHS[mo - 1]} ${y}`; };

  // When a row was added is stored in UTC ("2026-12-25 20:30:00"): the day it was in India
  // ("2026-12-26").
  function localDay(utc) {
    const s = String(utc || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s)) return s.slice(0, 10);
    if (IST()) return IST().dayOf(s) || s.slice(0, 10);
    const iso = s.replace(' ', 'T');
    const d = new Date(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso) ? iso : `${iso}Z`);
    return Number.isNaN(d.getTime()) ? s.slice(0, 10) : dayStr(d);
  }

  function fmtTime(t) {
    if (!t) return '';
    const [h, m] = t.split(':').map(Number);
    const ap = h >= 12 ? 'pm' : 'am';
    return `${h % 12 || 12}${m ? `:${pad(m)}` : ''} ${ap}`;
  }

  // "Mon, 28 Dec" (with the year when it isn't this year), or the long form "Monday, 28 December".
  function fmtDay(s, long = false) {
    if (!s) return '';
    const d = toDate(s);
    const wd = WEEKDAYS[weekdayIdx(s)];
    const yr = String(d.getFullYear()) !== today().slice(0, 4) ? ` ${d.getFullYear()}` : '';
    return long ? `${wd}, ${d.getDate()} ${MONTHS[d.getMonth()]}${yr}` : `${wd.slice(0, 3)}, ${d.getDate()} ${MONTHS[d.getMonth()].slice(0, 3)}${yr}`;
  }

  function relDay(s, long = false) {
    if (!s) return 'No date';
    const t = today();
    if (s === t) return 'Today';
    if (s === addDays(t, 1)) return 'Tomorrow';
    if (s === addDays(t, -1)) return 'Yesterday';
    return fmtDay(s, long);
  }

  function isOverdue(f) {
    if (f.status !== 'pending' || !f.date) return false;
    const t = today();
    if (f.date !== t) return f.date < t;
    return Boolean(f.time) && f.time < nowTime();
  }

  // Who or what the follow-up is for: "Acme Pvt Ltd · Ravi Shah", a chat's name, or ''.
  function forLine(f) {
    if (f.enquiry_id) return [f.company_name, f.contact_name].filter(Boolean).join(' · ') || f.enquiry_code || 'Visitor';
    if (f.conversation_id) return f.conversation_name || f.conversation_contact || 'Chat';
    return '';
  }

  const initials = (name) => String(name || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '?';

  // ---------------------------------------------------------------------------
  // One follow-up in a list
  // ---------------------------------------------------------------------------
  // opts.showDate: write the day (lists that span days); opts.showFor: the visitor (off inside an enquiry).
  function itemHtml(f, opts = {}) {
    const t = TYPE[f.followup_type] || TYPE.task;
    const overdue = isOverdue(f);
    const done = f.status === 'completed';
    const cancelled = f.status === 'cancelled';
    const when = [opts.showDate ? relDay(f.date) : '', f.time ? fmtTime(f.time) : (opts.showDate ? '' : 'Any time')].filter(Boolean).join(', ');
    const who = opts.showFor === false ? '' : forLine(f);
    const assignee = cfg.isAdmin && f.assignee_name ? f.assignee_name : '';
    const meta = [
      `<span class="fu-type fu-t-${esc(f.followup_type)}">${icon(t.icon)}${esc(t.label)}</span>`,
      when ? `<span class="${overdue ? 'fu-late' : ''}">${esc(overdue ? `${when} · overdue` : when)}</span>` : '',
      who ? `<span class="fu-for">${esc(who)}</span>` : '',
      cancelled ? '<span>Cancelled</span>' : '',
    ].filter(Boolean).join('');
    const canToggle = f.can_edit && !cancelled;
    return `
      <div class="fu-item${done ? ' is-done' : ''}${overdue ? ' is-overdue' : ''}${cancelled ? ' is-cancelled' : ''}" data-fu="${f.id}">
        ${canToggle
          ? `<button type="button" class="fu-check" data-fu-toggle aria-label="${done ? `Mark “${esc(f.title)}” as not done` : `Mark “${esc(f.title)}” as done`}" title="${done ? 'Mark as not done' : 'Mark as done'}">${icon('check')}</button>`
          : `<span class="fu-check fu-check-off" aria-hidden="true">${done ? icon('check') : ''}</span>`}
        <button type="button" class="fu-main" data-fu-open>
          <span class="fu-title">${esc(f.title)}</span>
          <span class="fu-meta">${meta}</span>
        </button>
        ${assignee ? `<span class="fu-avatar" title="Assigned to ${esc(assignee)}">${esc(initials(assignee))}</span>` : ''}
      </div>`;
  }

  // Clicks on items: open the editor, or tick done / not done.
  function bindItems(root, getList, onChange) {
    root.addEventListener('click', async (e) => {
      const item = e.target.closest('[data-fu]');
      if (!item || !root.contains(item)) return;
      const f = getList().find((x) => x.id === Number(item.dataset.fu));
      if (!f) return;
      if (e.target.closest('[data-fu-toggle]')) {
        const btn = e.target.closest('[data-fu-toggle]');
        btn.disabled = true;
        try {
          const next = f.status === 'completed' ? 'pending' : 'completed';
          const { followup } = await api(`/api/followups/${f.id}`, { method: 'PATCH', body: { status: next } });
          cfg.toast(next === 'completed' ? 'Marked as done' : 'Marked as not done');
          onChange(followup);
        } catch (err) {
          cfg.toast(err.message, true);
          btn.disabled = false;
        }
        return;
      }
      if (e.target.closest('[data-fu-open]')) openEditor({ followup: f, onSaved: onChange, onDeleted: () => onChange(null) });
    });
  }

  // ---------------------------------------------------------------------------
  // Editor pop-up
  // ---------------------------------------------------------------------------
  // Admins and salespeople, for "Assigned to" and the calendar's "Whose follow-ups". People who are no
  // longer active come last, with active: false, while they still have open follow-ups.
  let peopleCache = null;
  let peopleAt = 0;
  async function people() {
    if (!cfg.isAdmin) return [];
    // Asked again after a minute, so people added or switched off meanwhile show up.
    if (!peopleCache || performance.now() - peopleAt > 60000) {
      peopleAt = performance.now();
      peopleCache = api('/api/followups/people').then((d) => d.people || []).catch((err) => { peopleCache = null; throw err; });
    }
    return peopleCache;
  }
  const isActive = (p) => p.active !== false;

  function overlay(html) {
    const opener = document.activeElement; // focus goes back here when the popup closes
    const el = document.createElement('div');
    el.className = 'docs-overlay';
    el.innerHTML = `<div class="docs-sheet docs-sheet-sm fu-sheet" role="dialog" aria-modal="true" aria-labelledby="fuEdTitle" tabindex="-1">${html}</div>`;
    document.body.appendChild(el);
    document.body.classList.add('docs-open');
    // The second click of the double-click that opened it lands on the new popup: it must not close
    // it or press a button in it.
    const openedAt = performance.now();
    let pressedInside = false; // a double click that starts inside the popup is the user's own
    const secondClick = (e) => e.detail > 1 && !pressedInside && performance.now() - openedAt < 600;
    const stray = (e) => {
      if (!el.contains(e.target)) return;
      if (secondClick(e)) { e.preventDefault(); e.stopImmediatePropagation(); return; }
      if (e.type === 'mousedown') pressedInside = true;
    };
    window.addEventListener('mousedown', stray, true); // before dropdown.js opens a list on mousedown
    window.addEventListener('click', stray, true);
    // Esc closes the top pop-up wherever the focus is (it may not have moved in yet). The
    // unsaved-changes guard runs first and asks when something was typed.
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if ([...document.querySelectorAll('.docs-overlay')].pop() !== el) return;
      e.stopPropagation();
      close();
    };
    const detach = () => {
      gone.disconnect();
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', stray, true);
      window.removeEventListener('click', stray, true);
    };
    // The page can take the pop-up away itself (Back on the phone): its listeners go with it.
    const gone = new MutationObserver(() => {
      if (el.isConnected) return;
      detach();
      if (!document.querySelector('.docs-overlay')) document.body.classList.remove('docs-open');
    });
    gone.observe(document.body, { childList: true });
    const close = () => {
      detach();
      el.remove();
      if (!document.querySelector('.docs-overlay')) document.body.classList.remove('docs-open');
      if (opener && opener.isConnected && typeof opener.focus === 'function') opener.focus({ preventScroll: true });
    };
    document.addEventListener('keydown', onKey);
    el.addEventListener('mousedown', (e) => { el.dataset.downOnBackdrop = e.target === el && !secondClick(e) ? '1' : ''; });
    el.addEventListener('click', (e) => { if (e.target === el && el.dataset.downOnBackdrop) close(); });
    return { el, close };
  }

  // opts: followup (to change one), or for a new one: date, enquiry { id, code, name, company,
  // salesperson_id }, conversation { id, name, channel, enquiry_id }. onSaved(followup), onDeleted().
  let editorOpening = false;
  async function openEditor(opts = {}) {
    // One editor at a time: a double click, or Enter held down, opens it once.
    if (editorOpening || document.querySelector('.fu-sheet')) return null;
    const f = opts.followup || null;
    const isNew = !f;
    const editable = isNew || f.can_edit;
    let team = [];
    let teamLoaded = false;
    editorOpening = true;
    // Added from a chat: whom the chat is assigned to, and the salesperson of its visitor (asked at
    // the same time as the people, when the chat didn't say).
    const chat = isNew && cfg.isAdmin ? opts.conversation : null;
    const chatOwnersAsked = !chat ? null
      : (chat.assignee_id !== undefined || chat.salesperson_id !== undefined
        ? Promise.resolve({ assignee: chat.assignee_id, salesperson: chat.salesperson_id })
        : api(`/api/inbox/conversations/${Number(chat.id)}`)
          .then((d) => ({ assignee: d.conversation && d.conversation.assignee ? d.conversation.assignee.id : null, salesperson: d.enquiry ? d.enquiry.salesperson_id : null }))
          .catch(() => null));
    let chatOwners = null;
    try {
      try { team = await people(); teamLoaded = true; } catch (err) { cfg.toast(err.message, true); }
      chatOwners = chatOwnersAsked ? await chatOwnersAsked : null;
    } finally { editorOpening = false; }

    // Who it's for. Fixed when it was opened from an enquiry or a chat.
    let visitor = null;
    if (f && f.enquiry_id) visitor = { kind: 'enquiry', id: f.enquiry_id, name: forLine(f), code: f.enquiry_code };
    else if (f && f.conversation_id) visitor = { kind: 'chat', id: f.conversation_id, name: forLine(f), channel: f.conversation_channel };
    else if (opts.enquiry) visitor = { kind: 'enquiry', id: opts.enquiry.id, name: [opts.enquiry.company, opts.enquiry.name].filter(Boolean).join(' · ') || opts.enquiry.code, code: opts.enquiry.code, salesperson_id: opts.enquiry.salesperson_id };
    else if (opts.conversation) visitor = { kind: 'chat', id: opts.conversation.id, name: opts.conversation.name, channel: opts.conversation.channel, enquiry_id: opts.conversation.enquiry_id };
    const fixedVisitor = Boolean(isNew && (opts.enquiry || opts.conversation));

    const me = Number(cfg.userId());
    const activeTeam = team.filter(isActive);
    const assignable = (id) => Boolean(id) && activeTeam.some((p) => Number(p.id) === Number(id));
    // A new one goes to the person the chat is assigned to (added from a chat), else the visitor's
    // salesperson, else the person the calendar shows, else me: never to someone who is no longer
    // active.
    const baseAssignee = assignable(opts.assignee) ? Number(opts.assignee) : me;
    const firstAssignable = (...ids) => ids.find((id) => assignable(id));
    const defaultAssignee = f ? Number(f.assigned_to)
      : Number(firstAssignable(chatOwners && chatOwners.assignee, chatOwners && chatOwners.salesperson, visitor && visitor.salesperson_id) || baseAssignee);
    // Someone no longer active keeps what is theirs until it is given to someone else.
    const keptAssignee = f && f.assigned_to && !assignable(f.assigned_to)
      ? `<option value="${Number(f.assigned_to)}" selected>${esc(f.assignee_name || 'Someone')}${teamLoaded ? ' (inactive)' : ''}</option>`
      : '';
    const type = f ? f.followup_type : (opts.type || (opts.conversation ? (opts.conversation.channel === 'email' ? 'email' : 'whatsapp') : 'call'));
    const date = f ? f.date : (opts.date || today());
    const time = f ? f.time : (opts.time || '');
    const dis = editable ? '' : ' disabled';
    const status = f ? f.status : 'pending';

    const visitorHtml = () => {
      if (visitor) {
        const kind = visitor.kind === 'chat' ? (visitor.channel === 'email' ? 'Email chat' : 'WhatsApp chat') : (visitor.code || 'Visitor');
        const canClear = editable && !fixedVisitor;
        const openable = !isNew && ((visitor.kind === 'enquiry' && cfg.openEnquiry) || (visitor.kind === 'chat' && cfg.openChat));
        return `<div class="fu-visitor-card">
            <span class="fu-visitor-icon">${icon(visitor.kind === 'chat' ? (visitor.channel === 'email' ? 'mail' : 'whatsapp') : 'user')}</span>
            <span class="fu-visitor-text"><b>${esc(visitor.name || 'Visitor')}</b><small>${esc(kind)}</small></span>
            ${openable ? `<button type="button" class="docs-btn docs-btn-ghost docs-btn-sm" data-act="open-visitor" data-save-free>Open</button>` : ''}
            ${canClear ? `<button type="button" class="fu-icon-btn" data-act="clear-visitor" aria-label="Remove visitor" title="Remove visitor">${icon('x')}</button>` : ''}
          </div>`;
      }
      if (!editable) return '<div class="fu-visitor-none">No visitor: a plain to-do</div>';
      return `<div class="fu-visitor-search" data-save-ignore>
          <div class="fu-vfield">
            <span class="fu-search-icon">${icon('search')}</span>
            <input type="search" data-el="vsearch" placeholder="Search name, company, phone or enquiry ID" autocomplete="off" aria-label="Search visitors"
              role="combobox" aria-autocomplete="list" aria-controls="fuVresults" aria-expanded="false" />
          </div>
          <div class="fu-vresults hidden" id="fuVresults" data-el="vresults" role="listbox" aria-label="Visitors"></div>
        </div>
        <div class="fu-hint">Leave empty for a plain to-do.</div>`;
    };

    const { el, close } = overlay(`
      <div class="docs-head">
        <div><div class="docs-title" id="fuEdTitle">${isNew ? 'New follow-up' : (editable ? 'Edit follow-up' : 'Follow-up')}</div>
          ${f ? `<div class="docs-sub">Added by ${esc(f.user_name || 'someone')} on ${esc(fmtDay(localDay(f.created_at)))}</div>` : ''}</div>
        <button type="button" class="docs-x" data-act="close" aria-label="Close">&times;</button>
      </div>
      <div class="docs-body fu-editor">
        <label class="docs-block">What to do
          <input type="text" data-k="title" maxlength="160" placeholder="e.g. Call about the revised quotation" value="${esc(f ? f.title : (opts.title || ''))}"${dis} />
        </label>
        <div class="docs-block">
          <span class="fu-lbl" id="fuTypeLbl">Type</span>
          <div class="fu-types" role="radiogroup" aria-labelledby="fuTypeLbl">
            ${TYPES.map(([k, label, ic]) => `<button type="button" class="fu-type-opt fu-t-${k}" role="radio" aria-checked="${k === type}" data-type="${k}"${dis}>${icon(ic)}<span>${label}</span></button>`).join('')}
          </div>
        </div>
        <div class="docs-grid docs-block fu-when">
          <label>Date<input type="date" data-k="date" value="${esc(date)}"${dis} /></label>
          <label><span>Time <span class="docs-hint">optional</span></span><input type="time" data-k="time" value="${esc(time)}"${dis} /></label>
        </div>
        ${editable ? `<div class="docs-chips fu-quick" aria-label="Quick dates">
          <button type="button" class="docs-chip" data-quick="0">Today</button>
          <button type="button" class="docs-chip" data-quick="1">Tomorrow</button>
          <button type="button" class="docs-chip" data-quick="3">In 3 days</button>
          <button type="button" class="docs-chip" data-quick="week">Next week</button>
        </div>` : ''}
        <div class="docs-block">
          <span class="fu-lbl">For <span class="docs-hint">optional</span></span>
          <input type="hidden" data-k="visitor" value="${visitor ? `${visitor.kind}:${visitor.id}` : ''}" />
          <div data-el="visitor">${visitorHtml()}</div>
        </div>
        ${cfg.isAdmin ? `<label class="docs-block">Assigned to
          <select data-k="assigned_to"${dis}>
            ${activeTeam.map((p) => `<option value="${p.id}"${Number(p.id) === defaultAssignee ? ' selected' : ''}>${esc(p.name)}${Number(p.id) === me ? ' (me)' : (p.role === 'admin' ? ' (admin)' : '')}</option>`).join('')}${keptAssignee}
            ${!activeTeam.length && !keptAssignee && me ? `<option value="${me}" selected>Me</option>` : ''}
          </select></label>` : ''}
        <label class="docs-block"><span>Details <span class="docs-hint">optional</span></span>
          <textarea data-k="notes" rows="3" maxlength="2000" placeholder="Anything to remember for it"${dis}>${esc(f ? f.notes : '')}</textarea>
        </label>
        ${f ? `<div class="docs-block">
          <span class="fu-lbl" id="fuStatusLbl">Status</span>
          <div class="fu-seg" role="radiogroup" aria-labelledby="fuStatusLbl">
            ${[['pending', 'To do'], ['completed', 'Done'], ['cancelled', 'Cancelled']].map(([k, l]) => `<button type="button" role="radio" aria-checked="${k === status}" data-status="${k}"${dis}>${l}</button>`).join('')}
          </div>
        </div>
        <label class="docs-block fu-outcome${status === 'completed' ? '' : ' hidden'}"><span>What happened <span class="docs-hint">optional</span></span>
          <textarea data-k="outcome" rows="2" maxlength="2000" placeholder="e.g. Spoke to Ravi, sending the quote today"${dis}>${esc(f.outcome || '')}</textarea>
        </label>` : ''}
        <div class="docs-error hidden" data-el="error" role="alert"></div>
      </div>
      <div class="docs-foot">
        ${f && f.can_delete ? '<button type="button" class="docs-btn docs-btn-ghost docs-btn-danger-text fu-delete" data-act="delete" data-save-free>Delete</button>' : ''}
        <button type="button" class="docs-btn docs-btn-ghost" data-act="close">${editable ? 'Cancel' : 'Close'}</button>
        ${editable ? `<button type="button" class="docs-btn docs-btn-primary" data-act="save">${isNew ? 'Add follow-up' : 'Save'}</button>` : ''}
      </div>`);

    const q = (sel) => el.querySelector(sel);
    const field = (k) => q(`[data-k="${k}"]`);
    const showError = (msg) => { const box = q('[data-el="error"]'); box.textContent = msg || ''; box.classList.toggle('hidden', !msg); };
    el.querySelectorAll('[data-act="close"]').forEach((b) => b.addEventListener('click', close));
    // A new follow-up starts in "What to do"; an existing one puts focus on the popup itself, so the
    // keyboard (Tab, Escape) works inside it without opening the phone keyboard.
    setTimeout(() => {
      const sheet = q('.fu-sheet');
      if (sheet.contains(document.activeElement) && document.activeElement !== sheet) return; // already in a field
      (editable && isNew && !field('title').value ? field('title') : sheet).focus({ preventScroll: true });
    }, 30);

    // Type and status: one choice each.
    el.querySelectorAll('[data-type]').forEach((b) => b.addEventListener('click', () => {
      el.querySelectorAll('[data-type]').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
    }));
    el.querySelectorAll('[data-status]').forEach((b) => b.addEventListener('click', () => {
      el.querySelectorAll('[data-status]').forEach((x) => x.setAttribute('aria-checked', String(x === b)));
      q('.fu-outcome').classList.toggle('hidden', b.dataset.status !== 'completed');
    }));
    // Arrow keys move between the choices of a radio group.
    el.querySelectorAll('[role="radiogroup"]').forEach((g) => g.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
      const opts2 = Array.from(g.querySelectorAll('[role="radio"]:not([disabled])'));
      const i = opts2.indexOf(document.activeElement);
      if (i < 0) return;
      e.preventDefault();
      const next = opts2[(i + (e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1) + opts2.length) % opts2.length];
      next.focus();
      next.click();
    }));

    el.querySelectorAll('[data-quick]').forEach((b) => b.addEventListener('click', () => {
      const t = today();
      const v = b.dataset.quick === 'week' ? addDays(t, 7 - weekdayIdx(t)) : addDays(t, Number(b.dataset.quick));
      field('date').value = v;
      field('date').dispatchEvent(new Event('input', { bubbles: true }));
    }));

    // Visitor search and choice.
    const startVisitor = field('visitor').value;
    const assignSel = field('assigned_to');
    let assigneeTouched = false;
    if (assignSel) assignSel.addEventListener('change', () => { assigneeTouched = true; });
    function setVisitor(v) {
      visitor = v;
      field('visitor').value = v ? `${v.kind}:${v.id}` : '';
      q('[data-el="visitor"]').innerHTML = visitorHtml();
      bindVisitor();
      if (v && v.salesperson_id && assignSel && !assigneeTouched && isNew) assignSel.value = String(assignable(v.salesperson_id) ? v.salesperson_id : baseAssignee);
      field('visitor').dispatchEvent(new Event('input', { bubbles: true }));
    }
    function bindVisitor() {
      const clear = q('[data-act="clear-visitor"]');
      if (clear) clear.addEventListener('click', () => { setVisitor(null); setTimeout(() => q('[data-el="vsearch"]')?.focus(), 0); });
      const openBtn = q('[data-act="open-visitor"]');
      if (openBtn) openBtn.addEventListener('click', () => {
        const go = () => {
          close();
          if (visitor.kind === 'enquiry') cfg.openEnquiry(visitor.id);
          else cfg.openChat(visitor.id, visitor.channel);
        };
        // Opening the visitor leaves this pop-up: ask first when something typed isn't saved.
        if (window.LiscoUnsaved) window.LiscoUnsaved.guard(go); else go();
      });
      const input = q('[data-el="vsearch"]');
      if (!input) return;
      const box = q('[data-el="vresults"]');
      let seq = 0;
      let results = [];
      let active = -1;
      // aria-expanded says the list is open: Esc then closes the list, not the pop-up (unsaved.js too).
      const showList = (on) => { box.classList.toggle('hidden', !on); input.setAttribute('aria-expanded', String(on)); };
      const draw = () => {
        box.innerHTML = results.length
          ? results.map((r, i) => `<button type="button" class="fu-vresult${i === active ? ' is-active' : ''}" role="option" aria-selected="${i === active}" data-i="${i}">
              <b>${esc(r.name)}</b><small>${esc([r.company, r.code, r.exhibition].filter(Boolean).join(' · '))}</small></button>`).join('')
          : `<div class="fu-vempty">${input.value.trim() ? 'No visitor matches' : 'No visitors yet'}</div>`;
        showList(true);
      };
      const search = async () => {
        const my = ++seq;
        try {
          const { visitors } = await api(`/api/followups/visitors?q=${encodeURIComponent(input.value.trim())}`);
          if (my !== seq) return;
          results = visitors;
          active = -1;
          draw();
        } catch (err) {
          if (my === seq) { box.innerHTML = `<div class="fu-vempty">${esc(err.message)}</div>`; showList(true); }
        }
      };
      let timer = null;
      input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, 180); });
      input.addEventListener('focus', search);
      input.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          if (!results.length) return;
          e.preventDefault();
          active = (active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
          draw();
        } else if (e.key === 'Enter' && active >= 0) {
          e.preventDefault();
          pick(results[active]);
        } else if (e.key === 'Escape' && input.getAttribute('aria-expanded') === 'true') {
          // Close the list only: keep what was typed (a search box clears itself on Esc) and drop a
          // search still on its way, so the list doesn't open again.
          e.preventDefault();
          e.stopPropagation();
          clearTimeout(timer);
          seq += 1;
          showList(false);
        }
      });
      input.addEventListener('blur', () => setTimeout(() => showList(false), 150));
      box.addEventListener('mousedown', (e) => e.preventDefault()); // keep focus while picking
      box.addEventListener('click', (e) => {
        const b = e.target.closest('[data-i]');
        if (b) pick(results[Number(b.dataset.i)]);
      });
      const pick = (r) => setVisitor({ kind: 'enquiry', id: r.id, name: [r.company, r.name].filter(Boolean).join(' · ') || r.name, code: r.code, salesperson_id: r.salesperson_id });
    }
    bindVisitor();

    const delBtn = q('[data-act="delete"]');
    if (delBtn) delBtn.addEventListener('click', async () => {
      if (delBtn.dataset.confirm !== '1') {
        delBtn.dataset.confirm = '1';
        delBtn.textContent = 'Delete for good?';
        setTimeout(() => { if (delBtn.isConnected) { delBtn.dataset.confirm = ''; delBtn.textContent = 'Delete'; } }, 4000);
        return;
      }
      delBtn.disabled = true;
      try {
        await api(`/api/followups/${f.id}`, { method: 'DELETE' });
        close();
        cfg.toast('Follow-up deleted');
        if (opts.onDeleted) opts.onDeleted(f);
      } catch (err) {
        showError(err.message);
        delBtn.disabled = false;
      }
    });

    const saveBtn = q('[data-act="save"]');
    if (saveBtn) saveBtn.addEventListener('click', async () => {
      showError('');
      const title = field('title').value.trim();
      const day = field('date').value;
      if (!title) { showError('Write what needs to be done.'); field('title').focus(); return; }
      if (!day) { showError('Choose a date.'); field('date').focus(); return; }
      const body = {
        title,
        followup_type: (q('[data-type][aria-checked="true"]') || {}).dataset?.type || 'call',
        date: day,
        time: field('time').value || '',
        notes: field('notes').value.trim(),
      };
      // The visitor and the person are sent only when they change: someone given a follow-up on
      // another salesperson's visitor or chat can still save it.
      if (isNew || field('visitor').value !== startVisitor) {
        if (!visitor) {
          body.enquiry_id = null;
          body.conversation_id = null;
        } else if (visitor.kind === 'chat') {
          body.conversation_id = visitor.id;
        } else {
          body.enquiry_id = visitor.id;
          if (isNew && opts.conversation) body.conversation_id = opts.conversation.id;
          else if (!isNew && f.enquiry_id !== visitor.id) body.conversation_id = null; // another visitor: the old chat no longer applies
        }
      }
      if (assignSel) {
        const who = Number(assignSel.value) || null;
        if (isNew || who !== Number(f.assigned_to)) body.assigned_to = who;
      }
      if (f) {
        body.status = (q('[data-status][aria-checked="true"]') || {}).dataset?.status || f.status;
        body.outcome = field('outcome').value.trim();
      }
      saveBtn.disabled = true;
      try {
        const { followup } = await api(isNew ? '/api/followups' : `/api/followups/${f.id}`, { method: isNew ? 'POST' : 'PATCH', body });
        close();
        const r = relDay(followup.date);
        cfg.toast(isNew ? `Follow-up added for ${r === 'Today' || r === 'Tomorrow' ? r.toLowerCase() : r}` : 'Follow-up saved');
        if (opts.onSaved) opts.onSaved(followup);
      } catch (err) {
        showError(err.message);
        saveBtn.disabled = false;
      }
    });
    return { el, close };
  }

  // ---------------------------------------------------------------------------
  // Follow-ups of one enquiry or chat
  // ---------------------------------------------------------------------------
  // ctx: enquiry { id, code, name, company, salesperson_id } or conversation { id, name, channel,
  // enquiry_id }; onChange(list) after every change.
  function renderSection(el, ctx) {
    el.classList.add('fu-section');
    el.setAttribute('data-no-guard', '');
    let list = [];
    let showDone = false;
    el.innerHTML = `
      <div class="fu-section-head">
        <span class="fu-section-title">${esc(ctx.heading || 'Follow-ups')}</span>
        <button type="button" class="fu-add-btn" data-fu-add>${icon('plus')}Add follow-up</button>
      </div>
      <div class="fu-section-list"><div class="fu-empty">Loading…</div></div>`;
    const box = el.querySelector('.fu-section-list');
    const param = ctx.conversation ? `conversationId=${ctx.conversation.id}` : `enquiryId=${ctx.enquiry.id}`;

    function draw() {
      const open = list.filter((f) => f.status === 'pending');
      const closed = list.filter((f) => f.status !== 'pending').sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
      const opts = { showDate: true, showFor: false }; // the visitor is the one this panel is about
      box.innerHTML = `${open.length ? open.map((f) => itemHtml(f, opts)).join('') : '<div class="fu-empty">No follow-up planned.</div>'}
        ${closed.length ? `<button type="button" class="fu-done-toggle" data-fu-done aria-expanded="${showDone}">${showDone ? 'Hide' : 'Show'} done (${closed.length})</button>
          ${showDone ? closed.map((f) => itemHtml(f, opts)).join('') : ''}` : ''}`;
      if (ctx.onChange) ctx.onChange(list);
    }
    let seq = 0; // an answer to a request a newer one replaced is dropped
    async function load() {
      const my = ++seq;
      try {
        const data = await apiList(`/api/followups?${param}&undated=1`);
        if (my !== seq) return;
        list = data.followups;
        draw();
      } catch (err) {
        if (my === seq) box.innerHTML = loadFailHtml(err);
      }
    }
    const changed = () => load();
    el.querySelector('[data-fu-add]').addEventListener('click', () => openEditor({ enquiry: ctx.enquiry, conversation: ctx.conversation, onSaved: changed }));
    box.addEventListener('click', (e) => {
      if (e.target.closest('[data-fu-done]')) { showDone = !showDone; draw(); }
      const again = e.target.closest('[data-fu-retry]');
      if (again) retry(again, box, load);
    });
    bindItems(box, () => list, changed);
    load();
    return { reload: load };
  }

  // ---------------------------------------------------------------------------
  // Admin calendar
  // ---------------------------------------------------------------------------
  const CAL_MODE_KEY = 'lisco_calendar_mode';
  const CAL_PERSON_KEY = 'lisco_calendar_person';
  const CAL_SHOW_KEY = 'lisco_calendar_show';

  // opts.compact: the salesperson app's narrow screen (the month above the chosen day, dots for follow-ups).
  // Only an admin picks whose follow-ups to see; a salesperson sees their own.
  function mountCalendar(root, opts = {}) {
    const C = {
      month: /^\d{4}-\d{2}$/.test(opts.month || '') ? opts.month : monthOf(today()),
      mode: localStorage.getItem(CAL_MODE_KEY) === 'agenda' ? 'agenda' : 'month',
      person: cfg.isAdmin ? (localStorage.getItem(CAL_PERSON_KEY) || '') : '',
      show: localStorage.getItem(CAL_SHOW_KEY) || 'active',
      selected: today(),
      items: [],
      overdue: [],
      itemsCut: false, // the server had more for these weeks than it sends at once
      overdueCut: false,
      seq: 0,
      team: [],
      lateAll: false, // every overdue follow-up shown, not just the first three
      focusDay: null, // the keys moved here, but its month is still loading
    };
    if (monthOf(C.selected) !== C.month) C.selected = monthStart(C.month);

    root.classList.add('cal');
    root.classList.toggle('cal-compact', Boolean(opts.compact));
    root.setAttribute('data-no-guard', '');
    root.innerHTML = `
      <div class="cal-toolbar">
        <div class="cal-nav">
          <button type="button" class="cal-nav-btn" data-cal="prev" aria-label="Previous month">${icon('back')}</button>
          <button type="button" class="cal-nav-btn cal-next" data-cal="next" aria-label="Next month">${icon('back')}</button>
          <button type="button" class="btn btn-secondary btn-sm" data-cal="today">Today</button>
          <h2 class="cal-month" data-el="month" aria-live="polite"></h2>
        </div>
        <div class="cal-tools">
          <div class="fu-seg cal-mode" role="tablist" aria-label="View">
            <button type="button" role="tab" data-mode="month">Month</button>
            <button type="button" role="tab" data-mode="agenda">Agenda</button>
          </div>
          <select class="form-control cal-select" data-cal="person" aria-label="Whose follow-ups">
            <option value="">Everyone</option><option value="me">Assigned to me</option>
          </select>
          <select class="form-control cal-select" data-cal="show" aria-label="Which follow-ups">
            <option value="active">To do and done</option>
            <option value="open">To do only</option>
            <option value="done">Done only</option>
            <option value="all">All, with cancelled</option>
          </select>
          <button type="button" class="btn btn-primary btn-sm" data-cal="new">${icon('plus')}New follow-up</button>
        </div>
      </div>
      <div class="cal-notice hidden" data-el="notice" role="status"></div>
      <div class="cal-layout">
        <div class="cal-main" data-el="main"></div>
        <aside class="cal-side" data-el="side" aria-label="Follow-ups of the chosen day"></aside>
      </div>`;
    const q = (sel) => root.querySelector(sel);
    const personSel = q('[data-cal="person"]');
    const showSel = q('[data-cal="show"]');
    if (!cfg.isAdmin) personSel.remove(); // a salesperson's own follow-ups only
    showSel.value = ['active', 'open', 'done', 'all'].includes(C.show) ? C.show : 'active';

    // Whose follow-ups: everyone, me, or one person. People no longer active come last while they
    // still have open follow-ups, so those can be found and given to someone else.
    const EVERYONE = '<option value="">Everyone</option><option value="me">Assigned to me</option>';
    function showPerson() {
      // The list must never say "Everyone" while the calendar shows one person: someone who can't be
      // chosen any more (switched off, or the stored choice of another admin) is dropped.
      if (C.person && ![...personSel.options].some((o) => o.value === C.person)) {
        C.person = '';
        localStorage.removeItem(CAL_PERSON_KEY);
        load();
      }
      personSel.value = C.person;
    }
    function fillPeople() {
      if (!cfg.isAdmin) return Promise.resolve();
      return people().then((team) => {
        C.team = team;
        const others = team.filter((p) => Number(p.id) !== Number(cfg.userId()));
        const option = (p) => `<option value="${p.id}">${esc(p.name)}${isActive(p) ? '' : ' (inactive)'}</option>`;
        personSel.innerHTML = EVERYONE + others.filter(isActive).map(option).join('') + others.filter((p) => !isActive(p)).map(option).join('');
        showPerson();
      }).catch(() => { personSel.querySelector('[data-wait]')?.remove(); showPerson(); }); // keeps the list it had (at first only Everyone and me)
    }
    if (C.person && C.person !== 'me') personSel.insertAdjacentHTML('beforeend', `<option value="${esc(C.person)}" data-wait>Loading…</option>`);
    personSel.value = C.person;
    fillPeople();

    // The days the month grid shows: Monday before the 1st to Sunday after the last day.
    function gridRange() {
      const first = monthStart(C.month);
      const start = addDays(first, -weekdayIdx(first));
      const last = monthEnd(C.month);
      const end = addDays(last, 6 - weekdayIdx(last));
      return { start, end };
    }
    const visible = (f) => (C.show === 'all' ? true : C.show === 'open' ? f.status === 'pending' : C.show === 'done' ? f.status === 'completed' : f.status !== 'cancelled');
    const assigneeParam = () => (C.person ? `&assignee=${encodeURIComponent(C.person)}` : '');

    async function load() {
      const my = ++C.seq;
      const { start, end } = gridRange();
      q('[data-el="main"]').classList.add('is-loading');
      try {
        const [range, late] = await Promise.all([
          apiList(`/api/followups?from=${start}&to=${end}&status=all${assigneeParam()}&limit=1000`),
          // Overdue: the latest first, so when there are very many the most recent still show.
          apiList(`/api/followups?to=${addDays(today(), -1)}&status=open${assigneeParam()}&order=desc&limit=200`),
        ]);
        if (my !== C.seq) return;
        C.items = range.followups;
        C.itemsCut = Boolean(range.truncated);
        C.overdue = late.followups;
        C.overdueCut = Boolean(late.truncated);
        C.loadError = false;
        draw();
      } catch (err) {
        if (my !== C.seq) return;
        // The calendar stays on screen, empty; the notice above it says why and offers to try again.
        C.items = [];
        C.itemsCut = false;
        C.overdue = [];
        C.overdueCut = false;
        C.loadError = err; // the notice says why (offline, signed out) and what to do
        draw();
      } finally {
        if (my === C.seq) q('[data-el="main"]').classList.remove('is-loading');
      }
    }

    const byDay = () => {
      const map = new Map();
      C.items.filter(visible).forEach((f) => {
        if (!f.date) return;
        if (!map.has(f.date)) map.set(f.date, []);
        map.get(f.date).push(f);
      });
      map.forEach((arr) => arr.sort((a, b) => (a.time || '').localeCompare(b.time || '') || a.id - b.id));
      return map;
    };

    function draw() {
      q('[data-el="month"]').textContent = monthLabel(C.month);
      root.querySelectorAll('[data-mode]').forEach((b) => {
        const on = b.dataset.mode === C.mode;
        b.setAttribute('aria-selected', String(on));
        b.classList.toggle('active', on);
      });
      root.classList.toggle('cal-agenda-mode', C.mode === 'agenda');
      // More follow-ups than one page can hold: the later days are missing some.
      const notice = q('[data-el="notice"]');
      if (C.loadError) {
        notice.innerHTML = `<span>${esc(loadFailText(C.loadError))}</span>${failButton(C.loadError, 'data-cal="retry"')}`;
      } else {
        notice.textContent = C.itemsCut
          ? `There are too many follow-ups to show them all here.${C.person ? '' : ' Choose a person to see all of theirs.'}`
          : '';
      }
      notice.classList.toggle('is-error', Boolean(C.loadError));
      notice.classList.toggle('hidden', !C.loadError && !C.itemsCut);
      if (C.mode === 'agenda') drawAgenda(); else drawGrid();
      drawSide();
    }

    function chipHtml(f) {
      const t = TYPE[f.followup_type] || TYPE.task;
      const cls = `cal-chip fu-t-${f.followup_type}${f.status === 'completed' ? ' is-done' : ''}${f.status === 'cancelled' ? ' is-cancelled' : ''}${isOverdue(f) ? ' is-overdue' : ''}`;
      const drag = f.can_edit && f.status === 'pending' ? ' draggable="true"' : '';
      const label = `${f.time ? `${fmtTime(f.time)}, ` : ''}${f.title}${forLine(f) ? `, ${forLine(f)}` : ''}${f.status === 'completed' ? ' (done)' : ''}${isOverdue(f) ? ' (overdue)' : ''}`;
      return `<button type="button" class="${cls}" data-chip="${f.id}"${drag} title="${esc(label)}" aria-label="${esc(label)}">
          <span class="cal-chip-dot" aria-hidden="true">${icon(t.icon)}</span>
          ${f.time ? `<span class="cal-chip-time">${esc(fmtTime(f.time).replace(' ', ''))}</span>` : ''}
          <span class="cal-chip-title">${esc(f.title)}</span>
        </button>`;
    }

    function drawGrid() {
      const { start, end } = gridRange();
      const map = byDay();
      const t = today();
      // Monday of the first week to Sunday of the last: 28, 35 or 42 days.
      const weeks = Math.round(((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86400000 + 1) / 7);
      let html = `<div class="cal-grid" role="grid" aria-label="${esc(monthLabel(C.month))}" style="--cal-weeks:${weeks}">
        <div class="cal-row cal-wd" role="row">${WEEKDAYS.map((w) => `<div role="columnheader" aria-label="${w}"><span class="cal-wd-long">${w.slice(0, 3)}</span><span class="cal-wd-short" aria-hidden="true">${w[0]}</span></div>`).join('')}</div>`;
      for (let wk = start; wk <= end; wk = addDays(wk, 7)) {
        html += '<div class="cal-row cal-week" role="row">';
        for (let i = 0; i < 7; i++) {
          const d = addDays(wk, i);
          const items = map.get(d) || [];
          const shown = items.slice(0, 3);
          const more = items.length - shown.length;
          const open = items.filter((f) => f.status === 'pending').length;
          const late = items.some(isOverdue);
          const cls = ['cal-day'];
          if (monthOf(d) !== C.month) cls.push('is-other');
          if (d === t) cls.push('is-today');
          if (d === C.selected) cls.push('is-selected');
          if (i >= 5) cls.push('is-weekend');
          if (d < t) cls.push('is-past');
          const dd = toDate(d).getDate();
          const aria = `${fmtDay(d, true)}${items.length ? `, ${items.length} follow-up${items.length === 1 ? '' : 's'}${late ? ', some overdue' : ''}` : ''}`;
          html += `<div class="${cls.join(' ')}" role="gridcell" data-day="${d}" tabindex="${d === C.selected ? 0 : -1}" aria-label="${esc(aria)}" aria-selected="${d === C.selected}">
            <div class="cal-day-head">
              <span class="cal-day-num">${dd === 1 ? `${MONTHS[toDate(d).getMonth()].slice(0, 3)} ` : ''}${dd}</span>
              ${open ? `<span class="cal-day-count${late ? ' is-late' : ''}" aria-hidden="true">${open}</span>` : ''}
              <button type="button" class="cal-day-add" data-add-day="${d}" tabindex="-1" aria-label="Add a follow-up on ${esc(fmtDay(d, true))}" title="Add a follow-up">${icon('plus')}</button>
            </div>
            <div class="cal-chips">${shown.map(chipHtml).join('')}</div>
            ${more > 0 ? `<button type="button" class="cal-more" data-more="${d}" tabindex="-1">${more} more</button>` : ''}
            <div class="cal-dots" aria-hidden="true">${items.slice(0, 4).map((f) => `<i class="fu-t-${f.followup_type}${isOverdue(f) ? ' is-overdue' : ''}${f.status !== 'pending' ? ' is-done' : ''}"></i>`).join('')}</div>
          </div>`;
        }
        html += '</div>';
      }
      html += '</div>';
      const main = q('[data-el="main"]');
      // Drawing again replaces the day that has the keyboard (e.g. after moving into another month):
      // the same day, or the one the keys moved to meanwhile, takes the focus, so the arrows keep working.
      const active = document.activeElement;
      const inGrid = Boolean(active && active.matches && active.matches('[data-day]') && main.contains(active));
      const keep = inGrid ? (C.focusDay || active.dataset.day) : null;
      main.innerHTML = html;
      C.focusDay = null;
      if (keep) q(`[data-day="${keep}"]`)?.focus();
    }

    function drawAgenda() {
      if (C.loadError) {
        q('[data-el="main"]').innerHTML = `<div class="cal-empty">${icon('calendar')}<b>${esc(monthLabel(C.month))}</b><span>Follow-ups show here once they load.</span></div>`;
        return;
      }
      const map = byDay();
      const days = [...map.keys()].filter((d) => monthOf(d) === C.month).sort();
      const t = today();
      q('[data-el="main"]').innerHTML = days.length
        ? `<div class="cal-agenda">${days.map((d) => `
            <section class="cal-ag-day${d === t ? ' is-today' : ''}${d === C.selected ? ' is-selected' : ''}" data-ag-day="${d}">
              <div class="cal-ag-head">
                <span class="cal-ag-date"><b>${toDate(d).getDate()}</b><small>${WEEKDAYS[weekdayIdx(d)].slice(0, 3)}</small></span>
                <span class="cal-ag-label">${esc(relDay(d, true))}${d === t || d === addDays(t, 1) ? `<small>${esc(fmtDay(d, true))}</small>` : ''}</span>
                <button type="button" class="fu-icon-btn" data-add-day="${d}" aria-label="Add a follow-up on ${esc(fmtDay(d, true))}" title="Add a follow-up">${icon('plus')}</button>
              </div>
              <div class="fu-list">${map.get(d).map((f) => itemHtml(f)).join('')}</div>
            </section>`).join('')}</div>`
        : `<div class="cal-empty">${icon('calendar')}<b>Nothing planned in ${esc(monthLabel(C.month))}</b><span>Add a follow-up and it shows here.</span>
            <button type="button" class="btn btn-primary btn-sm" data-cal="new">${icon('plus')}New follow-up</button></div>`;
    }

    function drawSide() {
      const items = (byDay().get(C.selected) || []);
      const open = items.filter((f) => f.status === 'pending').length;
      const done = items.filter((f) => f.status === 'completed').length;
      const rel = relDay(C.selected, true);
      const longDay = fmtDay(C.selected, true);
      const sub = [rel !== longDay ? longDay : '', items.length ? `${open} to do${done ? `, ${done} done` : ''}` : ''].filter(Boolean).join(' · ');
      const late = C.overdue.filter(visible);
      const LATE_SHOWN = 3;
      const lateShown = C.lateAll ? late : late.slice(0, LATE_SHOWN);
      // Very many overdue: only the latest come, and the count says there are more ("200+").
      q('[data-el="side"]').innerHTML = `
        ${late.length ? `<div class="cal-side-block cal-side-late">
            <div class="cal-side-label"><span>${icon('clock')}Overdue</span><b>${late.length}${C.overdueCut ? '+' : ''}</b></div>
            <div class="fu-list cal-late-list">${lateShown.map((f) => itemHtml(f, { showDate: true })).join('')}</div>
            ${late.length > LATE_SHOWN ? `<button type="button" class="cal-late-more" data-late-more aria-expanded="${C.lateAll ? 'true' : 'false'}">${C.lateAll ? 'Show fewer' : `Show ${late.length - LATE_SHOWN} more`}</button>` : ''}
            ${C.overdueCut ? `<div class="cal-side-note">Showing the latest ${late.length}</div>` : ''}
          </div>` : ''}
        <div class="cal-side-block">
          <div class="cal-side-head">
            <div><div class="cal-side-title">${esc(rel)}</div>
              ${sub ? `<div class="cal-side-sub">${esc(sub)}</div>` : ''}</div>
            <button type="button" class="btn btn-secondary btn-sm" data-add-day="${C.selected}">${icon('plus')}Add</button>
          </div>
          <div class="fu-list">${items.length ? items.map((f) => itemHtml(f)).join('') : `<div class="fu-empty">${C.loadError ? "This day's follow-ups couldn't be loaded." : 'Nothing planned for this day.'}</div>`}</div>
        </div>`;
    }

    const allItems = () => [...C.items, ...C.overdue];
    const reload = () => load();

    // Choose a day. A day in another month loads that month; a day not on screen yet takes the
    // focus when its grid is drawn (see drawGrid), however long the loading takes.
    function select(d, focus = false) {
      const otherMonth = monthOf(d) !== C.month;
      C.selected = d;
      C.focusDay = null;
      if (otherMonth) {
        C.month = monthOf(d);
        if (opts.onMonth) opts.onMonth(C.month);
      }
      if (C.mode === 'month') {
        root.querySelectorAll('.cal-day').forEach((c) => {
          const on = c.dataset.day === d;
          c.classList.toggle('is-selected', on);
          c.setAttribute('aria-selected', String(on));
          c.tabIndex = on ? 0 : -1;
        });
        if (focus) {
          const cell = q(`[data-day="${d}"]`);
          if (cell) cell.focus(); else C.focusDay = d;
        }
      }
      if (otherMonth) load(); else drawSide();
    }

    function goMonth(m) {
      C.month = m;
      C.selected = monthOf(today()) === m ? today() : monthStart(m);
      if (opts.onMonth) opts.onMonth(m);
      load();
    }

    const newOn = (d) => openEditor({ date: d, assignee: C.person && C.person !== 'me' ? Number(C.person) : null, onSaved: (f) => { if (f && f.date) { C.selected = f.date; if (monthOf(f.date) !== C.month) { goMonth(monthOf(f.date)); C.selected = f.date; return; } } reload(); } });

    // Try again in the notice: it says it is trying and one press is one retry. Afterwards the
    // keyboard is on the new Try again, or on the chosen day once the follow-ups have loaded.
    async function retryCalendar(btn) {
      if (C.retrying) return;
      C.retrying = true;
      const hadFocus = document.activeElement === btn;
      btn.setAttribute('aria-disabled', 'true'); // not `disabled`: that would drop the focus
      btn.textContent = 'Trying again…';
      try { await load(); } finally { C.retrying = false; }
      if (!hadFocus || !focusLeftOn(btn)) return;
      const notice = q('[data-el="notice"]');
      const again = notice.classList.contains('hidden') ? null : notice.querySelector('button');
      const day = C.mode === 'month' ? q(`[data-day="${C.selected}"]`) : null;
      const main = q('[data-el="main"]');
      if (!again && !day) main.tabIndex = -1;
      (again || day || main).focus({ preventScroll: true });
    }

    root.addEventListener('click', (e) => {
      const b = e.target.closest('[data-cal]');
      if (b) {
        const act = b.dataset.cal;
        if (act === 'prev') goMonth(shiftMonth(C.month, -1));
        else if (act === 'next') goMonth(shiftMonth(C.month, 1));
        else if (act === 'today') { if (monthOf(today()) === C.month) select(today()); else goMonth(monthOf(today())); }
        else if (act === 'new') newOn(C.selected);
        else if (act === 'retry') retryCalendar(b);
        return;
      }
      const mode = e.target.closest('[data-mode]');
      if (mode) {
        C.mode = mode.dataset.mode;
        localStorage.setItem(CAL_MODE_KEY, C.mode);
        draw();
        return;
      }
      const add = e.target.closest('[data-add-day]');
      if (add) { newOn(add.dataset.addDay); return; }
      if (e.target.closest('[data-late-more]')) {
        C.lateAll = !C.lateAll;
        drawSide();
        q('[data-late-more]')?.focus();
        return;
      }
      const chip = e.target.closest('[data-chip]');
      if (chip) {
        const f = allItems().find((x) => x.id === Number(chip.dataset.chip));
        if (f) openEditor({ followup: f, onSaved: reload, onDeleted: reload });
        return;
      }
      const more = e.target.closest('[data-more]');
      if (more) { select(more.dataset.more); q('[data-el="side"]').scrollIntoView({ block: 'nearest', behavior: 'smooth' }); return; }
      const cell = e.target.closest('[data-day]');
      if (cell && !e.target.closest('[data-fu]')) select(cell.dataset.day);
      const ag = e.target.closest('[data-ag-day]');
      if (ag && !e.target.closest('[data-fu]')) select(ag.dataset.agDay);
    });
    root.addEventListener('dblclick', (e) => {
      const cell = e.target.closest('[data-day]');
      if (cell && !e.target.closest('[data-chip], button')) newOn(cell.dataset.day);
    });
    // Keyboard: arrows move between days, Page Up/Down change month, Enter adds a follow-up.
    root.addEventListener('keydown', (e) => {
      const cell = e.target.closest && e.target.closest('[data-day]');
      if (!cell || e.target !== cell) return;
      // While another month loads, keys count from the day they moved to, not from the old grid.
      const d = C.focusDay || cell.dataset.day;
      const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
      if (step) { e.preventDefault(); select(addDays(d, step), true); }
      else if (e.key === 'Home') { e.preventDefault(); select(addDays(d, -weekdayIdx(d)), true); }
      else if (e.key === 'End') { e.preventDefault(); select(addDays(d, 6 - weekdayIdx(d)), true); }
      else if (e.key === 'PageUp' || e.key === 'PageDown') { e.preventDefault(); const m = shiftMonth(C.month, e.key === 'PageUp' ? -1 : 1); select(`${m}-${pad(Math.min(toDate(d).getDate(), toDate(monthEnd(m)).getDate()))}`, true); }
      else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); newOn(d); }
    });
    if (cfg.isAdmin) personSel.addEventListener('change', () => { C.person = personSel.value; localStorage.setItem(CAL_PERSON_KEY, C.person); load(); });
    showSel.addEventListener('change', () => { C.show = showSel.value; localStorage.setItem(CAL_SHOW_KEY, C.show); draw(); });

    // Drag a follow-up to another day; it keeps its time.
    let dragId = null;
    root.addEventListener('dragstart', (e) => {
      const chip = e.target.closest && e.target.closest('[data-chip]');
      if (!chip) return;
      dragId = Number(chip.dataset.chip);
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(dragId));
      chip.classList.add('is-dragging');
      root.classList.add('is-dragging');
    });
    root.addEventListener('dragend', () => {
      dragId = null;
      root.classList.remove('is-dragging');
      root.querySelectorAll('.is-dragging, .is-drop').forEach((x) => x.classList.remove('is-dragging', 'is-drop'));
    });
    root.addEventListener('dragover', (e) => {
      if (!dragId) return;
      const cell = e.target.closest && e.target.closest('[data-day]');
      if (!cell) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      root.querySelectorAll('.is-drop').forEach((x) => { if (x !== cell) x.classList.remove('is-drop'); });
      cell.classList.add('is-drop');
    });
    root.addEventListener('drop', async (e) => {
      const cell = e.target.closest && e.target.closest('[data-day]');
      if (!cell || !dragId) return;
      e.preventDefault();
      const f = allItems().find((x) => x.id === dragId);
      const day = cell.dataset.day;
      dragId = null;
      if (!f || f.date === day) return;
      try {
        await api(`/api/followups/${f.id}`, { method: 'PATCH', body: { date: day, time: f.time || '' } });
        cfg.toast(`Moved to ${fmtDay(day)}`);
        C.selected = day;
        load();
      } catch (err) {
        cfg.toast(err.message, true);
      }
    });

    bindItems(q('[data-el="side"]'), allItems, reload);
    bindItems(q('[data-el="main"]'), allItems, reload);
    window.addEventListener('online', () => { if (C.loadError && root.isConnected) load(); });
    draw();
    load();

    return {
      reload,
      setMonth(m) {
        fillPeople(); // the page is shown again: people may have been added or switched off meanwhile
        if (/^\d{4}-\d{2}$/.test(m || '') && m !== C.month) goMonth(m); else load();
      },
      get month() { return C.month; },
    };
  }

  // ---------------------------------------------------------------------------
  // Salesperson app: Follow-ups screen and the home block
  // ---------------------------------------------------------------------------
  function groupOpen(list) {
    const t = today();
    const tomorrow = addDays(t, 1);
    const weekEnd = addDays(t, 7);
    const groups = [
      ['overdue', 'Overdue', []], ['today', 'Today', []], ['tomorrow', 'Tomorrow', []],
      ['week', 'Next 7 days', []], ['later', 'Later', []], ['nodate', 'No date', []],
    ];
    const g = Object.fromEntries(groups.map(([k, , arr]) => [k, arr]));
    list.forEach((f) => {
      if (!f.date) g.nodate.push(f);
      else if (isOverdue(f)) g.overdue.push(f);
      else if (f.date === t) g.today.push(f);
      else if (f.date === tomorrow) g.tomorrow.push(f);
      else if (f.date <= weekEnd) g.week.push(f);
      else g.later.push(f);
    });
    return groups.filter(([, , arr]) => arr.length);
  }

  function mountList(root, opts = {}) {
    let tab = 'open';
    let list = [];
    let cut = false; // more follow-ups than one list can hold
    let nearest = false; // cut, and more are due than it holds: the nearest due came, the oldest are left out
    let failed = false; // the last load failed: the failure is on screen
    let seq = 0;
    root.classList.add('fu-screen');
    root.setAttribute('data-no-guard', '');
    root.innerHTML = `
      <div class="fu-screen-head">
        <h1>Follow-ups</h1>
        <button type="button" class="btn btn-primary" data-fu-new>${icon('plus')}Add</button>
      </div>
      <div class="fu-seg fu-screen-tabs" role="tablist" aria-label="Follow-ups">
        <button type="button" role="tab" data-tab="open" aria-selected="true">To do <span data-el="count"></span></button>
        <button type="button" role="tab" data-tab="done" aria-selected="false">Done</button>
      </div>
      <div data-el="body" class="fu-screen-body"></div>`;
    const body = root.querySelector('[data-el="body"]');

    async function load() {
      const my = ++seq;
      // A Try again keeps the failure (and its button) on screen until the answer comes.
      if (!list.length && !failed) body.innerHTML = LOADING_HTML;
      try {
        const url = tab === 'open'
          ? `/api/followups?status=open&assignee=me&undated=1&limit=${LIST_LIMIT}`
          : `/api/followups?status=done&assignee=me&from=${addDays(today(), -60)}&order=desc&limit=${LIST_LIMIT}`;
        let data = await apiList(url);
        if (my !== seq) return;
        let near = false;
        // Cut before anything after today: more are due (overdue and today's) than one list holds,
        // and the oldest came first. Then the nearest due come, as on Home (today's too), shown
        // oldest first; the oldest overdue are the ones left out.
        if (tab === 'open' && data.truncated && !data.followups.some((f) => !f.date || f.date > today())) {
          const due = await apiList(`/api/followups?status=open&assignee=me&to=${today()}&order=desc&limit=${LIST_LIMIT}`);
          if (my !== seq) return;
          data = { followups: due.followups.slice().reverse(), truncated: true };
          near = true;
        }
        list = data.followups;
        cut = Boolean(data.truncated);
        nearest = near;
        failed = false;
        if (tab === 'done') list.sort((a, b) => String(b.completed_at || b.updated_at).localeCompare(String(a.completed_at || a.updated_at)));
        draw();
        if (opts.onCount && tab === 'open') {
          const due = list.filter((f) => isOverdue(f) || f.date === today()).length;
          // Cut while every follow-up in it is due: there are more due than it holds.
          opts.onCount(cut && due === list.length ? `${due}+` : due);
        }
      } catch (err) {
        if (my !== seq) return;
        // No counts from an older load next to a list that failed.
        list = [];
        cut = false;
        nearest = false;
        failed = true;
        root.querySelector('[data-el="count"]').textContent = '';
        if (opts.onCount && tab === 'open') opts.onCount(0);
        body.innerHTML = loadFailHtml(err);
      }
    }

    function draw() {
      root.querySelectorAll('[data-tab]').forEach((b) => {
        const on = b.dataset.tab === tab;
        b.setAttribute('aria-selected', String(on));
        b.classList.toggle('active', on);
      });
      root.querySelector('[data-el="count"]').textContent = tab === 'open' && list.length ? `${list.length}${cut ? '+' : ''}` : '';
      if (failed) return; // the failure stays on screen
      if (!list.length) {
        body.innerHTML = tab === 'open'
          ? `<div class="fu-blank">${icon('calendar')}<b>Nothing to follow up</b><span>Add a reminder to call, mail or meet a visitor, and it shows here on its day.</span></div>`
          : `<div class="fu-blank">${icon('check')}<b>Nothing done yet</b><span>Follow-ups you tick off show here for 60 days.</span></div>`;
        return;
      }
      // The list is cut at the end: follow-ups with no date go first, then the ones furthest ahead.
      // With more due than it holds, at the start instead: the oldest overdue.
      const openCut = nearest
        ? 'Not all your follow-ups fit here: the oldest overdue are left out, and so are any after today. Tick some off to see the rest.'
        : 'Not all your follow-ups fit here: the ones with no date are left out first, then the ones furthest ahead. Tick some off to see the rest.';
      const cutNote = cut
        ? `<div class="fu-cut-note" role="status">${tab === 'open' ? openCut : 'Only the latest finished follow-ups are shown.'}</div>`
        : '';
      if (tab === 'done') {
        body.innerHTML = `${cutNote}<div class="fu-group"><div class="card fu-card">${list.map((f) => itemHtml(f, { showDate: true })).join('')}</div></div>`;
        return;
      }
      const groups = groupOpen(list);
      // "+" on the group that was cut: the last one, or Overdue when the oldest were left out.
      const cutAt = (k, i) => cut && (nearest ? k === 'overdue' : i === groups.length - 1);
      body.innerHTML = cutNote + groups.map(([k, label, arr], i) => `
        <div class="fu-group">
          <div class="fu-group-title${k === 'overdue' ? ' is-late' : ''}">${esc(label)}<span>${arr.length}${cutAt(k, i) ? '+' : ''}</span></div>
          <div class="card fu-card">${arr.map((f) => itemHtml(f, { showDate: k !== 'today' && k !== 'tomorrow' })).join('')}</div>
        </div>`).join('');
    }

    root.addEventListener('click', (e) => {
      const t = e.target.closest('[data-tab]');
      if (t && t.dataset.tab !== tab) { tab = t.dataset.tab; list = []; failed = false; draw(); load(); return; }
      const again = e.target.closest('[data-fu-retry]');
      if (again) { retry(again, body, load); return; }
      if (e.target.closest('[data-fu-new]')) openEditor({ onSaved: () => load() });
    });
    bindItems(body, () => list, () => load());
    // Offline, then the connection comes back: the screen loads again by itself (when it is shown).
    window.addEventListener('online', () => { if (failed && root.isConnected && root.getClientRects().length) load(); });
    load();
    return { reload: load };
  }

  // Home screen block: overdue and today's follow-ups assigned to me. It is drawn again each time Home
  // shows; its clicks are bound once and always use the latest drawing (its list, its loading).
  const dueBlocks = new WeakMap(); // element -> { list, load, opts } of the latest renderDue()
  async function renderDue(el, opts = {}) {
    el.setAttribute('data-no-guard', '');
    const prev = dueBlocks.get(el);
    const S = { list: prev ? prev.list : [], opts }; // the rows on screen until the new list comes
    const draw = () => {
      const due = S.list.filter((f) => isOverdue(f) || f.date === today());
      const limit = opts.limit || 4;
      const hidden = due.slice(limit);
      const hiddenLate = hidden.filter(isOverdue).length; // only the ones not already on screen
      if (opts.onCount) opts.onCount(S.cut ? `${due.length}+` : due.length);
      el.innerHTML = due.length
        ? `${due.slice(0, limit).map((f) => itemHtml(f, { showDate: isOverdue(f) })).join('')}
           ${hidden.length ? `<button type="button" class="fu-more-row" data-fu-all>${hidden.length}${S.cut ? '+' : ''} more${hiddenLate ? `, ${hiddenLate}${S.cut ? '+' : ''} overdue` : ''}</button>` : ''}
           ${S.cut ? '<div class="fu-cut-note" role="status">Not all overdue follow-ups fit here: the oldest are left out.</div>' : ''}`
        : `<div class="fu-due-empty">${icon('check')}<span>Nothing due today.</span><button type="button" class="btn btn-ghost btn-sm" data-fu-new>${icon('plus')}Add</button></div>`;
    };
    S.load = async () => {
      try {
        // The nearest due first, so with very many overdue, today's still come; shown oldest first.
        const data = await apiList(`/api/followups?status=open&assignee=me&to=${today()}&order=desc&limit=${LIST_LIMIT}`);
        if (dueBlocks.get(el) !== S) return; // Home was drawn again meanwhile
        S.list = data.followups.slice().reverse();
        S.cut = Boolean(data.truncated);
        S.failed = false;
        draw();
      } catch (err) {
        if (dueBlocks.get(el) !== S) return;
        // No badge from an older load next to a list that failed.
        S.list = [];
        S.cut = false;
        S.failed = true;
        if (opts.onCount) opts.onCount(0);
        el.innerHTML = loadFailHtml(err);
      }
    };
    const bound = dueBlocks.has(el);
    dueBlocks.set(el, S);
    if (!bound) {
      const latest = () => dueBlocks.get(el);
      el.addEventListener('click', (e) => {
        if (e.target.closest('[data-fu-new]')) openEditor({ onSaved: () => latest().load() });
        if (e.target.closest('[data-fu-all]') && latest().opts.onSeeAll) latest().opts.onSeeAll();
        const again = e.target.closest('[data-fu-retry]');
        if (again) retry(again, el, () => latest().load());
      });
      bindItems(el, () => latest().list, () => latest().load());
      // Offline, then the connection comes back: the block loads again by itself (when it is shown).
      window.addEventListener('online', () => { if (latest().failed && el.isConnected && el.getClientRects().length) latest().load(); });
    }
    await S.load();
  }

  window.LiscoFollowups = {
    init(options) { Object.assign(cfg, options || {}); },
    openEditor,
    renderSection,
    mountCalendar,
    mountList,
    renderDue,
    isOverdue,
    fmtDay,
    fmtTime,
    relDay,
    TYPE,
  };
})();
