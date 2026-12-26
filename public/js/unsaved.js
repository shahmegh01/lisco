// Unsaved-changes guard, shared by the admin and the salesperson app.
//
// Typing in a form (or in a reply box) marks it as edited. While something is edited:
//  - sidebar / bottom-bar navigation, a notification, sign out, opening another chat, closing a
//    pop-up, drawer or quotation, Esc, and the browser's Back / Forward buttons ask "Keep editing or
//    leave?" (for a chat reply that isn't sent: "Discard your reply?");
//  - refreshing or closing the tab shows the browser's own "Leave site?" warning (browsers don't
//    allow a custom pop-up there).
// An edit ends when it is saved (the page closes the form, draws it again, or marks it as saved with
// LiscoSaveState.reset) or when the person chooses to leave it. A save that the page or the server
// refused keeps the edit, and so does a form in another tab of a drawer or pop-up that is still open.
(function () {
  const dirty = new Set();
  let bypass = false;
  let asking = null;

  // Typing here never counts as an edit: sign-in, password reset and search/filter controls.
  const SKIP = '#adminLoginForm, #loginForm, #forcePwForm, [data-no-guard], .lx-fpop-layer, .lx-list-head, .filter-bar, .filter-card, .lx-dd';
  // Where an edit lives: a form, the inbox reply box, the quotation composer.
  const ROOTS = '.lx-composer, .docs-sheet, form, [data-guard], [data-save-root]';
  // Drawers and pop-ups: a form in one of their tabs that isn't shown is still there to go back to.
  const OPEN_BOXES = '#drawerBackdrop.open, #modalBackdrop.open, #spDetailModalBackdrop.open, .docs-overlay';
  // Layers above the drawers that close themselves on Esc: a chat's dialog, the chat filters, the
  // new-password form, the app's Change password. The drawer under them keeps what was typed in it.
  const LAYERS_ABOVE = '.lx-dialog-backdrop, .lx-fpop-layer, #forcePasswordOverlay.open, #pwModalBackdrop.open';

  function rootFor(el) {
    if (!el || !el.closest || el.closest(SKIP)) return null;
    if (el.type === 'search') return null;
    return el.closest(ROOTS);
  }

  const shown = (el) => el.getClientRects().length > 0;

  // Still holding its edits: on screen, or in a hidden tab of a drawer or pop-up that is still open.
  function present(el) {
    if (!el.isConnected) return false;
    if (shown(el)) return true;
    const box = el.closest(OPEN_BOXES);
    return Boolean(box && shown(box));
  }

  function stillDirty(root) {
    if (!present(root)) return false;
    // A reply box only counts while it has text in it (sending clears it).
    if (root.matches('.lx-composer')) {
      const t = root.querySelector('textarea');
      return Boolean(t && t.value.trim());
    }
    // Forms watched by save-state.js know when their values are back to how they started, and
    // when the page marked them as saved.
    const S = window.LiscoSaveState;
    const s = S ? (S.edited ? S.edited(root) : S.changed(root)) : null;
    return s !== false;
  }

  function dirtyRoots() {
    for (const r of Array.from(dirty)) if (!stillDirty(r)) dirty.delete(r);
    return Array.from(dirty);
  }

  const mark = (e) => {
    const r = rootFor(e.target);
    if (r) dirty.add(r);
  };
  document.addEventListener('input', mark, true);
  document.addEventListener('change', mark, true);
  // A submit is not a save yet: the page may stop it (a field is missing) or the server may refuse
  // it. The edit ends once the page has saved it (see above), so nothing is cleared here.

  // Forgets the edits, all of them or those inside `el`.
  function clear(el) {
    if (!el) { dirty.clear(); return; }
    for (const r of Array.from(dirty)) if (el === r || el.contains(r) || r.contains(el)) dirty.delete(r);
  }

  // save-state.js reports changes made without an input event (switches, chips).
  function markRoot(root) {
    if (root && root.isConnected && !root.closest(SKIP)) dirty.add(root);
  }

  // --- the pop-up ---------------------------------------------------------------------------
  // A chat reply (or private note) that isn't sent gets its own words.
  const REPLY_WORDS = {
    reply: ['Discard your reply?', "Your reply hasn't been sent. If you leave now, it will be lost."],
    note: ['Discard your note?', "Your note hasn't been added to the chat. If you leave now, it will be lost."],
    both: ['Discard your reply and note?', "Your reply and note haven't been sent. If you leave now, they will be lost."],
  };
  function wordsFor(roots) {
    const kinds = new Set();
    for (const r of roots) {
      const box = r.closest && r.closest('.lx-composer');
      if (!box) return null; // a form is edited too: the usual words
      const tab = r.closest('.lx-ctab[data-mode]'); // the dot on the tab holding a hidden draft
      kinds.add(tab ? tab.dataset.mode : (box.classList.contains('lx-composer-note') ? 'note' : 'reply'));
    }
    if (!kinds.size) return null;
    const [title, text] = REPLY_WORDS[kinds.size > 1 ? 'both' : (kinds.has('note') ? 'note' : 'reply')];
    return { title, text, leave: 'Discard', keep: 'Keep writing' };
  }

  // `copy` changes the wording (title, text, leave, keep), can name an `icon` to use in place of the
  // "!", and adds a close button in the corner. With it, the answer is true for the leave
  // button, 'keep' for the keep button and false when the pop-up is just dismissed. Without it the
  // words follow what is edited, and the answer is true (leave) or false (keep editing).
  // For a choice where the leave button loses nothing ("Save as new enquiry"), `tone: 'neutral'`
  // draws it as the main button, not in red, with the keep button as a plain one; and
  // `focus: 'leave'` starts the keyboard on the leave button (else on the keep button).
  function ask(copy) {
    return show(copy || wordsFor(dirtyRoots()), Boolean(copy));
  }
  // The pop-up about these edits.
  const askAbout = (roots) => show(wordsFor(roots), false);

  function show(words, custom) {
    if (asking) return asking;
    asking = new Promise((resolve) => {
      const prevFocus = document.activeElement;
      const wrap = document.createElement('div');
      wrap.className = 'unsaved-layer';
      wrap.innerHTML = `
        <div class="unsaved-card" role="alertdialog" aria-modal="true" aria-labelledby="unsavedTitle" aria-describedby="unsavedText">
          <div class="unsaved-icon" aria-hidden="true">!</div>
          <h3 id="unsavedTitle">Leave without saving?</h3>
          <p id="unsavedText">You have changes that aren't saved yet. If you leave now, they'll be lost.</p>
          <div class="unsaved-actions">
            <button type="button" class="unsaved-leave" data-leave>Leave</button>
            <button type="button" class="unsaved-keep" data-keep>Keep editing</button>
          </div>
        </div>`;
      document.body.appendChild(wrap);
      if (words) {
        wrap.querySelector('h3').textContent = words.title;
        wrap.querySelector('p').textContent = words.text;
        wrap.querySelector('[data-leave]').textContent = words.leave;
        wrap.querySelector('[data-keep]').textContent = words.keep;
      }
      if (custom && words.tone === 'neutral') { // its look is in theme.css
        wrap.querySelectorAll('[data-leave], [data-keep]').forEach((b) => b.classList.add('is-neutral'));
      }
      if (custom) {
        const svg = window.LeadProIcon || (() => '');
        if (words.icon) {
          const badge = wrap.querySelector('.unsaved-icon');
          badge.classList.add('is-danger');
          badge.innerHTML = svg(words.icon);
        }
        const x = document.createElement('button');
        x.type = 'button';
        x.className = 'unsaved-x';
        x.dataset.close = '';
        x.setAttribute('aria-label', 'Close');
        x.innerHTML = svg('x');
        wrap.querySelector('.unsaved-card').appendChild(x);
      }
      requestAnimationFrame(() => wrap.classList.add('open'));
      wrap.querySelector(custom && words.focus === 'leave' ? '[data-leave]' : '[data-keep]').focus();
      const done = (leave) => {
        document.removeEventListener('keydown', onKey, true);
        wrap.remove();
        asking = null;
        if (!leave && prevFocus && prevFocus.isConnected && prevFocus.focus) prevFocus.focus();
        resolve(leave);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); done(false); }
        if (e.key === 'Tab') { // keep focus inside the pop-up
          const btns = [...wrap.querySelectorAll('button')];
          const i = btns.indexOf(document.activeElement);
          e.preventDefault();
          btns[(i + (e.shiftKey ? btns.length - 1 : 1)) % btns.length].focus();
        }
      };
      document.addEventListener('keydown', onKey, true);
      wrap.addEventListener('click', (e) => {
        if (e.target.closest('[data-leave]')) done(true);
        else if (e.target.closest('[data-keep]')) done(custom ? 'keep' : false);
        else if (e.target === wrap || e.target.closest('[data-close]')) done(false);
      });
    });
    return asking;
  }

  // Run `action` now if nothing is edited, otherwise after the user chooses to leave.
  async function guard(action) {
    if (!dirtyRoots().length) { action(); return true; }
    if (!(await ask())) return false;
    clear();
    action();
    return true;
  }

  // --- clicks that leave the current edit ------------------------------------------------------
  // Navigation: only when something is edited somewhere on the page. (A sidebar group's own
  // toggle only folds the group.)
  // (The app's Sign out asks its own question, which says when something isn't saved.)
  const NAV = '.side-link:not(.side-group-toggle), .pwa-nav-btn, .pwa-bell, .notif-item, #adminLogoutBtn, .lx-item, #lxBack, [data-guard-nav]';
  // Closing a container: only when the edit is inside that container.
  const CLOSERS = [
    { close: '#modalCloseBtn', box: '#modalBackdrop', backdrop: '#modalBackdrop' },
    { close: '#drawerCloseBtn', box: '#drawerBackdrop', backdrop: '#drawerBackdrop' },
    { close: '#spDetailModalClose, [data-crumb-root]', box: '#spDetailModalBackdrop', backdrop: '#spDetailModalBackdrop' },
    { close: '.docs-overlay [data-act="close"]', box: '.docs-overlay', backdrop: '.docs-overlay' },
    // Cancel buttons that throw a form's changes away: the edit must be in the same form.
    { close: '[data-guard-close]', box: 'form, .docs-sheet, #modalBackdrop, #drawerBackdrop, #spDetailModalBackdrop', backdrop: null },
  ];

  const editedIn = (box) => dirtyRoots().filter((r) => box.contains(r));

  // The page already on screen: its own item in the admin sidebar or in the Settings / Templates
  // menu leaves nothing behind. A chat's reply is the exception: the Conversations item goes back
  // from the open chat to the list.
  function onThisPage(nav) {
    if (!nav.matches('.side-link[data-view], [data-subnav-view]') || nav.getAttribute('aria-current') !== 'page') return false;
    return !dirtyRoots().some((r) => r.closest('.lx-composer'));
  }

  // The inbox shows this chat now (open and drawn, not still loading).
  function chatOnScreen(id) {
    const inbox = window.LiscoInbox;
    if (!inbox || inbox.current == null || !/^\d+$/.test(String(id || '')) || Number(id) !== Number(inbox.current)) return false;
    if (typeof inbox.showing === 'function') return inbox.showing(Number(id));
    const head = document.querySelector('.lx-thread-head');
    return Boolean(head && shown(head));
  }

  // The element to click again after "Leave". A list drawn again meanwhile (the notifications
  // refresh themselves) has a new copy of it.
  function liveCopy(el) {
    if (el.isConnected) return el;
    if (el.id) return document.getElementById(el.id);
    const attrs = Array.from(el.attributes).filter((a) => a.name.startsWith('data-') && a.name !== 'data-save-title');
    if (!attrs.length) return null;
    const esc = (v) => (window.CSS && CSS.escape ? CSS.escape(v) : String(v).replace(/["\\]/g, '\\$&'));
    return document.querySelector(el.tagName.toLowerCase() + attrs.map((a) => `[${a.name}="${esc(a.value)}"]`).join(''));
  }

  function replay(el) {
    const target = liveCopy(el);
    if (!target) return;
    bypass = true;
    try { target.click(); } finally { bypass = false; }
  }

  document.addEventListener('click', (e) => {
    if (bypass || !e.isTrusted || !dirty.size) return;
    const t = e.target;
    for (const c of CLOSERS) {
      const closeBtn = t.closest && t.closest(c.close);
      const onBackdrop = Boolean(c.backdrop && t.matches && t.matches(c.backdrop));
      if (!closeBtn && !onBackdrop) continue;
      const box = closeBtn ? closeBtn.closest(c.box) : t;
      const roots = box ? editedIn(box) : [];
      if (!roots.length) return;
      e.preventDefault(); e.stopImmediatePropagation();
      const target = closeBtn || t;
      askAbout(roots).then((leave) => { if (leave) { roots.forEach((r) => dirty.delete(r)); replay(target); } });
      return;
    }
    const nav = t.closest && t.closest(NAV);
    if (!nav || !dirtyRoots().length) return;
    // Typing a reply and clicking the chat it belongs to is not leaving.
    if (nav.matches('.lx-item') && nav.classList.contains('active')) return;
    // Nor is a notification about the chat on screen: that chat stays open with the reply in it
    // (as long as that reply is all that is edited).
    if (nav.matches('.notif-item[data-conv]') && chatOnScreen(nav.dataset.conv)
      && dirtyRoots().every((r) => r.closest('.lx-thread'))) return;
    if (onThisPage(nav)) {
      // Nothing to ask, and the page is not opened again over the typing. On a narrow screen the
      // sidebar lying over the page closes, as after any choice in it.
      e.preventDefault(); e.stopImmediatePropagation();
      const overlay = document.querySelector('#adminSidebar.open') && document.getElementById('sidebarOverlay');
      if (overlay) replay(overlay);
      return;
    }
    e.preventDefault(); e.stopImmediatePropagation();
    ask().then((leave) => { if (leave) { clear(); replay(nav); } });
  }, true);

  // A field with its own list open (a search box showing results, an open dropdown) uses Esc to close
  // that list; the pop-up it sits in stays open, so there is nothing to ask.
  function closesOwnList(t) {
    if (!t || !t.matches) return false;
    if (t.closest('.lx-dd')) return true; // the search box of an open dropdown list
    return t.matches('input, select, textarea, [role="combobox"]') && t.getAttribute('aria-expanded') === 'true';
  }

  // Esc closes the top pop-up / drawer / composer: ask first if the edit is in it.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || asking || !dirty.size || e.defaultPrevented) return;
    if (closesOwnList(e.target)) return;
    if (document.querySelector(LAYERS_ABOVE)) return;
    const open = [
      ['.docs-overlay', '.docs-overlay [data-act="close"]'],
      ['#modalBackdrop.open', '#modalCloseBtn'],
      ['#spDetailModalBackdrop.open', '#spDetailModalClose'],
      ['#drawerBackdrop.open', '#drawerCloseBtn'],
    ];
    for (const [boxSel, closeSel] of open) {
      const boxes = document.querySelectorAll(boxSel);
      const box = boxes[boxes.length - 1];
      if (!box) continue;
      const roots = editedIn(box);
      if (!roots.length) return;
      e.preventDefault(); e.stopImmediatePropagation();
      // The profile menu or the notifications, opened over the page, close first: this Esc is theirs.
      const menu = document.querySelector('.tb-pop:not(.hidden), .pwa-pop:not(.hidden)');
      const toggle = menu && menu.id && document.querySelector(`[aria-controls="${menu.id}"]`);
      if (toggle) {
        replay(toggle);
        toggle.focus();
        return;
      }
      const btn = box.querySelector(closeSel.replace(/^\.docs-overlay /, '')) || document.querySelector(closeSel);
      askAbout(roots).then((leave) => { if (leave && btn) { roots.forEach((r) => dirty.delete(r)); replay(btn); } });
      return;
    }
  }, true);

  // --- Back / Forward ----------------------------------------------------------------------------
  let lastUrl = window.location.href;
  for (const fn of ['pushState', 'replaceState']) {
    const orig = window.history[fn];
    window.history[fn] = function (...args) {
      const r = orig.apply(this, args);
      lastUrl = window.location.href;
      return r;
    };
  }
  // Registered before the pages' own handlers, so it can hold the route change back.
  window.addEventListener('popstate', (e) => {
    if (bypass) { lastUrl = window.location.href; return; }
    if (!dirtyRoots().length) { lastUrl = window.location.href; return; }
    e.stopImmediatePropagation();
    const wanted = window.location.href;
    window.history.pushState(null, '', lastUrl); // stay on the page being edited
    ask().then((leave) => {
      if (!leave) return;
      clear();
      window.history.replaceState(null, '', wanted);
      bypass = true;
      try { window.dispatchEvent(new PopStateEvent('popstate')); } finally { bypass = false; }
    });
  });

  // --- Refresh / close tab: the browser's own warning ------------------------------------------
  window.addEventListener('beforeunload', (e) => {
    if (!dirtyRoots().length) return;
    e.preventDefault();
    e.returnValue = '';
  });

  window.LiscoUnsaved = {
    // Something is edited (inside `el`, when given).
    isDirty: (el) => dirtyRoots().some((r) => !el || el === r || el.contains(r) || r.contains(el)),
    clear,
    guard,
    ask,
    mark: markRoot,
  };
})();
