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
    templates: [],
    waLogs: [],
    liveSync: true,
    liveTimer: null,
    enqQuickChip: 'all',
  };

  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function safeImgUrl(url) {
    const s = String(url || '').trim();
    if (s.startsWith('/') || /^https?:\/\//i.test(s)) return escapeHtml(s);
    return '/assets/icon-192.svg';
  }

  function showToast(msg, isError = false) {
    const box = $('toastContainer');
    const el = document.createElement('div');
    el.className = `toast ${isError ? 'error' : ''}`;
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => el.remove(), 3500);
  }

  async function api(path, options = {}) {
    const headers = options.headers ? { ...options.headers } : {};
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    if (!(options.body instanceof FormData) && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const resp = await fetch(path, { ...options, headers });
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 401 && state.token && !path.includes('/api/auth/login')) {
      state.token = '';
      localStorage.removeItem(TOKEN_KEY);
      stopLiveSync();
      showLogin();
      throw new Error(data.error || 'Session expired. Please sign in again.');
    }
    if (!resp.ok) throw new Error(data.error || `Error ${resp.status}`);
    return data;
  }

  async function downloadExcel(url, filename) {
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
      showToast('Excel file downloaded');
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function openModal(title, htmlContent) {
    $('modalTitle').textContent = title;
    $('modalBody').innerHTML = htmlContent;
    $('modalBackdrop').classList.add('open');
  }

  function closeModal() {
    $('modalBackdrop').classList.remove('open');
    $('modalBody').innerHTML = '';
  }

  function confirmAction(title, message, confirmLabel, onConfirm) {
    openModal(title, `
      <p style="margin:0 0 18px; color:var(--gray-700); font-size:14px;">${escapeHtml(message)}</p>
      <div style="display:flex; justify-content:flex-end; gap:10px;">
        <button type="button" class="btn btn-secondary" id="confirmCancelBtn">Cancel</button>
        <button type="button" class="btn btn-primary" id="confirmProceedBtn">${escapeHtml(confirmLabel)}</button>
      </div>
    `);
    $('confirmCancelBtn').addEventListener('click', closeModal);
    $('confirmProceedBtn').addEventListener('click', async () => {
      closeModal();
      await onConfirm();
    });
  }

  $('modalCloseBtn').addEventListener('click', closeModal);
  $('modalBackdrop').addEventListener('click', (e) => {
    if (e.target === $('modalBackdrop')) closeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('modalBackdrop').classList.contains('open')) {
      closeModal();
    }
  });

  // Live Sync
  function startLiveSync() {
    stopLiveSync();
    if (!state.liveSync) return;
    state.liveTimer = setInterval(() => {
      if (state.token && state.currentView === 'dashboard' && !$('modalBackdrop').classList.contains('open')) {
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

  $('autoSyncToggleBtn').addEventListener('click', () => {
    state.liveSync = !state.liveSync;
    $('autoSyncToggleBtn').textContent = state.liveSync ? '● Live Sync: ON' : '○ Live Sync: OFF';
    if (state.liveSync) {
      startLiveSync();
      showToast('Live Dashboard sync enabled (every 15s)');
    } else {
      stopLiveSync();
      showToast('Live sync paused');
    }
  });

  // Auth Bootstrap
  async function bootstrap() {
    if (!state.token) {
      showLogin();
      return;
    }
    try {
      const data = await api('/api/auth/me');
      if (data.user.role !== 'admin') throw new Error('Admin role required');
      onAuthenticated(data);
    } catch {
      state.token = '';
      localStorage.removeItem(TOKEN_KEY);
      showLogin();
    }
  }

  function showLogin() {
    stopLiveSync();
    $('adminLoginView').classList.remove('hidden');
    $('adminWorkspace').classList.add('hidden');
  }

  async function onAuthenticated(data) {
    state.user = data.user;
    $('adminLoginView').classList.add('hidden');
    $('adminWorkspace').classList.remove('hidden');
    $('adminNameLabel').textContent = data.user.name;
    $('adminEmailLabel').textContent = data.user.email;
    $('companyBrandLabel').textContent = data.companyName || 'Exhibition Portal';
    await preloadLookups();
    switchView('dashboard');
    startLiveSync();
  }

  $('adminLoginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('adminLoginBtn');
    btn.disabled = true;
    btn.textContent = 'Signing in...';
    try {
      const data = await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          identifier: $('adminUsername').value.trim(),
          password: $('adminPassword').value,
        }),
      });
      if (data.user.role !== 'admin') {
        throw new Error('This portal requires an Admin account.');
      }
      state.token = data.token;
      localStorage.setItem(TOKEN_KEY, data.token);
      await onAuthenticated(data);
      showToast('Signed in to Admin Dashboard');
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Sign In to Admin Dashboard';
    }
  });

  $('adminLogoutBtn').addEventListener('click', () => {
    state.token = '';
    localStorage.removeItem(TOKEN_KEY);
    showLogin();
  });

  // Navigation
  const viewMeta = {
    dashboard: ['Dashboard Overview', 'Real-time overview of exhibition stall enquiries and team activity'],
    enquiries: ['Enquiry Management', 'Search, filter, inspect visitor leads, and export to Excel'],
    salespeople: ['Salesperson Management', 'Manage stall rep accounts, active status, and exhibition assignments'],
    exhibitions: ['Exhibitions Management', 'Configure trade fairs, venues, dates, and assigned teams'],
    products: ['Product & Category Management', 'Upload product catalog items, images, and categories'],
    whatsapp: ['WhatsApp Management', 'Edit approved templates, inspect delivery logs, and configure gateway'],
    reports: ['Reports & Analytics', 'Salesperson, product, exhibition, daily, and monthly insights'],
  };

  function switchView(viewName) {
    state.currentView = viewName;
    const [title, subtitle] = viewMeta[viewName] || ['Admin', ''];
    $('pageTitle').textContent = title;
    $('pageSubtitle').textContent = subtitle;
    document.querySelectorAll('.side-link').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.view === viewName);
    });
    Object.keys(viewMeta).forEach((v) => {
      $(`view-${v}`).classList.toggle('hidden', v !== viewName);
    });
    $('adminSidebar').classList.remove('open');
    $('sidebarOverlay').classList.remove('open');
    loadViewData(viewName);
  }
  window.adminNav = switchView;

  document.querySelectorAll('.side-link').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  $('mobileMenuBtn').addEventListener('click', () => {
    $('adminSidebar').classList.toggle('open');
    $('sidebarOverlay').classList.toggle('open');
  });
  $('sidebarOverlay').addEventListener('click', () => {
    $('adminSidebar').classList.remove('open');
    $('sidebarOverlay').classList.remove('open');
  });

  $('refreshCurrentViewBtn').addEventListener('click', () => {
    loadViewData(state.currentView);
    showToast('Refreshed');
  });

  // Quick Actions on Dashboard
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
  $('qaExportExcelBtn').addEventListener('click', () => {
    downloadExcel('/api/enquiries/export/excel', `exhibition-enquiries-${new Date().toISOString().slice(0, 10)}.xlsx`);
  });

  async function preloadLookups() {
    const [exRes, spRes, catRes, prodRes] = await Promise.all([
      api('/api/exhibitions'),
      api('/api/salespeople'),
      api('/api/categories'),
      api('/api/products'),
    ]);
    state.exhibitions = exRes.exhibitions || [];
    state.salespeople = spRes.salespeople || [];
    state.categories = catRes.categories || [];
    state.products = prodRes.products || [];

    $('navCountSalespeople').textContent = state.salespeople.length;
    $('navCountExhibitions').textContent = state.exhibitions.length;
    $('navCountProducts').textContent = state.products.length;
    populateFilterDropdowns();
  }

  function populateFilterDropdowns() {
    const fillSelect = (el, items, defaultLabel) => {
      const current = el.value;
      el.innerHTML = `<option value="">${defaultLabel}</option>` +
        items.map((i) => `<option value="${i.id}">${escapeHtml(i.name)}</option>`).join('');
      if (current) el.value = current;
    };

    fillSelect($('enqFilterSalesperson'), state.salespeople, 'All Salespeople');
    fillSelect($('enqFilterProduct'), state.products, 'All Products');
    fillSelect($('enqFilterExhibition'), state.exhibitions, 'All Exhibitions');
    fillSelect($('repExhibitionFilter'), state.exhibitions, 'All Exhibitions');
  }

  async function loadViewData(view) {
    if (view === 'dashboard') return loadDashboard();
    if (view === 'enquiries') return loadEnquiries();
    if (view === 'salespeople') return loadSalespeople();
    if (view === 'exhibitions') return loadExhibitions();
    if (view === 'products') return loadProductsAndCategories();
    if (view === 'whatsapp') return loadWhatsAppCenter();
    if (view === 'reports') return loadReports();
  }

  // 1. DASHBOARD
  async function loadDashboard() {
    const data = await api('/api/reports/dashboard');
    $('kpiTotalEnquiries').textContent = data.kpis.totalEnquiries;
    $('kpiTodayEnquiries').textContent = data.kpis.todayEnquiries;
    $('kpiActiveSalespeople').textContent = data.kpis.activeSalespeople;
    $('kpiActiveExhibitions').textContent = data.kpis.activeExhibitions;
    $('kpiWaSent').textContent = data.kpis.whatsappSent;
    $('navCountEnquiries').textContent = data.kpis.totalEnquiries;

    renderBars(
      $('dashProductStats'),
      data.productStats.map((p) => ({
        label: p.name,
        value: Number(p.enquiry_count || 0),
        extra: `${p.enquiry_count} enq (${p.total_quantity} qty)`,
      }))
    );

    renderBars(
      $('dashSalesStats'),
      data.salespersonStats.map((s) => ({
        label: `${s.name} ${s.is_active ? '' : '(Inactive)'}`,
        value: Number(s.total_enquiries || 0),
        extra: `${s.total_enquiries} total • ${s.today_enquiries || 0} today`,
      }))
    );

    const tbody = $('dashRecentTableBody');
    tbody.innerHTML = (data.recentEnquiries || [])
      .map((e) => `
        <tr>
          <td><span class="badge badge-red">${escapeHtml(e.enquiry_code)}</span></td>
          <td><strong>${escapeHtml(e.company_name)}</strong><div style="font-size:12px; color:var(--gray-500);">${escapeHtml(e.contact_name)}</div></td>
          <td>${escapeHtml(e.mobile)}</td>
          <td>${escapeHtml(e.exhibition_name)}</td>
          <td>${escapeHtml(e.salesperson_name)}</td>
          <td><span class="badge badge-gray">${escapeHtml((e.scan_method || 'manual').toUpperCase())}</span></td>
          <td><span class="badge ${waBadgeClass(e.whatsapp_status)}">${escapeHtml((e.whatsapp_status || 'none').toUpperCase())}</span></td>
          <td style="font-size:12px; color:var(--gray-600);">${escapeHtml((e.created_at || '').slice(0, 16))}</td>
        </tr>
      `)
      .join('') || '<tr><td colspan="8" style="text-align:center;">No enquiries yet.</td></tr>';
  }

  function renderBars(container, items) {
    if (!items.length) {
      container.innerHTML = '<div style="color:var(--gray-500); font-size:13px;">No data available yet.</div>';
      return;
    }
    const maxVal = Math.max(1, ...items.map((i) => i.value));
    container.innerHTML = items
      .map((item) => {
        const pct = Math.round((item.value / maxVal) * 100);
        return `
          <div class="bar-row">
            <div class="bar-label-row">
              <span>${escapeHtml(item.label)}</span>
              <span style="color:var(--red-700);">${escapeHtml(item.extra)}</span>
            </div>
            <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
          </div>
        `;
      })
      .join('');
  }

  function waBadgeClass(status) {
    if (status === 'read' || status === 'delivered') return 'badge-green';
    if (status === 'sent' || status === 'queued') return 'badge-soft-red';
    if (status === 'failed') return 'badge-red';
    return 'badge-gray';
  }

  // 2. ENQUIRIES (with instant search + quick filter chips)
  function getEnquiryQueryString() {
    const params = new URLSearchParams();
    if ($('enqFilterSearch').value.trim()) params.set('search', $('enqFilterSearch').value.trim());
    if ($('enqFilterSalesperson').value) params.set('salespersonId', $('enqFilterSalesperson').value);
    if ($('enqFilterProduct').value) params.set('productId', $('enqFilterProduct').value);
    if ($('enqFilterExhibition').value) params.set('exhibitionId', $('enqFilterExhibition').value);
    if ($('enqFilterFrom').value) params.set('dateFrom', $('enqFilterFrom').value);
    if ($('enqFilterTo').value) params.set('dateTo', $('enqFilterTo').value);
    if (state.enqQuickChip === 'new') params.set('status', 'new');
    if (state.enqQuickChip === 'qualified') params.set('status', 'qualified');
    return params.toString();
  }

  async function loadEnquiries() {
    const qs = getEnquiryQueryString();
    const data = await api(`/api/enquiries${qs ? '?' + qs : ''}`);
    state.enquiries = data.enquiries || [];
    $('enqResultCountBadge').textContent = `${state.enquiries.length} ${state.enquiries.length === 1 ? 'result' : 'results'}`;

    const tbody = $('enquiriesTableBody');
    tbody.innerHTML = state.enquiries
      .map((e) => {
        const prods = (e.products || []).map((p) => `${escapeHtml(p.product_name)} (${Number(p.quantity)})`).join('<br>');
        const waSt = e.whatsapp ? e.whatsapp.delivery_status : 'none';
        return `
          <tr>
            <td><strong>${escapeHtml(e.enquiry_code)}</strong><div style="font-size:11.5px; color:var(--gray-500);">${escapeHtml((e.created_at || '').slice(0, 16))}</div></td>
            <td><strong>${escapeHtml(e.company_name)}</strong><div style="font-size:12px; color:var(--gray-600);">${escapeHtml(e.contact_name)} ${e.designation ? `• ${escapeHtml(e.designation)}` : ''}</div></td>
            <td style="font-size:12.5px;">${escapeHtml(e.mobile)}<div style="color:var(--gray-500);">${escapeHtml(e.email || '')}</div></td>
            <td style="font-size:12px;">${prods || '-'}</td>
            <td>${escapeHtml(e.salesperson_name)}</td>
            <td style="font-size:12.5px;">${escapeHtml(e.exhibition_name)}</td>
            <td><span class="badge ${waBadgeClass(waSt)}">${escapeHtml(waSt.toUpperCase())}</span></td>
            <td><span class="badge badge-soft-red">${escapeHtml((e.status || 'new').toUpperCase())}</span></td>
            <td><button type="button" class="btn btn-outline btn-sm view-enq-btn" data-id="${e.id}">Inspect</button></td>
          </tr>
        `;
      })
      .join('') || '<tr><td colspan="9" style="text-align:center; padding:28px; color:var(--gray-500);">No matching enquiries found. Try clearing your filters.</td></tr>';

    document.querySelectorAll('.view-enq-btn').forEach((btn) => {
      btn.addEventListener('click', () => openEnquiryDetail(Number(btn.dataset.id)));
    });
  }

  let enqSearchTimer = null;
  $('enqFilterSearch').addEventListener('input', () => {
    clearTimeout(enqSearchTimer);
    enqSearchTimer = setTimeout(loadEnquiries, 220);
  });
  ['enqFilterSalesperson', 'enqFilterProduct', 'enqFilterExhibition', 'enqFilterFrom', 'enqFilterTo'].forEach((id) => {
    $(id).addEventListener('change', loadEnquiries);
  });

  document.querySelectorAll('#enqQuickChips .filter-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      document.querySelectorAll('#enqQuickChips .filter-chip').forEach((c) => c.classList.toggle('active', c === chip));
      state.enqQuickChip = chip.dataset.chip;
      const todayStr = new Date().toISOString().slice(0, 10);
      if (state.enqQuickChip === 'today') {
        $('enqFilterFrom').value = todayStr;
        $('enqFilterTo').value = todayStr;
      } else {
        if ($('enqFilterFrom').value === todayStr && $('enqFilterTo').value === todayStr) {
          $('enqFilterFrom').value = '';
          $('enqFilterTo').value = '';
        }
      }
      loadEnquiries();
    });
  });

  $('applyEnqFiltersBtn').addEventListener('click', loadEnquiries);
  $('resetEnqFiltersBtn').addEventListener('click', () => {
    ['enqFilterSearch', 'enqFilterSalesperson', 'enqFilterProduct', 'enqFilterExhibition', 'enqFilterFrom', 'enqFilterTo'].forEach((id) => {
      $(id).value = '';
    });
    state.enqQuickChip = 'all';
    document.querySelectorAll('#enqQuickChips .filter-chip').forEach((c) => c.classList.toggle('active', c.dataset.chip === 'all'));
    loadEnquiries();
  });

  $('exportEnquiriesExcelBtn').addEventListener('click', () => {
    const qs = getEnquiryQueryString();
    downloadExcel(`/api/enquiries/export/excel${qs ? '?' + qs : ''}`, `exhibition-enquiries-${new Date().toISOString().slice(0, 10)}.xlsx`);
  });

  async function openEnquiryDetail(id) {
    const data = await api(`/api/enquiries/${id}`);
    const e = data.enquiry;
    const prodHtml = (e.products || [])
      .map((p) => `<div style="padding:8px; border:1px solid var(--red-100); border-radius:8px; margin-bottom:6px; background:var(--red-50);">
        <strong>${escapeHtml(p.product_name)}</strong> (${escapeHtml(p.sku)}) &mdash; <strong>Qty: ${Number(p.quantity)}</strong>
        ${p.requirement_notes ? `<div style="font-size:12px; color:var(--gray-700);">Requirement: ${escapeHtml(p.requirement_notes)}</div>` : ''}
      </div>`)
      .join('');

    openModal(`Enquiry ${e.enquiry_code}`, `
      <div class="grid-2" style="margin-bottom:14px;">
        <div>
          <div style="font-size:12px; color:var(--gray-500);">COMPANY &amp; CONTACT</div>
          <div style="font-weight:700; font-size:16px;">${escapeHtml(e.company_name)}</div>
          <div>${escapeHtml(e.contact_name)} ${e.designation ? `(${escapeHtml(e.designation)})` : ''}</div>
          <div style="margin-top:4px;">📱 ${escapeHtml(e.mobile)}</div>
          ${e.email ? `<div>✉️ ${escapeHtml(e.email)}</div>` : ''}
          ${e.website ? `<div>🌐 ${escapeHtml(e.website)}</div>` : ''}
          ${e.address ? `<div style="font-size:12.5px; color:var(--gray-600); margin-top:4px;">📍 ${escapeHtml(e.address)}</div>` : ''}
        </div>
        <div>
          <div style="font-size:12px; color:var(--gray-500);">ATTRIBUTION</div>
          <div><strong>Exhibition:</strong> ${escapeHtml(e.exhibition_name)}</div>
          <div><strong>Salesperson:</strong> ${escapeHtml(e.salesperson_name)}</div>
          <div><strong>Capture Method:</strong> ${escapeHtml((e.scan_method || 'manual').toUpperCase())}</div>
          <div><strong>Captured:</strong> ${escapeHtml(e.created_at)}</div>
          <div style="margin-top:10px;">
            <label class="form-label">Lead Status</label>
            <div style="display:flex; gap:8px;">
              <select id="detailStatusSelect" class="form-control">
                ${['new', 'contacted', 'qualified', 'closed'].map((s) => `<option value="${s}" ${e.status === s ? 'selected' : ''}>${s.toUpperCase()}</option>`).join('')}
              </select>
              <button type="button" class="btn btn-primary btn-sm" id="saveEnqStatusBtn">Save</button>
            </div>
          </div>
        </div>
      </div>

      ${e.notes ? `<div style="margin-bottom:14px; padding:10px; background:var(--gray-50); border-radius:8px;"><strong>Visitor Notes:</strong> ${escapeHtml(e.notes)}</div>` : ''}

      <div style="margin-bottom:14px;">
        <div style="font-size:12px; color:var(--gray-500); font-weight:700; margin-bottom:6px;">SELECTED PRODUCTS</div>
        ${prodHtml}
      </div>

      <div>
        <div style="font-size:12px; color:var(--gray-500); font-weight:700; margin-bottom:6px;">WHATSAPP LOG</div>
        ${e.whatsapp ? `
          <div style="padding:10px; border:1px solid var(--red-200); border-radius:8px; background:#FFFDFD;">
            <div style="display:flex; justify-content:space-between; margin-bottom:6px;">
              <span class="badge ${waBadgeClass(e.whatsapp.delivery_status)}">${escapeHtml(e.whatsapp.delivery_status.toUpperCase())}</span>
              <span style="font-size:11.5px; color:var(--gray-500);">Mode: ${escapeHtml(e.whatsapp.mode)} &bull; ${escapeHtml(e.whatsapp.sent_at)}</span>
            </div>
            <div style="white-space:pre-wrap; font-size:13px;">${escapeHtml(e.whatsapp.message_body)}</div>
          </div>
        ` : '<div style="font-size:13px; color:var(--gray-500);">No WhatsApp message recorded.</div>'}
      </div>
    `);

    $('saveEnqStatusBtn').addEventListener('click', async () => {
      try {
        await api(`/api/enquiries/${id}/status`, {
          method: 'PATCH',
          body: JSON.stringify({ status: $('detailStatusSelect').value }),
        });
        showToast('Enquiry status updated');
        closeModal();
        loadEnquiries();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  }

  // 3. SALESPEOPLE
  $('spSearchInput').addEventListener('input', renderSalespeopleTable);

  async function loadSalespeople() {
    await preloadLookups();
    renderSalespeopleTable();
  }

  function renderSalespeopleTable() {
    const q = $('spSearchInput').value.trim().toLowerCase();
    const filtered = state.salespeople.filter((sp) => !q ||
      sp.name.toLowerCase().includes(q) ||
      sp.username.toLowerCase().includes(q) ||
      sp.email.toLowerCase().includes(q)
    );

    const tbody = $('salespeopleTableBody');
    tbody.innerHTML = filtered
      .map((sp) => {
        const exNames = (sp.exhibitions || []).map((ex) => `<span class="badge badge-soft-red" style="margin:2px;">${escapeHtml(ex.name)}</span>`).join('') || '<span style="color:var(--gray-500);">None</span>';
        return `
          <tr>
            <td><strong>${escapeHtml(sp.name)}</strong></td>
            <td><code>${escapeHtml(sp.username)}</code><div style="font-size:12px; color:var(--gray-500);">${escapeHtml(sp.email)}</div></td>
            <td>${escapeHtml(sp.phone || '-')}</td>
            <td>${exNames}</td>
            <td><strong>${Number(sp.total_enquiries || 0)}</strong></td>
            <td><span class="badge ${sp.is_active ? 'badge-green' : 'badge-gray'}">${sp.is_active ? 'ACTIVE' : 'INACTIVE'}</span></td>
            <td>
              <div style="display:flex; gap:6px; flex-wrap:wrap;">
                <button type="button" class="btn btn-outline btn-sm edit-sp-btn" data-id="${sp.id}">Edit</button>
                <button type="button" class="btn btn-secondary btn-sm toggle-sp-btn" data-id="${sp.id}">${sp.is_active ? 'Deactivate' : 'Activate'}</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join('') || '<tr><td colspan="7" style="text-align:center;">No matching salespeople found.</td></tr>';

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
          `${actionLabel} Salesperson`,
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

  $('openNewSalespersonBtn').addEventListener('click', () => openSalespersonModal(null));

  function openSalespersonModal(sp) {
    const isEdit = !!sp;
    const assignedIds = new Set((sp?.exhibitions || []).map((e) => e.id));
    const exCheckboxes = state.exhibitions
      .map((ex) => `
        <label style="display:flex; align-items:center; gap:8px; font-size:13px; margin-bottom:4px;">
          <input type="checkbox" class="sp-ex-cb" value="${ex.id}" ${assignedIds.has(ex.id) ? 'checked' : ''} style="accent-color:#DC2626;" />
          <span>${escapeHtml(ex.name)} (${escapeHtml(ex.status)})</span>
        </label>
      `)
      .join('');

    openModal(isEdit ? `Edit Salesperson: ${sp.name}` : 'Create Salesperson Account', `
      <form id="spForm">
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label">Full Name <span class="req">*</span></label>
            <input type="text" id="spName" class="form-control" value="${escapeHtml(sp?.name || '')}" required />
          </div>
          <div class="form-group">
            <label class="form-label">Username <span class="req">*</span></label>
            <input type="text" id="spUsername" class="form-control" value="${escapeHtml(sp?.username || '')}" required />
          </div>
        </div>
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label">Email <span class="req">*</span></label>
            <input type="email" id="spEmail" class="form-control" value="${escapeHtml(sp?.email || '')}" required />
          </div>
          <div class="form-group">
            <label class="form-label">Phone</label>
            <input type="text" id="spPhone" class="form-control" value="${escapeHtml(sp?.phone || '')}" />
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">${isEdit ? 'New Password (leave blank to keep existing)' : 'Password *'}</label>
          <input type="password" id="spPassword" class="form-control" ${isEdit ? '' : 'required'} />
        </div>
        <div class="form-group">
          <label class="form-label">Assign to Exhibitions</label>
          <div style="padding:10px; border:1px solid var(--gray-200); border-radius:8px; max-height:140px; overflow-y:auto;">
            ${exCheckboxes || '<div style="color:var(--gray-500);">No exhibitions available.</div>'}
          </div>
        </div>
        <button type="submit" class="btn btn-primary btn-block">${isEdit ? 'Save Changes' : 'Create Salesperson'}</button>
      </form>
    `);

    $('spForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const exIds = Array.from(document.querySelectorAll('.sp-ex-cb:checked')).map((c) => Number(c.value));
      const payload = {
        name: $('spName').value.trim(),
        username: $('spUsername').value.trim(),
        email: $('spEmail').value.trim(),
        phone: $('spPhone').value.trim(),
        password: $('spPassword').value,
        exhibition_ids: exIds,
        assigned_exhibition_id: exIds[0] || null,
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
        showToast(err.message, true);
      }
    });
  }

  // 4. EXHIBITIONS
  async function loadExhibitions() {
    await preloadLookups();
    const tbody = $('exhibitionsTableBody');
    tbody.innerHTML = state.exhibitions
      .map((ex) => `
        <tr>
          <td><strong>${escapeHtml(ex.name)}</strong><div style="font-size:12px; color:var(--red-700);">${escapeHtml(ex.code)}</div></td>
          <td>${escapeHtml(ex.venue)}<div style="font-size:12px; color:var(--gray-500);">${escapeHtml(ex.city)}</div></td>
          <td style="font-size:12.5px;">${escapeHtml(ex.start_date)} to ${escapeHtml(ex.end_date)}</td>
          <td>${Number(ex.salesperson_count || 0)} reps</td>
          <td><strong>${Number(ex.enquiry_count || 0)}</strong></td>
          <td><span class="badge ${ex.status === 'active' ? 'badge-green' : 'badge-soft-red'}">${escapeHtml(ex.status.toUpperCase())}</span></td>
          <td><button type="button" class="btn btn-outline btn-sm edit-ex-btn" data-id="${ex.id}">Edit</button></td>
        </tr>
      `)
      .join('');

    document.querySelectorAll('.edit-ex-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const ex = state.exhibitions.find((x) => x.id === Number(b.dataset.id));
        if (ex) openExhibitionModal(ex);
      });
    });
  }

  $('openNewExhibitionBtn').addEventListener('click', () => openExhibitionModal(null));

  function openExhibitionModal(ex) {
    const isEdit = !!ex;
    const assignedIds = new Set((ex?.salespeople || []).map((s) => s.id));
    const spChecks = state.salespeople
      .map((sp) => `
        <label style="display:flex; align-items:center; gap:8px; font-size:13px; margin-bottom:4px;">
          <input type="checkbox" class="ex-sp-cb" value="${sp.id}" ${assignedIds.has(sp.id) ? 'checked' : ''} style="accent-color:#DC2626;" />
          <span>${escapeHtml(sp.name)} (${escapeHtml(sp.username)})</span>
        </label>
      `)
      .join('');

    openModal(isEdit ? `Edit Exhibition: ${ex.name}` : 'Create Exhibition', `
      <form id="exForm">
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label">Exhibition Name <span class="req">*</span></label>
            <input type="text" id="exName" class="form-control" value="${escapeHtml(ex?.name || '')}" required />
          </div>
          <div class="form-group">
            <label class="form-label">Code</label>
            <input type="text" id="exCode" class="form-control" value="${escapeHtml(ex?.code || '')}" placeholder="e.g. EXPO-2026" />
          </div>
        </div>
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label">Venue / Stall <span class="req">*</span></label>
            <input type="text" id="exVenue" class="form-control" value="${escapeHtml(ex?.venue || '')}" required />
          </div>
          <div class="form-group">
            <label class="form-label">City</label>
            <input type="text" id="exCity" class="form-control" value="${escapeHtml(ex?.city || '')}" />
          </div>
        </div>
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label">Start Date <span class="req">*</span></label>
            <input type="date" id="exStart" class="form-control" value="${escapeHtml(ex?.start_date || new Date().toISOString().slice(0, 10))}" required />
          </div>
          <div class="form-group">
            <label class="form-label">End Date <span class="req">*</span></label>
            <input type="date" id="exEnd" class="form-control" value="${escapeHtml(ex?.end_date || new Date().toISOString().slice(0, 10))}" required />
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">Status</label>
          <select id="exStatus" class="form-control">
            ${['active', 'upcoming', 'completed'].map((s) => `<option value="${s}" ${ex?.status === s ? 'selected' : ''}>${s.toUpperCase()}</option>`).join('')}
          </select>
        </div>
        <div class="form-group">
          <label class="form-label">Assign Salespeople</label>
          <div style="padding:10px; border:1px solid var(--gray-200); border-radius:8px; max-height:130px; overflow-y:auto;">${spChecks}</div>
        </div>
        <button type="submit" class="btn btn-primary btn-block">${isEdit ? 'Update Exhibition' : 'Create Exhibition'}</button>
      </form>
    `);

    $('exForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const spIds = Array.from(document.querySelectorAll('.ex-sp-cb:checked')).map((c) => Number(c.value));
      const payload = {
        name: $('exName').value.trim(),
        code: $('exCode').value.trim(),
        venue: $('exVenue').value.trim(),
        city: $('exCity').value.trim(),
        start_date: $('exStart').value,
        end_date: $('exEnd').value,
        status: $('exStatus').value,
        salesperson_ids: spIds,
      };
      try {
        if (isEdit) await api(`/api/exhibitions/${ex.id}`, { method: 'PUT', body: JSON.stringify(payload) });
        else await api('/api/exhibitions', { method: 'POST', body: JSON.stringify(payload) });
        showToast('Exhibition saved');
        closeModal();
        loadExhibitions();
      } catch (err) {
        showToast(err.message, true);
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

  $('adminProdSearch').addEventListener('input', renderProductsTable);

  async function loadProductsAndCategories() {
    await preloadLookups();
    renderProductsTable();
    renderCategoriesTable();
  }

  function renderProductsTable() {
    const q = $('adminProdSearch').value.trim().toLowerCase();
    const list = state.products.filter((p) => !q || p.name.toLowerCase().includes(q) || (p.sku || '').toLowerCase().includes(q));

    $('productsTableBody').innerHTML = list
      .map((p) => `
        <tr>
          <td><img src="${safeImgUrl(p.image_url)}" alt="" style="width:56px; height:42px; object-fit:cover; border-radius:6px; border:1px solid var(--red-100);" /></td>
          <td><strong>${escapeHtml(p.name)}</strong><div style="font-size:12px; color:var(--gray-500);">SKU: ${escapeHtml(p.sku)}</div></td>
          <td><span class="badge badge-soft-red">${escapeHtml(p.category_name || 'Uncategorized')}</span></td>
          <td>₹${Number(p.unit_price || 0).toLocaleString()} / ${escapeHtml(p.unit_label || 'Unit')}</td>
          <td><span class="badge ${p.is_active ? 'badge-green' : 'badge-gray'}">${p.is_active ? 'ACTIVE' : 'ARCHIVED'}</span></td>
          <td>
            <div style="display:flex; gap:6px;">
              <button type="button" class="btn btn-outline btn-sm edit-prod-btn" data-id="${p.id}">Edit</button>
              <button type="button" class="btn btn-secondary btn-sm del-prod-btn" data-id="${p.id}">Remove</button>
            </div>
          </td>
        </tr>
      `)
      .join('') || '<tr><td colspan="6" style="text-align:center;">No products found.</td></tr>';

    document.querySelectorAll('.edit-prod-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const prod = state.products.find((x) => x.id === Number(b.dataset.id));
        if (prod) openProductModal(prod);
      });
    });

    document.querySelectorAll('.del-prod-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const prod = state.products.find((x) => x.id === Number(b.dataset.id));
        if (!prod) return;
        confirmAction(
          'Remove Product',
          `Remove "${prod.name}" from the catalog? (Products linked to existing enquiries will be archived.)`,
          'Remove',
          async () => {
            const res = await api(`/api/products/${prod.id}`, { method: 'DELETE' });
            showToast(res.message || 'Product removed from catalog');
            loadProductsAndCategories();
          }
        );
      });
    });
  }

  $('openNewProductBtn').addEventListener('click', () => openProductModal(null));

  function openProductModal(prod) {
    const isEdit = !!prod;
    const catOpts = ['<option value="">-- Select Category --</option>']
      .concat(state.categories.map((c) => `<option value="${c.id}" ${prod?.category_id === c.id ? 'selected' : ''}>${escapeHtml(c.name)}</option>`))
      .join('');

    openModal(isEdit ? `Edit Product: ${prod.name}` : 'Add New Product', `
      <form id="prodForm">
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label">Product Name <span class="req">*</span></label>
            <input type="text" id="pName" class="form-control" value="${escapeHtml(prod?.name || '')}" required />
          </div>
          <div class="form-group">
            <label class="form-label">SKU Code</label>
            <input type="text" id="pSku" class="form-control" value="${escapeHtml(prod?.sku || '')}" placeholder="Auto-generated if blank" />
          </div>
        </div>
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label">Category</label>
            <select id="pCat" class="form-control">${catOpts}</select>
          </div>
          <div class="form-group">
            <label class="form-label">Price &amp; Unit</label>
            <div style="display:flex; gap:6px;">
              <input type="number" step="0.01" min="0" id="pPrice" class="form-control" value="${prod?.unit_price ?? 0}" />
              <input type="text" id="pUnit" class="form-control" value="${escapeHtml(prod?.unit_label || 'Unit')}" style="max-width:90px;" />
            </div>
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">Description</label>
          <textarea id="pDesc" class="form-control" rows="2">${escapeHtml(prod?.description || '')}</textarea>
        </div>
        <div class="form-group">
          <label class="form-label">Upload Product Image (JPG, PNG, WEBP)</label>
          <input type="file" id="pImageFile" accept="image/jpeg,image/png,image/webp,image/gif" class="form-control" />
          <img id="pImagePreview" src="${prod?.image_url ? safeImgUrl(prod.image_url) : ''}" class="${prod?.image_url ? '' : 'hidden'}" style="margin-top:8px; height:72px; border-radius:8px; border:1px solid var(--red-100);" alt="Preview" />
        </div>
        <div class="form-group">
          <label style="display:flex; align-items:center; gap:8px; font-size:13.5px;">
            <input type="checkbox" id="pActive" ${prod ? (prod.is_active ? 'checked' : '') : 'checked'} style="accent-color:#DC2626;" />
            <span>Active in Salesperson Catalog</span>
          </label>
        </div>
        <button type="submit" class="btn btn-primary btn-block">${isEdit ? 'Save Product' : 'Add Product to Catalog'}</button>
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

    $('prodForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData();
      fd.append('name', $('pName').value.trim());
      fd.append('sku', $('pSku').value.trim());
      fd.append('category_id', $('pCat').value);
      fd.append('unit_price', $('pPrice').value);
      fd.append('unit_label', $('pUnit').value.trim() || 'Unit');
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
        showToast(err.message, true);
      }
    });
  }

  function renderCategoriesTable() {
    $('categoriesTableBody').innerHTML = state.categories
      .map((c) => `
        <tr>
          <td><strong>${escapeHtml(c.name)}</strong></td>
          <td>${escapeHtml(c.description || '-')}</td>
          <td>${Number(c.product_count || 0)}</td>
          <td>
            <button type="button" class="btn btn-outline btn-sm edit-cat-btn" data-id="${c.id}">Edit</button>
            <button type="button" class="btn btn-secondary btn-sm del-cat-btn" data-id="${c.id}">Delete</button>
          </td>
        </tr>
      `)
      .join('');

    document.querySelectorAll('.edit-cat-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const c = state.categories.find((x) => x.id === Number(b.dataset.id));
        if (c) openCategoryModal(c);
      });
    });

    document.querySelectorAll('.del-cat-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const c = state.categories.find((x) => x.id === Number(b.dataset.id));
        if (!c) return;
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
    });
  }

  $('openNewCategoryBtn').addEventListener('click', () => openCategoryModal(null));

  function openCategoryModal(cat) {
    const isEdit = !!cat;
    openModal(isEdit ? 'Edit Category' : 'Add Product Category', `
      <form id="catForm">
        <div class="form-group">
          <label class="form-label">Category Name <span class="req">*</span></label>
          <input type="text" id="catName" class="form-control" value="${escapeHtml(cat?.name || '')}" required />
        </div>
        <div class="form-group">
          <label class="form-label">Description</label>
          <textarea id="catDesc" class="form-control" rows="2">${escapeHtml(cat?.description || '')}</textarea>
        </div>
        <button type="submit" class="btn btn-primary btn-block">Save Category</button>
      </form>
    `);

    $('catForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const payload = { name: $('catName').value.trim(), description: $('catDesc').value.trim() };
      try {
        if (isEdit) await api(`/api/categories/${cat.id}`, { method: 'PUT', body: JSON.stringify(payload) });
        else await api('/api/categories', { method: 'POST', body: JSON.stringify(payload) });
        showToast('Category saved');
        closeModal();
        loadProductsAndCategories();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  }

  // 6. WHATSAPP MANAGEMENT
  document.querySelectorAll('[data-watab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-watab]').forEach((b) => b.classList.toggle('active', b === btn));
      ['templates', 'logs', 'settings'].forEach((t) => {
        $(`wa${t.charAt(0).toUpperCase() + t.slice(1)}Pane`).classList.toggle('hidden', btn.dataset.watab !== t);
      });
    });
  });

  async function loadWhatsAppCenter() {
    const [tplRes, logRes, setRes] = await Promise.all([
      api('/api/whatsapp/templates'),
      api(`/api/whatsapp/logs${$('waLogStatusFilter').value ? '?status=' + $('waLogStatusFilter').value : ''}`),
      api('/api/whatsapp/settings'),
    ]);

    state.templates = tplRes.templates || [];
    state.waLogs = logRes.logs || [];

    $('waTemplatesGrid').innerHTML = state.templates
      .map((t) => `
        <div class="card">
          <div class="card-header">
            <div>
              <strong>${escapeHtml(t.name)}</strong>
              <div style="font-size:11.5px; color:var(--gray-500);">Meta Code: <code>${escapeHtml(t.meta_template_name)}</code></div>
            </div>
            <div style="display:flex; gap:6px;">
              ${t.is_default ? '<span class="badge badge-red">DEFAULT</span>' : ''}
              <span class="badge badge-green">${escapeHtml(t.approval_status.toUpperCase())}</span>
            </div>
          </div>
          <div class="card-body">
            <div style="white-space:pre-wrap; font-size:13px; background:var(--red-50); padding:12px; border-radius:8px; border:1px solid var(--red-100); margin-bottom:12px;">${escapeHtml(t.body)}</div>
            <div style="display:flex; gap:8px;">
              <button type="button" class="btn btn-outline btn-sm edit-tpl-btn" data-id="${t.id}">Edit Template</button>
              ${!t.is_default ? `<button type="button" class="btn btn-secondary btn-sm set-default-tpl-btn" data-id="${t.id}">Set Default</button>` : ''}
            </div>
          </div>
        </div>
      `)
      .join('');

    document.querySelectorAll('.edit-tpl-btn').forEach((b) => {
      b.addEventListener('click', () => {
        const tpl = state.templates.find((x) => x.id === Number(b.dataset.id));
        if (tpl) openTemplateModal(tpl);
      });
    });

    document.querySelectorAll('.set-default-tpl-btn').forEach((b) => {
      b.addEventListener('click', async () => {
        await api(`/api/whatsapp/templates/${b.dataset.id}`, {
          method: 'PUT',
          body: JSON.stringify({ is_default: true }),
        });
        showToast('Default WhatsApp template updated');
        loadWhatsAppCenter();
      });
    });

    $('waLogsTableBody').innerHTML = state.waLogs
      .map((l) => `
        <tr>
          <td><strong>${escapeHtml(l.enquiry_code)}</strong><div style="font-size:11.5px; color:var(--gray-500);">${escapeHtml(l.company_name)}</div></td>
          <td><strong>${escapeHtml(l.recipient_name)}</strong><div style="font-size:12px;">${escapeHtml(l.recipient_phone)}</div></td>
          <td style="max-width:340px;">
            <div style="font-size:11.5px; color:var(--red-700); font-weight:700;">${escapeHtml(l.template_name || 'Default')}</div>
            <div style="font-size:12px; color:var(--gray-700); white-space:pre-wrap;">${escapeHtml(l.message_body.slice(0, 140))}${l.message_body.length > 140 ? '...' : ''}</div>
          </td>
          <td><span class="badge badge-gray">${escapeHtml(l.mode.toUpperCase())}</span></td>
          <td><span class="badge ${waBadgeClass(l.delivery_status)}">${escapeHtml(l.delivery_status.toUpperCase())}</span></td>
          <td style="font-size:12px;">${escapeHtml((l.sent_at || '').slice(0, 16))}</td>
          <td>
            <div style="display:flex; gap:4px;">
              <button type="button" class="btn btn-outline btn-sm wa-sim-btn" data-id="${l.id}" data-st="delivered">Delivered</button>
              <button type="button" class="btn btn-primary btn-sm wa-sim-btn" data-id="${l.id}" data-st="read">Read</button>
            </div>
          </td>
        </tr>
      `)
      .join('') || '<tr><td colspan="7" style="text-align:center;">No WhatsApp messages logged yet.</td></tr>';

    document.querySelectorAll('.wa-sim-btn').forEach((b) => {
      b.addEventListener('click', async () => {
        await api(`/api/whatsapp/logs/${b.dataset.id}/status`, {
          method: 'POST',
          body: JSON.stringify({ status: b.dataset.st }),
        });
        showToast(`Status updated to ${b.dataset.st.toUpperCase()}`);
        loadWhatsAppCenter();
      });
    });

    const s = setRes.settings || {};
    $('setCompanyName').value = s.company_name || '';
    $('setWaMode').value = s.whatsapp_mode || 'sandbox';
    $('setWaPhoneId').value = s.whatsapp_phone_number_id || '';
    $('setWaAutoSend').value = s.whatsapp_auto_send || 'true';
  }

  $('waLogStatusFilter').addEventListener('change', loadWhatsAppCenter);

  $('openNewTemplateBtn').addEventListener('click', () => openTemplateModal(null));

  function openTemplateModal(tpl) {
    const isEdit = !!tpl;
    const vars = ['[Customer Name]', '[Company Name]', '[Exhibition Name]', '[Enquiry ID]', '[Products]', '[Salesperson Name]'];
    const defaultBody = tpl?.body || 'Hello [Customer Name],\n\nThank you for visiting [Company Name] at [Exhibition Name].\n\nWe appreciate your interest in our products. Our team will contact you shortly.\n\nRegards,\n[Company Name]';

    openModal(isEdit ? `Edit Template: ${tpl.name}` : 'Create WhatsApp Template', `
      <form id="tplForm">
        <div class="grid-2">
          <div class="form-group">
            <label class="form-label">Template Title <span class="req">*</span></label>
            <input type="text" id="tplName" class="form-control" value="${escapeHtml(tpl?.name || '')}" required />
          </div>
          <div class="form-group">
            <label class="form-label">Meta Template Code</label>
            <input type="text" id="tplMeta" class="form-control" value="${escapeHtml(tpl?.meta_template_name || '')}" placeholder="e.g. exhibition_welcome" />
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">Click to Insert Dynamic Variables</label>
          <div>${vars.map((v) => `<span class="var-chip" data-var="${v}">${v}</span>`).join('')}</div>
        </div>
        <div class="form-group">
          <label class="form-label">Message Body <span class="req">*</span></label>
          <textarea id="tplBody" class="form-control" rows="5" required>${escapeHtml(defaultBody)}</textarea>
        </div>
        <div class="form-group">
          <label class="form-label">Live Visitor WhatsApp Preview</label>
          <div class="wa-live-bubble" id="tplLivePreview"></div>
        </div>
        <div class="form-group">
          <label style="display:flex; align-items:center; gap:8px; font-size:13.5px;">
            <input type="checkbox" id="tplDefault" ${tpl?.is_default ? 'checked' : ''} style="accent-color:#DC2626;" />
            <span>Set as Default Auto-Send Template</span>
          </label>
        </div>
        <button type="submit" class="btn btn-primary btn-block">${isEdit ? 'Save Template' : 'Create Template'}</button>
      </form>
    `);

    const updateLivePreview = () => {
      const sample = $('tplBody').value
        .split('[Customer Name]').join('Rajesh Verma')
        .split('[Company Name]').join($('companyBrandLabel').textContent || 'Apex Industrial Solutions')
        .split('[Exhibition Name]').join('IND-TECH Expo 2026')
        .split('[Enquiry ID]').join('ENQ-2026-1099')
        .split('[Products]').join('ProPLC X500, SmartTouch HMI')
        .split('[Salesperson Name]').join('Rahul Sharma');
      $('tplLivePreview').textContent = sample;
    };
    updateLivePreview();
    $('tplBody').addEventListener('input', updateLivePreview);

    document.querySelectorAll('.var-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        const ta = $('tplBody');
        const start = ta.selectionStart || ta.value.length;
        ta.value = ta.value.slice(0, start) + chip.dataset.var + ta.value.slice(ta.selectionEnd || start);
        ta.focus();
        updateLivePreview();
      });
    });

    $('tplForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const payload = {
        name: $('tplName').value.trim(),
        meta_template_name: $('tplMeta').value.trim(),
        body: $('tplBody').value.trim(),
        is_default: $('tplDefault').checked,
      };
      try {
        if (isEdit) await api(`/api/whatsapp/templates/${tpl.id}`, { method: 'PUT', body: JSON.stringify(payload) });
        else await api('/api/whatsapp/templates', { method: 'POST', body: JSON.stringify(payload) });
        showToast('WhatsApp template saved');
        closeModal();
        loadWhatsAppCenter();
      } catch (err) {
        showToast(err.message, true);
      }
    });
  }

  $('waSettingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/whatsapp/settings', {
        method: 'PUT',
        body: JSON.stringify({
          company_name: $('setCompanyName').value.trim(),
          whatsapp_mode: $('setWaMode').value,
          whatsapp_phone_number_id: $('setWaPhoneId').value.trim(),
          whatsapp_auto_send: $('setWaAutoSend').value,
        }),
      });
      $('companyBrandLabel').textContent = $('setCompanyName').value.trim();
      showToast('WhatsApp & brand settings saved');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  // 7. REPORTS & ANALYTICS
  async function loadReports() {
    const params = new URLSearchParams();
    if ($('repExhibitionFilter').value) params.set('exhibitionId', $('repExhibitionFilter').value);
    if ($('repDateFrom').value) params.set('dateFrom', $('repDateFrom').value);
    if ($('repDateTo').value) params.set('dateTo', $('repDateTo').value);
    const qs = params.toString();

    const data = await api(`/api/reports/analytics${qs ? '?' + qs : ''}`);

    $('repSalesTableBody').innerHTML = (data.bySalesperson || [])
      .map((r) => `<tr><td><strong>${escapeHtml(r.name)}</strong></td><td><strong>${Number(r.enquiry_count)}</strong></td><td>${Number(r.qr_count || 0)}</td><td>${Number(r.ocr_count || 0)}</td><td>${Number(r.manual_count || 0)}</td></tr>`)
      .join('');

    $('repExTableBody').innerHTML = (data.byExhibition || [])
      .map((r) => `<tr><td><strong>${escapeHtml(r.name)}</strong></td><td>${escapeHtml(r.city)}</td><td>${Number(r.active_reps || 0)}</td><td><strong>${Number(r.enquiry_count)}</strong></td></tr>`)
      .join('');

    $('repProdTableBody').innerHTML = (data.byProduct || [])
      .map((r) => `<tr><td><strong>${escapeHtml(r.name)}</strong></td><td>${escapeHtml(r.category_name)}</td><td><strong>${Number(r.enquiry_count)}</strong></td><td>${Number(r.total_quantity)}</td></tr>`)
      .join('');

    renderBars(
      $('repDailyBars'),
      (data.dailyStats || []).map((d) => ({ label: d.day, value: Number(d.enquiry_count), extra: `${d.enquiry_count} enquiries` }))
    );

    renderBars(
      $('repMonthlyBars'),
      (data.monthlyStats || []).map((m) => ({ label: m.month, value: Number(m.enquiry_count), extra: `${m.enquiry_count} enquiries` }))
    );
  }

  $('applyReportFilterBtn').addEventListener('click', loadReports);
  $('exportAnalyticsExcelBtn').addEventListener('click', () => {
    downloadExcel('/api/reports/export/excel', `exhibition-analytics-${new Date().toISOString().slice(0, 10)}.xlsx`);
  });

  bootstrap();
})();
