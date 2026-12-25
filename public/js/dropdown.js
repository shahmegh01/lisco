// Styled open list for every single-choice <select>, in the admin and the stall app.
// The <select> stays the real control: its value, change events and closed look are unchanged,
// so page code and tests keep using it as before. Only the list that opens is drawn here.
// In the admin, touch screens keep the phone's own picker. The salesperson app draws its list on phones
// too, right under the box it belongs to.
(function () {
  'use strict';
  if (window.LiscoDropdown) return;

  const fine = window.matchMedia ? window.matchMedia('(pointer: fine)') : { matches: true };
  const onPhones = () => document.body.classList.contains('pwa-body');
  const SEARCH_FROM = 9; // show a search box when a list has this many options or more
  const CHECK = '<svg class="lx-dd-check" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

  let cur = null; // { select, box, list, search, items, active }

  function eligible(sel) {
    return sel && sel.tagName === 'SELECT' && !sel.multiple && !(sel.size > 1)
      && !sel.disabled && !sel.hasAttribute('data-native') && (fine.matches || onPhones());
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // Phone app: a list opened by a finger adds a step to the browser history, so the phone's Back
  // closes the list and stays on the screen. Closing it any other way takes that step out again.
  let step = null; // the history step the open list added
  let skipPops = 0; // the popstate that taking it out again causes
  let skipUntil = 0;
  function addStep() {
    if (step && window.history.state && window.history.state.lxDd === step) return; // another list: same step
    step = `dd${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    try {
      window.history.pushState(Object.assign({}, window.history.state, { lxDd: step }), '', window.location.href);
    } catch { step = null; }
  }
  function dropStep() {
    const s = step;
    step = null;
    if (!s || !window.history.state || window.history.state.lxDd !== s) return;
    skipPops += 1;
    skipUntil = Date.now() + 1500;
    window.history.back();
  }

  // `touch`: opened by a finger. Focus is left alone then, because focusing a <select> makes iPhones
  // open their own picker as well, and focusing the search box brings up the keyboard.
  function open(sel, touch = false) {
    close(true);
    if (touch && onPhones()) addStep(); else dropStep();
    const box = document.createElement('div');
    box.className = 'lx-dd';
    box.setAttribute('role', 'listbox');
    const label = sel.getAttribute('aria-label') || (sel.labels && sel.labels[0] && sel.labels[0].textContent.trim()) || '';
    if (label) box.setAttribute('aria-label', label);
    const count = sel.options.length;
    box.innerHTML = `${count >= SEARCH_FROM ? '<div class="lx-dd-search"><input type="text" placeholder="Search…" aria-label="Search options" autocomplete="off" spellcheck="false" /></div>' : ''}<div class="lx-dd-list"></div>`;
    document.body.appendChild(box);
    cur = { select: sel, touch, box, list: box.querySelector('.lx-dd-list'), search: box.querySelector('.lx-dd-search input'), items: [], active: -1 };
    sel.classList.add('lx-dd-open');
    sel.setAttribute('aria-expanded', 'true');
    render('');
    position();
    const selIdx = cur.items.findIndex((it) => it.opt.selected);
    setActive(selIdx >= 0 ? selIdx : firstEnabled(), true);
    if (cur.search && !touch) cur.search.focus({ preventScroll: true });
    box.addEventListener('mousedown', (e) => { if (e.target !== cur.search) e.preventDefault(); });
    box.addEventListener('click', (e) => {
      const el = e.target.closest('.lx-dd-opt');
      if (!el || el.classList.contains('is-disabled')) return;
      choose(Number(el.dataset.i));
    });
    box.addEventListener('mousemove', (e) => {
      const el = e.target.closest('.lx-dd-opt');
      if (el && !el.classList.contains('is-disabled')) setActive(Number(el.dataset.i), false);
    });
    if (cur.search) {
      cur.search.addEventListener('input', () => { render(cur.search.value); setActive(firstEnabled(), true); });
      cur.search.addEventListener('keydown', onKey);
    }
  }

  function render(query) {
    const q = query.trim().toLowerCase();
    const { select, list } = cur;
    const items = [];
    let html = '';
    let lastGroup = null;
    Array.from(select.options).forEach((opt) => {
      if (opt.hidden) return;
      const text = opt.textContent.trim();
      if (q && !text.toLowerCase().includes(q)) return;
      const group = opt.parentElement && opt.parentElement.tagName === 'OPTGROUP' ? opt.parentElement : null;
      if (group && group !== lastGroup) html += `<div class="lx-dd-group">${esc(group.label)}</div>`;
      lastGroup = group;
      const i = items.length;
      items.push({ opt });
      const cls = ['lx-dd-opt'];
      if (opt.selected) cls.push('is-selected');
      if (opt.disabled || (group && group.disabled)) cls.push('is-disabled');
      if (opt.value === '' && i === 0) cls.push('is-placeholder');
      if (group) cls.push('lx-dd-in-group');
      html += `<div class="${cls.join(' ')}" role="option" data-i="${i}" aria-selected="${opt.selected}"${opt.disabled ? ' aria-disabled="true"' : ''} title="${esc(text)}">${CHECK}<span class="lx-dd-opt-text">${esc(text) || '&nbsp;'}</span></div>`;
    });
    list.innerHTML = html || '<div class="lx-dd-empty">No matches</div>';
    cur.items = items;
    cur.active = -1;
  }

  function position() {
    if (!cur) return;
    const r = cur.select.getBoundingClientRect();
    const box = cur.box;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    box.style.minWidth = `${Math.max(160, Math.round(r.width))}px`;
    // On phones a wide box gets a list of exactly its own width; a small one lines up with its edge.
    const edge = onPhones() ? 16 : 8;
    box.style.width = onPhones() && r.width >= 240 ? `${r.width}px` : '';
    const below = vh - r.bottom - 8;
    const above = r.top - 8;
    const up = below < 220 && above > below;
    const room = Math.max(120, Math.min(340, (up ? above : below) - 6));
    cur.list.style.maxHeight = `${room - (cur.search ? 50 : 0)}px`;
    box.classList.toggle('lx-dd-up', up);
    const w = box.offsetWidth;
    const gap = onPhones() ? 8 : 4;
    const side = Math.min(edge, r.left); // a box nearer the screen edge than usual keeps its list in line
    const left = onPhones() && r.left + w > vw - edge ? r.right - w : r.left;
    box.style.left = `${Math.max(side, Math.min(left, vw - w - side))}px`;
    if (up) { box.style.top = ''; box.style.bottom = `${vh - r.top + gap}px`; } else { box.style.bottom = ''; box.style.top = `${r.bottom + gap}px`; }
  }

  function firstEnabled() {
    return cur.items.findIndex((it) => !it.opt.disabled);
  }

  function setActive(i, scroll) {
    if (!cur) return;
    const els = cur.list.querySelectorAll('.lx-dd-opt');
    els.forEach((el) => el.classList.toggle('is-active', Number(el.dataset.i) === i));
    cur.active = i;
    if (scroll && i >= 0 && els[i]) {
      const el = els[i];
      const top = el.offsetTop - cur.list.offsetTop;
      if (top < cur.list.scrollTop) cur.list.scrollTop = top - 4;
      else if (top + el.offsetHeight > cur.list.scrollTop + cur.list.clientHeight) cur.list.scrollTop = top + el.offsetHeight - cur.list.clientHeight + 4;
    }
  }

  function move(step) {
    const n = cur.items.length;
    if (!n) return;
    let i = cur.active;
    for (let k = 0; k < n; k += 1) {
      i = (i + step + n) % n;
      if (!cur.items[i].opt.disabled) break;
    }
    setActive(i, true);
  }

  function choose(i) {
    const it = cur && cur.items[i];
    if (!it || it.opt.disabled) return;
    const sel = cur.select;
    const { touch } = cur;
    const changed = sel.value !== it.opt.value || !it.opt.selected;
    it.opt.selected = true;
    close();
    if (!touch) sel.focus({ preventScroll: true });
    if (changed) {
      sel.dispatchEvent(new Event('input', { bubbles: true }));
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }

  // `keep` (true): the list's history step stays, because Back already took it or another list opens.
  function close(keep) {
    if (cur) {
      cur.select.classList.remove('lx-dd-open');
      cur.select.setAttribute('aria-expanded', 'false');
      cur.box.remove();
      cur = null;
    }
    if (keep !== true) dropStep();
  }

  function onKey(e) {
    if (!cur) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    else if (e.key === 'Home') { e.preventDefault(); setActive(firstEnabled(), true); }
    else if (e.key === 'End') { e.preventDefault(); setActive(cur.items.length - 1, true); move(0); }
    else if (e.key === 'Enter' || (e.key === ' ' && !cur.search)) { e.preventDefault(); if (cur.active >= 0) choose(cur.active); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); const s = cur.select; close(); s.focus({ preventScroll: true }); }
    else if (e.key === 'Tab') { close(); }
    else if (!cur.search && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Type-ahead on short lists: jump to the next option starting with that letter.
      const ch = e.key.toLowerCase();
      const n = cur.items.length;
      for (let k = 1; k <= n; k += 1) {
        const i = (cur.active + k) % n;
        if (!cur.items[i].opt.disabled && cur.items[i].opt.textContent.trim().toLowerCase().startsWith(ch)) { setActive(i, true); break; }
      }
    }
  }

  // Delegated, so selects added later (modals, drawers, tables) are covered too.
  document.addEventListener('mousedown', (e) => {
    const sel = e.target.closest && e.target.closest('select');
    if (cur && !cur.box.contains(e.target) && sel !== cur.select) close();
    if (!eligible(sel) || e.button !== 0) return;
    e.preventDefault();
    if (cur && cur.select === sel) { close(); return; }
    sel.focus({ preventScroll: true });
    open(sel);
  }, true);

  // Fingers: act on a tap, not on a swipe that starts on the box. Cancelling the touch keeps the
  // phone's own picker away, and a tap outside only closes the list instead of pressing what is under it.
  let tapFrom = null;
  document.addEventListener('touchstart', (e) => {
    tapFrom = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
  }, { capture: true, passive: true });
  document.addEventListener('touchend', (e) => {
    const from = tapFrom;
    tapFrom = null;
    const at = e.changedTouches[0];
    if (!from || !at || Math.hypot(at.clientX - from.x, at.clientY - from.y) > 10) return;
    if (!onPhones() || (cur && cur.box.contains(e.target))) return;
    const label = e.target.closest && e.target.closest('label');
    const sel = (e.target.closest && e.target.closest('select')) || (label && label.control);
    const was = cur && cur.select;
    const next = eligible(sel) && sel !== was;
    if (was) { e.preventDefault(); close(next); } // a tap on another box keeps the history step for its list
    if (!next) return;
    e.preventDefault();
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    open(sel, true);
  }, { capture: true, passive: false });

  // Esc closes an open list, and only the list: not the pop-up it sits in, and without asking about
  // unsaved changes. Caught on window, before anything else, because a list opened by a tap has no
  // focus anywhere.
  window.addEventListener('keydown', (e) => {
    if (!cur || e.key !== 'Escape') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const { select, touch } = cur;
    close();
    if (!touch) select.focus({ preventScroll: true });
  }, true);

  document.addEventListener('keydown', (e) => {
    if (cur && document.activeElement === cur.select) { onKey(e); return; }
    const sel = e.target;
    if (!eligible(sel)) return;
    if (e.key === ' ' || e.key === 'Enter' || (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp'))) {
      e.preventDefault();
      open(sel);
    }
  }, true);

  // The phone keyboard and the address bar resize and nudge the page: follow the box then, don't close.
  let lastWidth = window.innerWidth;
  const typing = () => Boolean(cur && cur.touch && cur.search && document.activeElement === cur.search);
  window.addEventListener('resize', () => {
    const turned = window.innerWidth !== lastWidth;
    lastWidth = window.innerWidth;
    if (cur && cur.touch && !turned) position(); else close();
  });
  document.addEventListener('scroll', (e) => {
    if (!cur || cur.box.contains(e.target)) return;
    if (typing()) position(); else close();
  }, true);
  // Caught first (capture), so the page's own Back handling never sees the list's step.
  window.addEventListener('popstate', (e) => {
    if (skipPops > 0 && Date.now() < skipUntil) { skipPops -= 1; e.stopImmediatePropagation(); return; }
    skipPops = 0;
    if (cur && step) { step = null; e.stopImmediatePropagation(); close(true); return; } // Back closed the list
    if (e.state && e.state.lxDd) { e.stopImmediatePropagation(); window.history.back(); return; } // a step left behind
    close();
  }, true);
  window.addEventListener('blur', close);

  window.LiscoDropdown = { close, get openSelect() { return cur ? cur.select : null; } };
}());
