// List pages of the Sales section (quotations, invoices, payments, customers, products).
// One bar with search, Filter (a small popup), Export and the page's buttons; a numbered table that
// sorts and pages itself; and the count and page number underneath.
//
//   const list = LiscoList.create(rootElement, {
//     searchPlaceholder, searchId, tbodyId,          // ids are optional (kept for older code and tests)
//     tabs: [{ value, label }],                      // optional segmented switch (e.g. Received / Due)
//     filters: [{ key, label, type: 'select' | 'check' | 'date', options, default, visible(st) }],
//     actions: [{ label, icon, primary, id, visible(st), onClick(st) }],
//     exportName,                                    // string or (st) => string; turns on Export (CSV)
//     columns,                                       // array or (st) => array of
//                                                    //   { label, cls, html(row), text(row), sort(row), exportOnly }
//     rowAttrs(row), load(st) -> rows, empty(st), summary(st), onRender(tbody, rows), pageSize,
//   });
//   list.reload(); list.reset();
//
// Any option given as a function is read again whenever the bar is redrawn, so one list can serve
// several pages (the four document types share one).
(function () {
  'use strict';

  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const icon = (name) => (window.LeadProIcon ? window.LeadProIcon(name, 'icon') : '');
  const val = (v, st) => (typeof v === 'function' ? v(st) : v);

  function compare(a, b) {
    const blank = (x) => x === null || x === undefined || x === '';
    if (blank(a) || blank(b)) return blank(a) === blank(b) ? 0 : blank(a) ? 1 : -1; // empty cells go last
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
  }

  // CSV that opens cleanly in Excel: UTF-8 mark for the rupee sign, quoted fields, and text that
  // starts like a formula (=, +, @) prefixed so it shows as text instead of running.
  function csvCell(v) {
    let s = String(v ?? '');
    if (/^[=+@\t\r]/.test(s) || /^-[^\d.]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }
  function download(name, lines) {
    const csv = `\ufeff${lines.map((l) => l.map(csvCell).join(',')).join('\r\n')}`;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const d = new Date();
    const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    a.download = `${name}-${ymd}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  function create(root, cfg) {
    const pageSize = cfg.pageSize || 50;
    const filters = cfg.filters || [];
    const actions = cfg.actions || [];
    const defaultOf = (f) => (f.default !== undefined ? f.default : f.type === 'check' ? false : '');
    const st = {
      search: '', tab: cfg.tabs ? cfg.tabs[0].value : '', filters: {}, rows: [], view: [], page: 1, sort: null, error: '', seq: 0,
    };
    filters.forEach((f) => { st.filters[f.key] = defaultOf(f); });

    root.innerHTML = `
      <div class="card fl">
        <div class="fl-bar">
          ${cfg.tabs ? `<div class="fl-tabs" role="tablist">${cfg.tabs.map((t) => `<button type="button" class="fl-tab" role="tab" data-fl-tab="${esc(t.value)}">${esc(t.label)}</button>`).join('')}</div>` : ''}
          <label class="fl-search">${icon('search')}<input type="search" ${cfg.searchId ? `id="${esc(cfg.searchId)}"` : ''} placeholder="${esc(cfg.searchPlaceholder || 'Search')}" aria-label="${esc(cfg.searchPlaceholder || 'Search')}"></label>
          <div class="fl-actions">
            ${filters.length ? `<div class="fl-filter-wrap">
              <button type="button" class="btn btn-secondary fl-filter-btn" aria-expanded="false" aria-haspopup="dialog">${icon('filter')}<span>Filter</span><span class="fl-filter-count hidden"></span></button>
              <div class="fl-pop hidden" role="dialog" aria-label="Filters"></div>
            </div>` : ''}
            ${cfg.exportName ? `<button type="button" class="btn btn-secondary fl-export" title="Download this list as a CSV file">${icon('download')}<span>Export</span></button>` : ''}
            ${actions.map((a, i) => `<button type="button" class="btn ${a.primary ? 'btn-primary' : 'btn-secondary'} fl-act" data-fl-act="${i}"${a.id ? ` id="${esc(a.id)}"` : ''}></button>`).join('')}
          </div>
        </div>
        <div class="fl-chips hidden"></div>
        <div class="table-wrap"><table class="table fl-table"><thead></thead><tbody${cfg.tbodyId ? ` id="${esc(cfg.tbodyId)}"` : ''}></tbody></table></div>
        <div class="fl-foot">
          <span class="fl-range"></span><span class="fl-summary"></span>
          <span class="fl-pager">
            <button type="button" class="fl-page-btn" data-fl-page="-1" aria-label="Previous page">${icon('back')}</button>
            <span class="fl-page"></span>
            <button type="button" class="fl-page-btn fl-page-next" data-fl-page="1" aria-label="Next page">${icon('back')}</button>
          </span>
        </div>
      </div>`;
    const q = (sel) => root.querySelector(sel);
    const thead = q('thead');
    const tbody = q('tbody');
    const pop = q('.fl-pop');
    const filterBtn = q('.fl-filter-btn');
    const columns = () => val(cfg.columns, st).filter((c) => !c.exportOnly);
    const visibleFilters = () => filters.filter((f) => !f.visible || f.visible(st));
    const isSet = (f) => st.filters[f.key] !== defaultOf(f);

    // What the page loads with: only filters that apply to this page/tab count.
    st.active = () => Object.fromEntries(visibleFilters().map((f) => [f.key, st.filters[f.key]]));

    function optionLabel(f, v) {
      const opt = (val(f.options, st) || []).find(([o]) => String(o) === String(v));
      return opt ? opt[1] : v;
    }

    function drawFilters() {
      if (!pop) return;
      pop.innerHTML = `
        <div class="fl-pop-head"><b>Filters</b><button type="button" class="tb-text-btn" data-fl-clear>Clear all</button></div>
        <div class="fl-pop-body">${visibleFilters().map((f) => {
          if (f.type === 'check') return `<label class="fl-check"><input type="checkbox" data-fl-filter="${esc(f.key)}"${st.filters[f.key] ? ' checked' : ''}> ${esc(f.label)}</label>`;
          if (f.type === 'date') return `<label class="fl-field"><span>${esc(f.label)}</span><input type="date" class="form-control" data-fl-filter="${esc(f.key)}" value="${esc(st.filters[f.key])}"></label>`;
          return `<label class="fl-field"><span>${esc(f.label)}</span><select class="form-control" data-fl-filter="${esc(f.key)}">${(val(f.options, st) || []).map(([v, l]) => `<option value="${esc(v)}"${String(v) === String(st.filters[f.key]) ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
        }).join('')}</div>`;
    }

    // Bar, chips and buttons for the current page and tab.
    function drawChrome() {
      root.querySelectorAll('[data-fl-tab]').forEach((b) => {
        const on = b.dataset.flTab === st.tab;
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', String(on));
      });
      actions.forEach((a, i) => {
        const b = q(`[data-fl-act="${i}"]`);
        b.classList.toggle('hidden', Boolean(a.visible && !a.visible(st)));
        b.innerHTML = `${a.icon ? icon(a.icon) : ''}<span>${esc(val(a.label, st))}</span>`;
      });
      if (filterBtn) {
        const vis = visibleFilters();
        filterBtn.closest('.fl-filter-wrap').classList.toggle('hidden', !vis.length);
        const n = vis.filter(isSet).length;
        const badge = filterBtn.querySelector('.fl-filter-count');
        badge.textContent = String(n);
        badge.classList.toggle('hidden', !n);
        filterBtn.classList.toggle('is-set', n > 0);
        const chips = q('.fl-chips');
        const set = vis.filter(isSet);
        chips.classList.toggle('hidden', !set.length);
        chips.innerHTML = set.map((f) => {
          const v = st.filters[f.key];
          const text = f.type === 'check' ? (v ? f.label : `Not: ${f.label}`) : `${f.label}: ${f.type === 'select' ? optionLabel(f, v) : v}`;
          return `<span class="fl-chip">${esc(text)}<button type="button" data-fl-unset="${esc(f.key)}" aria-label="Remove filter ${esc(f.label)}">${icon('x')}</button></span>`;
        }).join('') + (set.length > 1 ? '<button type="button" class="tb-text-btn" data-fl-clear>Clear all</button>' : '');
        if (!pop.classList.contains('hidden')) drawFilters();
      }
    }

    function drawHead() {
      const cols = columns();
      const sortBtn = (i, label) => `<button type="button" class="sort-btn" data-fl-sort="${i}" title="Sort by ${esc(label === '#' ? 'list order' : label)}">${esc(label)}<span class="sort-arrow" aria-hidden="true"></span></button>`;
      thead.innerHTML = `<tr><th class="fl-num" data-nosort>${sortBtn(-1, '#')}</th>${cols.map((c, i) => `<th class="${esc(c.cls || '')}" data-nosort>${c.sort ? sortBtn(i, c.label) : esc(c.label)}</th>`).join('')}</tr>`;
    }

    function sorted() {
      const rows = st.rows.map((r, i) => ({ r, i }));
      if (st.sort && st.sort.index >= 0) {
        const col = columns()[st.sort.index];
        if (col && col.sort) {
          const dir = st.sort.dir === 'asc' ? 1 : -1;
          rows.sort((a, b) => compare(col.sort(a.r), col.sort(b.r)) * dir || a.i - b.i);
        }
      } else if (st.sort && st.sort.dir === 'desc') rows.reverse();
      return rows.map((x) => x.r);
    }

    function render() {
      const cols = columns();
      st.view = sorted();
      const pages = Math.max(1, Math.ceil(st.view.length / pageSize));
      st.page = Math.min(Math.max(1, st.page), pages);
      const start = (st.page - 1) * pageSize;
      const slice = st.view.slice(start, start + pageSize);
      tbody.innerHTML = slice.length
        ? slice.map((r, i) => `<tr ${cfg.rowAttrs ? cfg.rowAttrs(r) : ''}><td class="fl-num">${start + i + 1}</td>${cols.map((c) => `<td class="${esc(c.cls || '')}">${c.html(r)}</td>`).join('')}</tr>`).join('')
        : `<tr><td colspan="${cols.length + 1}" class="empty-state">${st.error ? esc(st.error) : val(cfg.empty, st) || 'Nothing here yet.'}</td></tr>`;
      q('.fl-range').textContent = st.view.length ? `${start + 1} – ${start + slice.length} of ${st.view.length}` : '0 results';
      q('.fl-summary').innerHTML = cfg.summary && !st.error ? cfg.summary(st) || '' : '';
      q('.fl-page').textContent = `${st.page} / ${pages}`;
      q('[data-fl-page="-1"]').disabled = st.page <= 1;
      q('[data-fl-page="1"]').disabled = st.page >= pages;
      thead.querySelectorAll('th').forEach((th, i) => {
        const on = st.sort && st.sort.index === i - 1;
        th.setAttribute('aria-sort', on ? (st.sort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
      });
      if (cfg.onRender) cfg.onRender(tbody, slice);
    }

    async function reload() {
      const seq = ++st.seq;
      tbody.setAttribute('aria-busy', 'true');
      let rows = [];
      st.error = '';
      try {
        rows = (await cfg.load(st)) || [];
      } catch (err) {
        st.error = err.message || 'Could not load this list.';
      }
      if (seq !== st.seq) return; // a newer search or filter already started
      tbody.removeAttribute('aria-busy');
      st.rows = rows;
      render();
    }

    // Back to a clean list: no search, filters at their defaults, first page, list order.
    function reset() {
      st.search = '';
      q('.fl-search input').value = '';
      filters.forEach((f) => { st.filters[f.key] = defaultOf(f); });
      st.page = 1;
      st.sort = null;
      closePop();
      drawChrome();
      drawHead();
    }

    function openPop() {
      drawFilters();
      pop.classList.remove('hidden');
      filterBtn.setAttribute('aria-expanded', 'true');
      const first = pop.querySelector('select, input');
      if (first) first.focus();
    }
    function closePop() {
      if (!pop || pop.classList.contains('hidden')) return;
      pop.classList.add('hidden');
      filterBtn.setAttribute('aria-expanded', 'false');
    }
    const changed = () => { st.page = 1; drawChrome(); reload(); };

    let timer = null;
    q('.fl-search input').addEventListener('input', (e) => {
      clearTimeout(timer);
      timer = setTimeout(() => { st.search = e.target.value.trim(); st.page = 1; reload(); }, 250);
    });
    root.addEventListener('click', (e) => {
      const t = e.target;
      const tab = t.closest('[data-fl-tab]');
      if (tab && tab.dataset.flTab !== st.tab) {
        st.tab = tab.dataset.flTab;
        st.page = 1;
        st.sort = null;
        drawChrome();
        drawHead();
        reload();
        return;
      }
      const sort = t.closest('[data-fl-sort]');
      if (sort) {
        const index = Number(sort.dataset.flSort);
        st.sort = { index, dir: st.sort && st.sort.index === index && st.sort.dir === 'asc' ? 'desc' : 'asc' };
        render();
        return;
      }
      const pg = t.closest('[data-fl-page]');
      if (pg && !pg.disabled) { st.page += Number(pg.dataset.flPage); render(); tbody.closest('.card').scrollIntoView({ block: 'nearest' }); return; }
      const act = t.closest('[data-fl-act]');
      if (act) { actions[Number(act.dataset.flAct)].onClick(st); return; }
      if (t.closest('.fl-export')) {
        const cols = val(cfg.columns, st).filter((c) => c.text);
        download(val(cfg.exportName, st), [cols.map((c) => c.label), ...st.view.map((r) => cols.map((c) => c.text(r)))]);
        return;
      }
      if (t.closest('.fl-filter-btn')) { if (pop.classList.contains('hidden')) openPop(); else closePop(); return; }
      const unset = t.closest('[data-fl-unset]');
      if (unset) {
        const f = filters.find((x) => x.key === unset.dataset.flUnset);
        st.filters[f.key] = defaultOf(f);
        changed();
        return;
      }
      if (t.closest('[data-fl-clear]')) {
        visibleFilters().forEach((f) => { st.filters[f.key] = defaultOf(f); });
        changed();
      }
    });
    root.addEventListener('change', (e) => {
      const el = e.target.closest('[data-fl-filter]');
      if (!el) return;
      st.filters[el.dataset.flFilter] = el.type === 'checkbox' ? el.checked : el.value;
      changed();
    });
    // The popup closes on a click outside it (the styled dropdown list counts as inside) or Escape.
    document.addEventListener('mousedown', (e) => {
      if (!pop || pop.classList.contains('hidden')) return;
      if (pop.contains(e.target) || filterBtn.contains(e.target) || e.target.closest('.lx-dd')) return;
      closePop();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !pop || pop.classList.contains('hidden') || document.querySelector('.lx-dd-open')) return;
      e.stopPropagation();
      closePop();
      filterBtn.focus();
    }, true);

    drawChrome();
    drawHead();
    return { reload, reset, redraw: () => { drawChrome(); drawHead(); render(); }, state: st, tbody };
  }

  window.LiscoList = { create };
})();
