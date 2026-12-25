// Save buttons stay off until something is changed. Shared by the admin and the salesperson app.
//
// Every form with a submit button, and every pop-up (.docs-sheet) or [data-save-root] block with a
// [data-act="save"] / [data-save-btn] button, is watched. Its save buttons are disabled while the
// fields hold the values they had when the person started working in it, and turn on as soon as
// something differs. Putting a value back the way it was turns them off again.
//
// The starting values are read at the person's first touch (pointer, key, typing or paste) inside
// the form, so values the page fills in after loading count as the start, not as a change.
// Pages call LiscoSaveState.reset(form) after they save a form that stays open, or after they fill
// it again. A pop-up that opens with new data that should be savable as it is (a copied design, a
// payment filled in with the amount due) carries data-save-ready. A form the page draws again after
// each change the person makes (product lines added or removed) says through
// LiscoSaveState.ready(form, differs) whether it now differs from the start; that counts as an edit.
//
// [data-save-status] inside the form shows "Unsaved changes" while something differs.
//
// Opt out: data-save-free on a form, pop-up or button (for example the quotation editor, whose
// buttons also download and send).
(function () {
  'use strict';
  if (window.LiscoSaveState) return;

  const ROOT_SEL = 'form, .docs-sheet, [data-save-root]';
  const SKIP = '#adminLoginForm, #loginForm, #forcePwForm, [data-save-free], .lx-composer, .lx-fpop-layer, .lx-list-head, .filter-bar, .filter-card, .lx-dd';
  const FIELD_SEL = 'input, select, textarea, [aria-checked], [aria-pressed], [data-save-track], [data-save-value]';
  const UNCHANGED_TITLE = 'Nothing has changed yet';

  const base = new WeakMap();      // root -> snapshot string of its starting values
  const expected = new WeakMap();  // button -> the disabled value this script last set
  const busy = new WeakSet();      // buttons the page itself disabled (a save is running)
  const byPage = new WeakSet();    // roots the page marked as changed by the person, through ready()

  const owner = (el) => (el && el.closest ? el.closest(ROOT_SEL) : null);

  function saveButtons(root) {
    const sel = root.tagName === 'FORM'
      ? 'button[type="submit"], input[type="submit"], [data-save-btn]'
      : '[data-act="save"], [data-save-btn]';
    return Array.from(root.querySelectorAll(sel)).filter((b) => owner(b) === root && !b.closest('[data-save-free]'));
  }

  function isRoot(el) {
    return Boolean(el && el.matches && el.matches(ROOT_SEL) && !el.closest(SKIP) && saveButtons(el).length);
  }

  function rootOf(el) {
    const r = owner(el);
    return r && isRoot(r) ? r : null;
  }

  function value(el) {
    const tag = el.tagName;
    if (tag === 'INPUT') {
      const t = el.type;
      if (t === 'checkbox' || t === 'radio') return el.checked ? '1' : '0';
      if (t === 'file') return Array.from(el.files || []).map((f) => `${f.name}:${f.size}`).join('|');
      if (/^(button|submit|reset|search|image)$/.test(t)) return null;
      return el.value;
    }
    if (tag === 'SELECT') return el.multiple ? Array.from(el.selectedOptions).map((o) => o.value).join('|') : el.value;
    if (tag === 'TEXTAREA') return el.value;
    if (el.hasAttribute('data-save-value')) return el.getAttribute('data-save-value');
    if (el.hasAttribute('aria-checked')) return el.getAttribute('aria-checked');
    if (el.hasAttribute('aria-pressed')) return el.getAttribute('aria-pressed');
    if (el.hasAttribute('data-save-track')) return el.classList.contains('active') ? '1' : '0';
    return null;
  }

  // The value a field had in the page's HTML, before any typing.
  function htmlValue(el) {
    const tag = el.tagName;
    if (tag === 'INPUT') {
      if (el.type === 'checkbox' || el.type === 'radio') return el.defaultChecked ? '1' : '0';
      if (el.type === 'file') return '';
      return el.defaultValue;
    }
    if (tag === 'TEXTAREA') return el.defaultValue;
    if (tag === 'SELECT') {
      const opts = Array.from(el.options);
      const picked = opts.filter((o) => o.defaultSelected);
      if (el.multiple) return picked.map((o) => o.value).join('|');
      return (picked[0] || opts[0] || { value: '' }).value;
    }
    return value(el);
  }

  // `before`: read this field as it was in the HTML (it has just been changed).
  function snapshot(root, before) {
    const out = [];
    root.querySelectorAll(FIELD_SEL).forEach((el) => {
      if (owner(el) !== root || el.closest('[data-save-ignore]')) return;
      const v = el === before ? htmlValue(el) : value(el);
      if (v !== null) out.push(v);
    });
    return JSON.stringify(out);
  }

  function changed(root) {
    if (!root || !isRoot(root)) return null;
    if (root.hasAttribute('data-save-ready')) return true;
    return edited(root);
  }

  // Whether the person changed something here. A pop-up that opens ready to save (data-save-ready)
  // can be saved as it is, but closing it untouched throws nothing away.
  function edited(root) {
    if (!root || !isRoot(root)) return null;
    if (byPage.has(root) && root.hasAttribute('data-save-ready')) return true; // drawn again after a change
    if (!base.has(root)) return false; // not touched yet
    return base.get(root) !== snapshot(root);
  }

  function setDisabled(btn, on) {
    if (btn.disabled !== on) btn.disabled = on;
    expected.set(btn, on);
    if (on) {
      if (!btn.title) { btn.title = UNCHANGED_TITLE; btn.dataset.saveTitle = '1'; }
    } else if (btn.dataset.saveTitle) {
      btn.removeAttribute('title');
      delete btn.dataset.saveTitle;
    }
  }

  function apply(root) {
    if (!root || !isRoot(root)) return;
    const ch = Boolean(changed(root));
    saveButtons(root).forEach((b) => { if (!busy.has(b)) setDisabled(b, !ch); });
    if (root.classList.contains('is-changed') !== ch) root.classList.toggle('is-changed', ch);
    root.querySelectorAll('[data-save-status]').forEach((el) => {
      if (owner(el) === root) el.textContent = ch ? (el.dataset.saveStatus || 'Unsaved changes') : '';
    });
    if (root._saveStateLast !== ch) {
      root._saveStateLast = ch;
      root.dispatchEvent(new CustomEvent('lisco:savestate', { detail: { changed: ch } }));
    }
    if (ch && edited(root) && window.LiscoUnsaved && window.LiscoUnsaved.mark) window.LiscoUnsaved.mark(root);
  }

  // The person is about to work in this form: remember how it looks now.
  function start(e) {
    const r = rootOf(e.target);
    if (r && !base.has(r)) base.set(r, snapshot(r));
  }
  ['pointerdown', 'keydown', 'beforeinput', 'paste', 'drop'].forEach((t) => document.addEventListener(t, start, true));

  let queued = new Set();
  let timer = 0;
  function later(root) {
    if (!root) return;
    queued.add(root);
    if (!timer) {
      timer = setTimeout(() => {
        timer = 0;
        const list = queued;
        queued = new Set();
        list.forEach(apply);
      }, 0);
    }
  }

  const onEdit = (e) => {
    const r = rootOf(e.target);
    if (!r) return;
    // A change with no touch before it (a picked list item, autofill): the starting value of that
    // field is the one in the page's HTML.
    if (!base.has(r)) base.set(r, snapshot(r, e.target));
    apply(r);
  };
  document.addEventListener('input', onEdit, true);
  document.addEventListener('change', onEdit, true);
  // Buttons that change a value without an input event (switches, chips, "add row", "insert field").
  document.addEventListener('click', (e) => later(rootOf(e.target)), true);

  function scan(node) {
    if (!(node instanceof Element)) return;
    if (node.matches(ROOT_SEL)) later(node);
    node.querySelectorAll(ROOT_SEL).forEach(later);
    const r = owner(node.parentElement);
    if (r) later(r); // rows added inside a form
  }

  const mo = new MutationObserver((records) => {
    for (const m of records) {
      if (m.type === 'childList') {
        m.addedNodes.forEach(scan);
        if (m.removedNodes.length) later(owner(m.target));
      } else if (m.type === 'attributes' && m.attributeName === 'disabled') {
        const btn = m.target;
        if (expected.get(btn) === btn.disabled) continue; // our own change
        expected.delete(btn);
        if (btn.disabled) busy.add(btn); // the page is saving
        else { busy.delete(btn); later(owner(btn)); } // the page finished: off again if nothing differs
      }
    }
  });

  function boot() {
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
    document.querySelectorAll(ROOT_SEL).forEach(later);
  }
  if (document.body) boot();
  else document.addEventListener('DOMContentLoaded', boot);

  const find = (el) => (el ? (isRoot(el) ? el : rootOf(el)) : null);

  window.LiscoSaveState = {
    // The form as it is now is the saved state (after a save, or after the page filled it in).
    reset(el) {
      const r = find(el);
      if (!r) return;
      base.set(r, snapshot(r));
      byPage.delete(r);
      saveButtons(r).forEach((b) => busy.delete(b));
      apply(r);
    },
    // Read the buttons' state again (after the page changed values itself).
    refresh(el) { const r = find(el); if (r) apply(r); },
    // The page says the person's changes make this form differ from the start (or, with false, that
    // they don't any more). It can then be saved, and leaving it asks first.
    ready(el, on = true) {
      const r = find(el);
      if (!r) return;
      r.toggleAttribute('data-save-ready', Boolean(on));
      if (on) byPage.add(r); else byPage.delete(r);
      apply(r);
    },
    // null when the element is not in a watched form.
    changed(el) { return changed(find(el)); },
    // Whether the person changed something (a ready-to-save pop-up left untouched is not edited).
    edited(el) { return edited(find(el)); },
  };
})();
