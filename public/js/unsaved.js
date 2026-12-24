// Unsaved-changes guard, shared by the admin and the salesperson app.
//
// Typing in a form (or in a reply box) marks it as edited. While something is edited:
//  - sidebar / bottom-bar navigation, sign out, opening another chat, closing a pop-up, drawer
//    or quotation, Esc, and the browser's Back / Forward buttons ask "Keep editing or leave?";
//  - refreshing or closing the tab shows the browser's own "Leave site?" warning (browsers don't
//    allow a custom pop-up there).
// Saving a form (its submit) or closing the thing that holds it ends the edit.
(function () {
  const dirty = new Set();
  let bypass = false;
  let asking = null;

  // Typing here never counts as an edit: sign-in, password reset and search/filter controls.
  const SKIP = '#adminLoginForm, #loginForm, #forcePwForm, [data-no-guard], .lx-fpop-layer, .lx-list-head, .filter-bar, .filter-card, .lx-dd';
  // Where an edit lives: a form, the inbox reply box, the quotation composer.
  const ROOTS = '.lx-composer, .docs-sheet, form, [data-guard], [data-save-root]';

  function rootFor(el) {
    if (!el || !el.closest || el.closest(SKIP)) return null;
    if (el.type === 'search') return null;
    return el.closest(ROOTS);
  }

  function visible(el) {
    return el.isConnected && el.getClientRects().length > 0;
  }

  function stillDirty(root) {
    if (!visible(root)) return false;
    // A reply box only counts while it has text in it (sending clears it).
    if (root.matches('.lx-composer')) {
      const t = root.querySelector('textarea');
      return Boolean(t && t.value.trim());
    }
    // Forms watched by save-state.js know when their values are back to how they started.
    const s = window.LiscoSaveState ? window.LiscoSaveState.changed(root) : null;
    if (s === false) return false;
    return true;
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
  document.addEventListener('submit', (e) => {
    for (const r of Array.from(dirty)) if (r === e.target || e.target.contains(r)) dirty.delete(r);
  }, true);

  function clear() { dirty.clear(); }

  // save-state.js reports changes made without an input event (switches, chips).
  function markRoot(root) {
    if (root && root.isConnected && !root.closest(SKIP)) dirty.add(root);
  }

  // --- the pop-up ---------------------------------------------------------------------------
  // `copy` changes the wording (title, text, leave, keep), can name an `icon` to use in place of the
  // "!", and adds a close button in the corner. With it, the answer is true for the leave
  // button, 'keep' for the keep button and false when the pop-up is just dismissed.
  function ask(copy) {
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
      if (copy) {
        wrap.querySelector('h3').textContent = copy.title;
        wrap.querySelector('p').textContent = copy.text;
        wrap.querySelector('[data-leave]').textContent = copy.leave;
        wrap.querySelector('[data-keep]').textContent = copy.keep;
        const svg = window.LeadProIcon || (() => '');
        if (copy.icon) {
          const badge = wrap.querySelector('.unsaved-icon');
          badge.classList.add('is-danger');
          badge.innerHTML = svg(copy.icon);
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
      const keepBtn = wrap.querySelector('[data-keep]');
      keepBtn.focus();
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
        else if (e.target.closest('[data-keep]')) done(copy ? 'keep' : false);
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
  // Navigation: only when something is edited somewhere on the page.
  const NAV = '.side-link, .pwa-nav-btn, .pwa-bell, #adminLogoutBtn, #logoutBtn, .lx-item, #lxBack, [data-guard-nav]';
  // Closing a container: only when the edit is inside that container.
  const CLOSERS = [
    { close: '#modalCloseBtn', box: '#modalBackdrop', backdrop: '#modalBackdrop' },
    { close: '#drawerCloseBtn', box: '#drawerBackdrop', backdrop: '#drawerBackdrop' },
    { close: '#spDetailModalClose, [data-crumb-root]', box: '#spDetailModalBackdrop', backdrop: '#spDetailModalBackdrop' },
    { close: '.docs-overlay [data-act="close"]', box: '.docs-overlay', backdrop: '.docs-overlay' },
    // Cancel buttons that throw a form's changes away: the edit must be in the same form.
    { close: '[data-guard-close]', box: 'form, .docs-sheet, #modalBackdrop, #drawerBackdrop, #spDetailModalBackdrop', backdrop: null },
  ];

  function editedInside(box) {
    return dirtyRoots().some((r) => box.contains(r));
  }

  function replay(el) {
    bypass = true;
    try { el.click(); } finally { bypass = false; }
  }

  document.addEventListener('click', (e) => {
    if (bypass || !e.isTrusted || !dirty.size) return;
    const t = e.target;
    for (const c of CLOSERS) {
      const closeBtn = t.closest && t.closest(c.close);
      const onBackdrop = Boolean(c.backdrop && t.matches && t.matches(c.backdrop));
      if (!closeBtn && !onBackdrop) continue;
      const box = closeBtn ? closeBtn.closest(c.box) : t;
      if (!box || !editedInside(box)) return;
      e.preventDefault(); e.stopImmediatePropagation();
      const target = closeBtn || t;
      ask().then((leave) => { if (leave) { clear(); replay(target); } });
      return;
    }
    const nav = t.closest && t.closest(NAV);
    if (!nav || !dirtyRoots().length) return;
    // Typing a reply and clicking the chat it belongs to is not leaving.
    if (nav.matches('.lx-item') && nav.classList.contains('active')) return;
    e.preventDefault(); e.stopImmediatePropagation();
    ask().then((leave) => { if (leave) { clear(); replay(nav); } });
  }, true);

  // Esc closes the top pop-up / drawer / composer: ask first if the edit is in it.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || asking || !dirty.size) return;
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
      if (!editedInside(box)) return;
      const btn = box.querySelector(closeSel.replace(/^\.docs-overlay /, '')) || document.querySelector(closeSel);
      e.preventDefault(); e.stopImmediatePropagation();
      ask().then((leave) => { if (leave && btn) { clear(); replay(btn); } });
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

  window.LiscoUnsaved = { isDirty: () => dirtyRoots().length > 0, clear, guard, ask, mark: markRoot };
})();
