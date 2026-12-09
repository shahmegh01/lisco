(() => {
  const STORAGE_KEY = 'leadpro_sales_token';

  const state = {
    token: localStorage.getItem(STORAGE_KEY) || '',
    user: null,
    exhibitions: [],
    categories: [],
    products: [],
    selectedCategory: '',
    searchQuery: '',
    selectedProducts: new Map(), // productId -> { product, quantity, requirement_notes }
    scanMode: 'ocr', // 'ocr' | 'qr' | 'manual'
    scanMethodUsed: 'manual',
    rawScanText: '',
    currentStep: 2,
    cameraStream: null,
    qrLoopTimer: null,
    myEnquiries: [],
  };

  // Register Service Worker for PWA
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  const $ = (id) => document.getElementById(id);

  function showToast(message, isError = false) {
    const container = $('toastContainer');
    const toast = document.createElement('div');
    toast.className = `toast ${isError ? 'error' : ''}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => toast.remove(), 3500);
  }

  async function api(path, options = {}) {
    const headers = options.headers ? { ...options.headers } : {};
    if (state.token) {
      headers.Authorization = `Bearer ${state.token}`;
    }
    if (!(options.body instanceof FormData) && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const resp = await fetch(path, { ...options, headers });
    const data = await resp.json().catch(() => ({}));
    if (resp.status === 401 && state.token && !path.includes('/api/auth/login')) {
      state.token = '';
      localStorage.removeItem(STORAGE_KEY);
      showLogin();
      throw new Error(data.error || 'Session expired. Please sign in again.');
    }
    if (!resp.ok) {
      throw new Error(data.error || `Request failed (${resp.status})`);
    }
    return data;
  }

  // Auth & Initialization
  async function bootstrap() {
    if (!state.token) {
      showLogin();
      return;
    }
    try {
      const data = await api('/api/auth/me');
      onAuthenticated(data);
    } catch {
      state.token = '';
      localStorage.removeItem(STORAGE_KEY);
      showLogin();
    }
  }

  function showLogin() {
    stopCamera();
    $('loginView').classList.remove('hidden');
    $('workspaceView').classList.add('hidden');
    $('bottomNav').classList.add('hidden');
    $('logoutBtn').classList.add('hidden');
    $('headerSub').textContent = 'Salesperson Mobile Portal';
  }

  async function onAuthenticated(data) {
    state.user = data.user;
    state.exhibitions = data.exhibitions || [];
    $('loginView').classList.add('hidden');
    $('workspaceView').classList.remove('hidden');
    $('bottomNav').classList.remove('hidden');
    $('logoutBtn').classList.remove('hidden');
    $('headerSub').textContent = `${data.companyName || 'Exhibition'} • Stall App`;
    $('salespersonNameBadge').textContent = data.user.name;

    const select = $('activeExhibitionSelect');
    select.innerHTML = '';
    if (state.exhibitions.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No Active Exhibition';
      select.appendChild(opt);
    } else {
      state.exhibitions.forEach((ex) => {
        const opt = document.createElement('option');
        opt.value = ex.id;
        opt.textContent = `${ex.name} (${ex.city || ex.code})`;
        if (ex.id === data.user.assigned_exhibition_id) opt.selected = true;
        select.appendChild(opt);
      });
    }

    await Promise.all([loadCatalog(), loadMyEnquiries()]);
    goToStep(2);
  }

  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const identifier = $('loginIdentifier').value.trim();
    const password = $('loginPassword').value;
    const btn = $('loginSubmitBtn');
    btn.disabled = true;
    btn.textContent = 'Signing in...';
    try {
      const data = await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ identifier, password }),
      });
      state.token = data.token;
      localStorage.setItem(STORAGE_KEY, data.token);
      await onAuthenticated(data);
      showToast(`Welcome, ${data.user.name}!`);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Sign In to Stall App';
    }
  });

  document.querySelectorAll('.demo-login-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('loginIdentifier').value = btn.dataset.user;
      $('loginPassword').value = 'sales123';
      $('loginForm').dispatchEvent(new Event('submit'));
    });
  });

  $('logoutBtn').addEventListener('click', () => {
    state.token = '';
    localStorage.removeItem(STORAGE_KEY);
    showLogin();
    showToast('Logged out successfully');
  });

  // Stepper Navigation
  function goToStep(stepNum) {
    state.currentStep = stepNum;
    [2, 3, 4, 5, 6].forEach((n) => {
      const pane = $(`step${n}Pane`);
      if (pane) pane.classList.toggle('hidden', n !== stepNum);
    });

    if (stepNum !== 2) {
      stopCamera();
    }

    document.querySelectorAll('.step-pill').forEach((pill) => {
      const s = Number(pill.dataset.step);
      pill.classList.remove('active', 'done');
      if (s === stepNum) pill.classList.add('active');
      else if (s < stepNum) pill.classList.add('done');
    });

    if (stepNum === 3) {
      $('scanMethodBadge').textContent = state.scanMethodUsed.toUpperCase();
    }
    if (stepNum === 5) {
      renderSummary();
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  document.querySelectorAll('.step-pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      const target = Number(pill.dataset.step);
      if (state.currentStep === 6) return;
      if (target <= state.currentStep) goToStep(target);
    });
  });

  // Bottom Navigation Tabs
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.tab;
      document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b === btn));
      $('captureTab').classList.toggle('hidden', tab !== 'capture');
      $('historyTab').classList.toggle('hidden', tab !== 'history');
      if (tab === 'history') loadMyEnquiries();
    });
  });

  // Step 2: Camera, QR & OCR Scanning
  document.querySelectorAll('.scan-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.scan-tab').forEach((t) => t.classList.toggle('active', t === tab));
      state.scanMode = tab.dataset.mode;
      if (state.scanMode === 'manual') {
        stopCamera();
        state.scanMethodUsed = 'manual';
        goToStep(3);
      } else if (state.cameraStream) {
        if (state.scanMode === 'qr') {
          setScanStatus('Point camera at visitor QR code...');
          startQrScanLoop();
        } else {
          if (state.qrLoopTimer) {
            cancelAnimationFrame(state.qrLoopTimer);
            state.qrLoopTimer = null;
          }
          setScanStatus('Align visiting card inside the frame and tap <strong>Capture &amp; Read Card</strong>.');
        }
      }
    });
  });

  function setScanStatus(msg, isError = false) {
    const box = $('scanStatusBox');
    box.classList.remove('hidden');
    box.style.color = isError ? '#991B1B' : '#1F2937';
    box.innerHTML = msg;
  }

  function stopCamera() {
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
    }
    $('startCameraBtn').textContent = 'Start Camera';
  }

  $('startCameraBtn').addEventListener('click', async () => {
    if (state.cameraStream) {
      stopCamera();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment' },
      });
      state.cameraStream = stream;
      const video = $('cameraVideo');
      video.srcObject = stream;
      await video.play();
      $('cameraPlaceholder').classList.add('hidden');
      $('previewImage').classList.add('hidden');
      video.classList.remove('hidden');
      $('startCameraBtn').textContent = 'Stop Camera';
      $('captureOcrBtn').classList.remove('hidden');

      if (state.scanMode === 'qr') {
        setScanStatus('Point camera at visitor QR code...');
        startQrScanLoop();
      } else {
        setScanStatus('Align visiting card inside the frame and tap <strong>Capture &amp; Read Card</strong>.');
      }
    } catch (err) {
      showToast('Camera unavailable — please upload a card image or use Demo Cards.', true);
      setScanStatus('Camera access unavailable on this device/browser. Use <strong>Upload Image</strong> or <strong>Demo Test Cards</strong> below.', true);
    }
  });

  function startQrScanLoop() {
    const video = $('cameraVideo');
    const canvas = $('scanCanvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    const tick = async () => {
      if (!state.cameraStream || state.scanMode !== 'qr') return;
      if (video.readyState === video.HAVE_ENOUGH_DATA) {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        if (typeof window.jsQR === 'function') {
          const code = window.jsQR(imageData.data, imageData.width, imageData.height, {
            inversionAttempts: 'attemptBoth',
          });
          if (code && code.data) {
            stopCamera();
            await handleDecodedText(code.data, 'qr');
            return;
          }
        }
      }
      state.qrLoopTimer = requestAnimationFrame(tick);
    };
    state.qrLoopTimer = requestAnimationFrame(tick);
  }

  $('captureOcrBtn').addEventListener('click', async () => {
    const video = $('cameraVideo');
    if (!video.videoWidth) return;
    const canvas = $('scanCanvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);

    const dataUrl = canvas.toDataURL('image/png');
    $('previewImage').src = dataUrl;
    $('previewImage').classList.remove('hidden');
    stopCamera();

    canvas.toBlob(async (blob) => {
      if (blob) await runImageExtraction(blob);
    }, 'image/png');
  });

  $('cardFileInput').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      $('previewImage').src = reader.result;
      $('previewImage').classList.remove('hidden');
      $('cameraPlaceholder').classList.add('hidden');
    };
    reader.readAsDataURL(file);

    await runImageExtraction(file);
    e.target.value = '';
  });

  async function tryQrOnImage(blobOrFile) {
    if (typeof window.jsQR !== 'function') return null;
    const imgUrl = URL.createObjectURL(blobOrFile);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = reject;
        el.src = imgUrl;
      });
      const canvas = $('scanCanvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const maxDim = Math.max(img.width, img.height);
      const targetSizes = maxDim > 1400 ? [1200, 800, maxDim] : [maxDim, 800];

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
    } finally {
      URL.revokeObjectURL(imgUrl);
    }
  }

  async function runImageExtraction(blobOrFile) {
    setScanStatus('Analyzing business card image (checking QR &amp; running OCR)...');

    try {
      // First check if image contains a QR code
      const qrText = await tryQrOnImage(blobOrFile);
      if (qrText) {
        await handleDecodedText(qrText, 'qr');
        return;
      }

      if (state.scanMode === 'qr') {
        setScanStatus('No QR code detected in this image. Switching to OCR text extraction...');
      }

      const formData = new FormData();
      formData.append('cardImage', blobOrFile, 'visiting-card.png');
      const result = await api('/api/scan/ocr-image', {
        method: 'POST',
        body: formData,
      });

      state.scanMethodUsed = 'ocr';
      state.rawScanText = result.rawText || '';
      applyExtractedFields(result.fields || {}, 'ocr', result.rawText || '');
      setScanStatus('<strong>OCR Extraction Complete!</strong> Moving to visitor review form...');
      showToast('Business card details extracted via OCR');
      setTimeout(() => goToStep(3), 450);
    } catch (err) {
      setScanStatus(`Could not extract text automatically: ${err.message}`, true);
      showToast(err.message, true);
    }
  }

  async function handleDecodedText(rawText, method) {
    state.scanMethodUsed = method;
    state.rawScanText = rawText;
    setScanStatus(`<strong>${method.toUpperCase()} detected!</strong> Extracting &amp; auto-crawling details...`);
    try {
      const result = await api('/api/scan/parse-text', {
        method: 'POST',
        body: JSON.stringify({ rawText, mode: method }),
      });
      applyExtractedFields(result.fields || {}, method, rawText, result);
      if (result.crawled) {
        setScanStatus(`<strong>QR Link Auto-Crawled!</strong> Extracted contact details from URL.`);
        showToast('QR link crawled and details auto-filled!');
      } else if (result.crawlWarning) {
        setScanStatus(escapeHtml(result.crawlWarning), true);
        showToast('QR scanned — please verify or fill remaining fields');
      } else {
        setScanStatus(`<strong>${method.toUpperCase()} Scan Complete!</strong> Extracted contact details.`);
        showToast('Visitor details auto-filled!');
      }
      setTimeout(() => goToStep(3), 350);
    } catch (err) {
      showToast(err.message, true);
    }
  }

  function applyExtractedFields(fields, method, rawText = '', meta = {}) {
    const map = [
      ['vContactName', 'tagContactName', fields.contactName],
      ['vCompanyName', 'tagCompanyName', fields.companyName],
      ['vMobile', 'tagMobile', fields.mobile],
      ['vEmail', 'tagEmail', fields.email],
      ['vDesignation', 'tagDesignation', fields.designation],
      ['vWebsite', 'tagWebsite', fields.website],
      ['vAddress', 'tagAddress', fields.address],
    ];
    map.forEach(([inputId, tagId, val]) => {
      $(inputId).value = val || '';
      if (val) {
        $(tagId).classList.remove('hidden');
      } else {
        $(tagId).classList.add('hidden');
      }
    });
    if (rawText) {
      $('rawScanSummaryBox').classList.remove('hidden');
      $('rawScanSummaryTitle').textContent = meta.crawled
        ? `Auto-Crawled QR Link (${meta.sourceType || 'url'})`
        : (meta.crawlWarning ? 'QR Link Notice' : `${method.toUpperCase()} Raw Scanned Data`);
      $('rawScanSummaryText').textContent = meta.crawlWarning ? `${meta.crawlWarning}\nRaw: ${rawText}` : rawText;
    } else {
      $('rawScanSummaryBox').classList.add('hidden');
    }
    state.scanMethodUsed = method;
  }

  // Demo Cards for instant testing without physical visiting card
  $('demoOcrCardBtn').addEventListener('click', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 960;
    canvas.height = 540;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#DC2626';
    ctx.fillRect(0, 0, 28, canvas.height);
    ctx.fillStyle = '#111827';
    ctx.font = 'bold 42px Arial';
    ctx.fillText('VORTEX PRECISION INDUSTRIES PVT LTD', 64, 95);
    ctx.fillStyle = '#DC2626';
    ctx.font = 'bold 34px Arial';
    ctx.fillText('Rohan Kulkarni', 64, 185);
    ctx.fillStyle = '#374151';
    ctx.font = '26px Arial';
    ctx.fillText('Head of Procurement', 64, 230);
    ctx.fillStyle = '#111827';
    ctx.font = '26px Arial';
    ctx.fillText('Mobile: +91 9820554321', 64, 305);
    ctx.fillText('Email: rohan.kulkarni@vortexind.in', 64, 350);
    ctx.fillText('Web: www.vortexind.in', 64, 395);
    ctx.fillText('Plot 44, Chakan MIDC Phase 2, Pune 410501', 64, 450);

    const dataUrl = canvas.toDataURL('image/png');
    $('previewImage').src = dataUrl;
    $('previewImage').classList.remove('hidden');
    $('cameraPlaceholder').classList.add('hidden');

    canvas.toBlob(async (blob) => {
      if (blob) await runImageExtraction(blob);
    }, 'image/png');
  });

  $('demoQrCardBtn').addEventListener('click', async () => {
    const sampleVCard = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'FN:Sneha Deshpande',
      'ORG:Mechatronix Automation Systems',
      'TITLE:Director of Engineering',
      'TEL;TYPE=CELL:+919845112299',
      'EMAIL:sneha@mechatronix.co.in',
      'URL:https://mechatronix.co.in',
      'ADR:;;Unit 12, Electronic City Phase 1;Bengaluru;KA;560100;India',
      'END:VCARD',
    ].join('\n');
    await handleDecodedText(sampleVCard, 'qr');
  });

  $('parseManualQrBtn').addEventListener('click', async () => {
    const raw = $('manualQrTextInput').value.trim();
    if (!raw) {
      showToast('Paste a QR URL or card text first', true);
      return;
    }
    await handleDecodedText(raw, 'qr');
  });

  $('fetchWebsiteBtn').addEventListener('click', async () => {
    const rawUrl = $('vWebsite').value.trim();
    if (!rawUrl) {
      showToast('Enter a website URL first', true);
      return;
    }
    const btn = $('fetchWebsiteBtn');
    btn.disabled = true;
    btn.textContent = '...';
    try {
      const res = await api('/api/scan/parse-text', {
        method: 'POST',
        body: JSON.stringify({ rawText: rawUrl, mode: 'qr' }),
      });
      const f = res.fields || {};
      const fillIfEmpty = (inputId, tagId, val) => {
        if (val && !$(inputId).value.trim()) {
          $(inputId).value = val;
          $(tagId).classList.remove('hidden');
        }
      };
      fillIfEmpty('vCompanyName', 'tagCompanyName', f.companyName);
      fillIfEmpty('vContactName', 'tagContactName', f.contactName);
      fillIfEmpty('vMobile', 'tagMobile', f.mobile);
      fillIfEmpty('vEmail', 'tagEmail', f.email);
      fillIfEmpty('vDesignation', 'tagDesignation', f.designation);
      fillIfEmpty('vAddress', 'tagAddress', f.address);
      if (f.website) {
        $('vWebsite').value = f.website;
        $('tagWebsite').classList.remove('hidden');
      }
      if (res.crawled) showToast('Website details fetched!');
      else if (res.crawlWarning) showToast(res.crawlWarning, true);
      else showToast('Parsed available details from URL');
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Fetch';
    }
  });

  $('goToStep3Btn').addEventListener('click', () => goToStep(3));
  $('backToStep2Btn').addEventListener('click', () => goToStep(2));

  $('goToStep4Btn').addEventListener('click', () => {
    const name = $('vContactName').value.trim();
    const company = $('vCompanyName').value.trim();
    const mobile = $('vMobile').value.trim();
    if (!name || !company || !mobile) {
      showToast('Please enter Contact Name, Company Name, and Mobile Number', true);
      return;
    }
    goToStep(4);
  });

  $('backToStep3Btn').addEventListener('click', () => goToStep(3));
  $('backToStep4Btn').addEventListener('click', () => goToStep(4));

  // Step 4: Catalog & Product Selection
  async function loadCatalog() {
    const [catData, prodData] = await Promise.all([
      api('/api/categories'),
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
    allPill.className = `cat-pill ${state.selectedCategory === '' ? 'active' : ''}`;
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
      btn.className = `cat-pill ${String(state.selectedCategory) === String(c.id) ? 'active' : ''}`;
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
      container.innerHTML = '<div class="card"><div class="card-body" style="text-align:center; color:var(--gray-500);">No matching products found.</div></div>';
      updateSelectedCount();
      return;
    }

    container.innerHTML = '';
    filtered.forEach((p) => {
      const sel = state.selectedProducts.get(p.id);
      const card = document.createElement('div');
      card.className = `product-item ${sel ? 'selected' : ''}`;

      const imgSrc = safeImgUrl(p.image_url);
      card.innerHTML = `
        <img src="${imgSrc}" class="product-thumb" alt="${escapeHtml(p.name)}" />
        <div style="flex:1; min-width:0;">
          <div style="display:flex; align-items:flex-start; justify-content:space-between; gap:8px;">
            <div>
              <div style="font-weight:700; font-size:14px;">${escapeHtml(p.name)}</div>
              <div style="font-size:11.5px; color:var(--gray-500);">${escapeHtml(p.category_name || 'General')} &bull; SKU: ${escapeHtml(p.sku)}</div>
            </div>
            <button type="button" class="btn btn-sm ${sel ? 'btn-primary' : 'btn-outline'} toggle-prod-btn">
              ${sel ? '✓ Selected' : '+ Select'}
            </button>
          </div>
          <div style="font-size:12px; color:var(--gray-600); margin-top:4px;">${escapeHtml(p.description || '')}</div>
          ${sel ? `
            <div class="qty-row">
              <span style="font-size:12px; font-weight:700;">Qty:</span>
              <button type="button" class="qty-btn qty-dec">-</button>
              <input type="number" min="1" value="${sel.quantity}" class="form-control qty-input" style="width:64px; padding:4px 8px; text-align:center;" />
              <button type="button" class="qty-btn qty-inc">+</button>
              <input type="text" placeholder="Specific requirement..." value="${escapeHtml(sel.requirement_notes)}" class="form-control req-input" style="flex:1; min-width:140px; padding:5px 8px; font-size:12px;" />
            </div>
          ` : ''}
        </div>
      `;

      card.querySelector('.toggle-prod-btn').addEventListener('click', () => {
        if (state.selectedProducts.has(p.id)) {
          state.selectedProducts.delete(p.id);
        } else {
          state.selectedProducts.set(p.id, { product: p, quantity: 1, requirement_notes: '' });
        }
        renderProductList();
      });

      if (sel) {
        card.querySelector('.qty-dec').addEventListener('click', () => {
          sel.quantity = Math.max(1, sel.quantity - 1);
          renderProductList();
        });
        card.querySelector('.qty-inc').addEventListener('click', () => {
          sel.quantity += 1;
          renderProductList();
        });
        card.querySelector('.qty-input').addEventListener('change', (e) => {
          sel.quantity = Math.max(1, Number(e.target.value) || 1);
        });
        card.querySelector('.req-input').addEventListener('input', (e) => {
          sel.requirement_notes = e.target.value;
        });
      }

      container.appendChild(card);
    });

    updateSelectedCount();
  }

  function updateSelectedCount() {
    $('selectedCountBadge').textContent = state.selectedProducts.size;
  }

  $('goToStep5Btn').addEventListener('click', () => {
    if (state.selectedProducts.size === 0) {
      showToast('Please select at least one product of interest', true);
      return;
    }
    goToStep(5);
  });

  // Step 5: Summary & Submit
  function renderSummary() {
    const exSelect = $('activeExhibitionSelect');
    const exText = exSelect.options[exSelect.selectedIndex]?.textContent || 'Exhibition';
    $('summaryVisitorBox').innerHTML = `
      <div><strong>${escapeHtml($('vContactName').value)}</strong> ${$('vDesignation').value ? `(${escapeHtml($('vDesignation').value)})` : ''}</div>
      <div style="color:var(--red-700); font-weight:700;">${escapeHtml($('vCompanyName').value)}</div>
      <div style="margin-top:6px;">📱 ${escapeHtml($('vMobile').value)} ${$('vEmail').value ? ` &bull; ✉️ ${escapeHtml($('vEmail').value)}` : ''}</div>
      ${$('vAddress').value ? `<div style="color:var(--gray-600); font-size:12.5px; margin-top:4px;">📍 ${escapeHtml($('vAddress').value)}</div>` : ''}
      ${$('vNotes').value ? `<div style="color:var(--gray-600); font-size:12.5px; margin-top:4px;">📝 ${escapeHtml($('vNotes').value)}</div>` : ''}
      <div style="margin-top:8px; font-size:12px; color:var(--gray-500);">Exhibition: <strong>${escapeHtml(exText)}</strong> &bull; WhatsApp Consent: <strong>${$('vWhatsappConsent').checked ? 'Yes' : 'No'}</strong></div>
    `;

    const prodItems = Array.from(state.selectedProducts.values());
    $('summaryProductsBox').innerHTML = prodItems
      .map((item) => `
        <div style="padding:6px 0; border-bottom:1px solid var(--gray-100); display:flex; justify-content:space-between; gap:10px;">
          <div>
            <strong>${escapeHtml(item.product.name)}</strong>
            ${item.requirement_notes ? `<div style="font-size:12px; color:var(--gray-600);">Note: ${escapeHtml(item.requirement_notes)}</div>` : ''}
          </div>
          <span class="badge badge-soft-red">Qty: ${item.quantity}</span>
        </div>
      `)
      .join('');
  }

  $('submitEnquiryBtn').addEventListener('click', async () => {
    const btn = $('submitEnquiryBtn');
    btn.disabled = true;
    btn.textContent = 'Submitting & Sending WhatsApp...';

    try {
      const payload = {
        exhibition_id: Number($('activeExhibitionSelect').value) || null,
        company_name: $('vCompanyName').value.trim(),
        contact_name: $('vContactName').value.trim(),
        mobile: $('vMobile').value.trim(),
        email: $('vEmail').value.trim(),
        designation: $('vDesignation').value.trim(),
        website: $('vWebsite').value.trim(),
        address: $('vAddress').value.trim(),
        notes: $('vNotes').value.trim(),
        scan_method: state.scanMethodUsed,
        raw_scan_text: state.rawScanText,
        whatsapp_consent: $('vWhatsappConsent').checked,
        products: Array.from(state.selectedProducts.values()).map((item) => ({
          product_id: item.product.id,
          quantity: item.quantity,
          requirement_notes: item.requirement_notes,
        })),
      };

      const res = await api('/api/enquiries', {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      $('createdEnquiryCode').textContent = res.enquiry.enquiry_code;
      if (res.whatsapp && !res.whatsapp.skipped) {
        $('waStatusBadge').textContent = `${res.whatsapp.deliveryStatus.toUpperCase()} (${res.whatsapp.mode.toUpperCase()})`;
        $('waMessagePreview').textContent = res.whatsapp.messageBody;
        $('waMetaInfo').textContent = `Recipient: ${payload.mobile} • Template: ${res.whatsapp.templateName} • Msg ID: ${res.whatsapp.providerMessageId}`;
      } else {
        $('waStatusBadge').textContent = 'SKIPPED';
        $('waMessagePreview').textContent = res.whatsapp?.reason || 'WhatsApp notification skipped.';
        $('waMetaInfo').textContent = '';
      }

      goToStep(6);
      showToast(`Enquiry ${res.enquiry.enquiry_code} saved!`);
      loadMyEnquiries();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Submit Enquiry';
    }
  });

  $('newEnquiryBtn').addEventListener('click', () => {
    ['vContactName', 'vCompanyName', 'vMobile', 'vEmail', 'vDesignation', 'vWebsite', 'vAddress', 'vNotes'].forEach((id) => {
      $(id).value = '';
    });
    ['tagContactName', 'tagCompanyName', 'tagMobile', 'tagEmail', 'tagDesignation', 'tagWebsite', 'tagAddress'].forEach((id) => {
      $(id).classList.add('hidden');
    });
    $('vWhatsappConsent').checked = true;
    $('previewImage').classList.add('hidden');
    $('cameraPlaceholder').classList.remove('hidden');
    $('scanStatusBox').classList.add('hidden');
    $('rawScanSummaryBox').classList.add('hidden');
    $('manualQrTextInput').value = '';
    state.selectedProducts.clear();
    state.scanMethodUsed = 'manual';
    state.rawScanText = '';
    renderProductList();
    goToStep(2);
  });

  // My Enquiries History
  async function loadMyEnquiries() {
    try {
      const data = await api('/api/enquiries');
      state.myEnquiries = data.enquiries || [];
      const todayStr = new Date().toISOString().slice(0, 10);
      const todayCnt = state.myEnquiries.filter((e) => (e.created_at || '').startsWith(todayStr)).length;
      $('todayCountBadge').textContent = `${todayCnt} Today`;

      const list = $('myEnquiriesList');
      if (state.myEnquiries.length === 0) {
        list.innerHTML = '<div class="card"><div class="card-body" style="text-align:center; color:var(--gray-500);">No enquiries captured yet. Start by scanning a visitor card!</div></div>';
        return;
      }

      list.innerHTML = state.myEnquiries
        .map((e) => `
          <div class="card" style="margin-bottom:10px;">
            <div class="card-body" style="padding:14px;">
              <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:6px;">
                <span class="badge badge-red">${escapeHtml(e.enquiry_code)}</span>
                <span class="badge badge-soft-red">WA: ${escapeHtml((e.whatsapp?.delivery_status || 'none').toUpperCase())}</span>
              </div>
              <div style="font-weight:700; font-size:15px;">${escapeHtml(e.contact_name)} &bull; ${escapeHtml(e.company_name)}</div>
              <div style="font-size:12.5px; color:var(--gray-600); margin:3px 0;">📱 ${escapeHtml(e.mobile)} &bull; ${escapeHtml(e.exhibition_name)}</div>
              <div style="font-size:12px; color:var(--gray-700); margin-top:6px;">
                <strong>Products:</strong> ${(e.products || []).map((p) => `${escapeHtml(p.product_name)} (${p.quantity})`).join(', ')}
              </div>
            </div>
          </div>
        `)
        .join('');
    } catch {
      // Ignore silent refresh error
    }
  }

  $('refreshHistoryBtn').addEventListener('click', loadMyEnquiries);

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
