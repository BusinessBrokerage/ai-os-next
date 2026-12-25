(function () {
  const CATEGORY_LABELS = {
    base_os: 'Base OS',
    kernel: 'Speed & Kernel',
    inference: 'AI Engine',
    engine: 'Core Brain',
    hud: 'Desktop Look',
    voice: 'Offline Voice',
    security: 'Safety Shield',
    custom_repo: 'Custom Layer',
  };

  const FRIENDLY_FIT = {
    FITS_INTERNAL: ['Fits Your PC', 'ok'],
    FITS_EXTERNAL: ['Fits (Ext. Monitor)', 'ok'],
    FITS_CPU_ONLY: ['CPU Only (0 GPU)', 'ok'],
    GATED_RAM: ['Needs 24 GB RAM', 'warn'],
    OVER_VRAM_CAP: ['Too Large for GPU', 'bad'],
  };

  const PRESETS = {
    gaming: {
      label: 'Gaming & Daily AI Laptop',
      enable: ['base-bazzite', 'kernel-sched-ext', 'inference-llamacpp', 'engine-ai-osd', 'hud-hyprland', 'hud-quickshell', 'voice-sherpa-kokoro', 'security-openshell'],
      disable: ['diag-linux-mcp', 'lab-gpu-ext'],
    },
    battery: {
      label: 'Lightweight Battery OS',
      enable: ['base-bazzite', 'kernel-sched-ext', 'engine-ai-osd', 'voice-sherpa-kokoro', 'security-openshell'],
      disable: ['inference-llamacpp', 'hud-hyprland', 'hud-quickshell', 'diag-linux-mcp', 'lab-gpu-ext'],
    },
    workstation: {
      label: 'Heavy Research Workstation',
      enable: ['base-bazzite', 'kernel-sched-ext', 'inference-llamacpp', 'engine-ai-osd', 'hud-hyprland', 'hud-quickshell', 'voice-sherpa-kokoro', 'security-openshell', 'diag-linux-mcp'],
      disable: ['lab-gpu-ext'],
    },
  };

  const CI_ICON = {
    success: 'Γ£ô',
    failure: 'Γ£ò',
    cancelled: 'Γèÿ',
    skipped: 'ΓÇô',
    in_progress: 'ΓùÉ',
    queued: 'Γùï',
    waiting: 'Γùï',
  };

  const CI_STEP_INFO = {
    'Build and push bootc OCI image with GHA layer cache':
      'Running 3 stages: (1) Rust engine (ai-osd / ai-hw-probe / ai-ctl) ΓåÆ (2) llama.cpp CUDA sm_86 + AVX-512 VNNI ΓåÆ (3) bazzite-nvidia-open + bootc container lint ΓåÆ push to ghcr.io.',
    'Free GitHub runner disk space for bootc build':
      'Removing unused runner toolchains so CUDA + Bazzite layers fit safely.',
    'Sign pushed image digest (keyless OIDC)':
      'Signing the published OCI digest with Sigstore Cosign.',
  };

  const LAYER_TITLES = [
    'Layer 0: Telemetry Sensors',
    'Layer 1: Learning & Planning Engine',
    'Layer 2: Model & Compute Routing',
    'Layer 3: Execution & Verification',
  ];

  const NEURAL_FOCUS_GROUPS = {
    before: new Set(['bf-ci', 'bf-tasks', 'bf-boundary', 'ho-iso']),
    after: new Set(['ho-iso', 'ho-models', 'af-services', 'af-ui', 'af-security', 'af-health']),
    safety: new Set(['bf-boundary', 'ho-iso', 'af-security']),
  };

  let currentStep = 1;
  try {
    const saved = Number(localStorage.getItem('ai-os-active-step') || 1);
    if (saved >= 1 && saved <= 4) currentStep = saved;
  } catch (_) {}
  let activeProfile = 'default';
  let activeJobId = null;
  let activeSSE = null;
  const activityHistory = [15];
  const MAX_ACTIVITY_SAMPLES = 30;
  let kbFilter = 'all';
  let kbCache = null;
  let capFilter = 'all';
  let currentTaskFilter = 'open';
  try {
    const savedKb = localStorage.getItem('ai-os-kb-filter');
    if (savedKb && ['all', 'installed', 'available', 'research', 'docs'].includes(savedKb)) kbFilter = savedKb;
    const savedCap = localStorage.getItem('ai-os-cap-filter');
    if (savedCap && ['all', 'sorted', 'needs_verify', 'optional'].includes(savedCap)) capFilter = savedCap;
    const savedTf = localStorage.getItem('ai-os-task-filter');
    if (savedTf && ['open', 'all', 'pending', 'passed', 'escalated'].includes(savedTf)) currentTaskFilter = savedTf;
  } catch (_) {}
  let ciPollEnabled = true;
  let ciPollTimer = null;
  let readinessPollTimer = null;
  let autoScannedThisSession = false;

  let latestState = null;
  let latestReadiness = null;
  let latestRecommendations = [];
  let statePollTimer = null;
  let neuralFilter = 'all';
  let neuralPaused = false;
  let selectedNodeId = null;
  let hoveredNodeId = null;
  let nodeHitBoxes = [];
  let rafId = null;
  let lastAnimTs = 0;
  let animPhase = 0;
  const reducedMotionQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

  const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

  const safeHref = (raw) => {
    const val = String(raw || '').trim();
    if (!val) return '';
    if (val.startsWith('/') && !val.startsWith('//')) return val;
    try {
      const u = new URL(val);
      return (u.protocol === 'https:' || u.protocol === 'http:') ? u.toString() : '';
    } catch {
      return '';
    }
  };
  const SHA_PLACEHOLDER = 'PENDING_STAGE0_PIN';
  function shaMeta(raw, pinnedFlag) {
    const value = String(raw || '').trim();
    if (pinnedFlag === false || !value || value.toUpperCase() === SHA_PLACEHOLDER) {
      return { text: 'Computed at download', cls: '', short: '', pinned: false };
    }
    if (/^[a-fA-F0-9]{64}$/.test(value)) {
      return { text: 'Pinned', cls: 'ok', short: `${value.slice(0, 12)}ΓÇª`, pinned: true };
    }
    return { text: 'Recorded', cls: 'info', short: value.slice(0, 24), pinned: true };
  }
  function friendlyStepStatus(status) {
    const map = {
      ready: ['Ready', 'ok'],
      pending: ['Planned', 'info'],
      blocked: ['Blocked', 'bad'],
      escalate: ['Escalate', 'warn'],
      skip_to_cloud: ['Cloud handoff', 'warn'],
      skip: ['Skipped', 'info'],
      offline: ['Offline', 'bad'],
      done: ['Done', 'ok'],
      passed: ['Passed', 'ok'],
    };
    const hit = map[status];
    return hit ? { label: hit[0], cls: hit[1] } : { label: String(status || 'Unknown'), cls: 'info' };
  }
  const stripScheme = (url) => {
    const s = String(url || '');
    const idx = s.indexOf('://');
    return idx >= 0 ? s.slice(idx + 3) : s;
  };
  const portFromUrl = (url, fallback) => {
    const m = String(url || '').match(/:(\d+)(?:\/|$)/);
    return m ? m[1] : String(fallback);
  };
  // Client-side API cache with short TTL for frequently-polled endpoints
  const API_CACHE_TTL_MS = 2000;
  const apiResponseCache = new Map(); // key -> { expiry, data }
  const inFlightRequests = new Map(); // key -> promise

  function apiCacheKey(url, body) {
    return body !== undefined ? `${url}:${JSON.stringify(body)}` : url;
  }

  async function api(url, body) {
    const key = apiCacheKey(url, body);

    // Return cached response if fresh
    const cached = apiResponseCache.get(key);
    if (cached && Date.now() < cached.expiry) {
      return cached.data;
    }

    // Deduplicate in-flight requests
    const inFlight = inFlightRequests.get(key);
    if (inFlight) {
      return inFlight;
    }

    const opts = body !== undefined
      ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : {};

    const promise = (async () => {
      const res = await fetch(url, opts);
      let data = null;
      try {
        data = await res.json();
      } catch {
        data = { ok: false, error: `HTTP ${res.status}` };
      }
      if (!res.ok && data && typeof data === 'object' && data.ok === undefined) {
        data.ok = false;
        data.error = data.error || `HTTP ${res.status}`;
      }
      // Cache successful GET responses only
      if (body === undefined && res.ok) {
        apiResponseCache.set(key, { expiry: Date.now() + API_CACHE_TTL_MS, data });
      }
      return data;
    })();

    inFlightRequests.set(key, promise);
    try {
      return await promise;
    } finally {
      inFlightRequests.delete(key);
    }
  }

  let toastTimer = null;
  function toast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  function fmtDur(sec) {
    if (sec === null || sec === undefined || Number.isNaN(Number(sec))) return '';
    const s = Math.max(0, Math.floor(Number(sec)));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function applyProVisibility() {
    loadTasks();
  }

  function gotoStep(n, skipHash = false) {
    currentStep = Math.max(1, Math.min(4, Number(n)));
    try { localStorage.setItem('ai-os-active-step', String(currentStep)); } catch (_) {}
    document.querySelectorAll('.nav-tab').forEach((b) => {
      const s = Number(b.dataset.step);
      const isActive = s === currentStep;
      b.classList.toggle('active', isActive);
      b.setAttribute('aria-current', isActive ? 'page' : 'false');
    });
    if (!skipHash) {
      const slug = currentStep === 1 ? 'overview' : (currentStep === 2 ? `before/${localStorage.getItem('ai-os-subtab-before') || 'ci'}` : (currentStep === 3 ? `after/${localStorage.getItem('ai-os-subtab-after') || 'runtime'}` : 'models'));
      if (window.location.hash !== `#${slug}`) history.replaceState(null, '', `#${slug}`);
    }
    document.querySelectorAll('.wizard-step').forEach((sec) => {
      sec.classList.toggle('active', sec.id === `step-${currentStep}`);
    });
    if (currentStep === 1) {
      loadOsReadiness();
      loadTicketStats();
      setTimeout(() => drawNeuralMesh(), 40);
    }
    if (currentStep === 2) {
      loadOsReadiness();
      loadCiStatus();
      loadTasks();
      loadGitHubReady();
      loadGitHubRuns();
      pollSprintLive();
      loadKnowledge();
      loadResearch();
    }
    if (currentStep === 3) {
      loadOsReadiness();
      loadLayers();
      loadVarlinkStatus();
    }
    if (currentStep === 4) {
      loadModels();
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  document.getElementById('stepper').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-step]');
    if (btn) gotoStep(btn.dataset.step);
  });
  function setSubTab(group, tab) {
    if (!group || !tab) return;
    try { localStorage.setItem(`ai-os-subtab-${group}`, tab); } catch (_) {}
    document.querySelectorAll(`.subtab[data-subtab-group="${group}"]`).forEach((b) => {
      const on = b.dataset.subtab === tab;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    document.querySelectorAll(`.subtab-pane[data-subtab-group="${group}"]`).forEach((p) => {
      p.classList.toggle('active', p.dataset.subtabPane === tab);
    });
  }

  document.body.addEventListener('click', (ev) => {
    const st = ev.target.closest('.subtab[data-subtab-group][data-subtab]');
    if (st) setSubTab(st.dataset.subtabGroup, st.dataset.subtab);
    const go = ev.target.closest('[data-goto]');
    if (go) {
      if (go.tagName === 'A') ev.preventDefault();
      gotoStep(go.dataset.goto);
    }
    const cp = ev.target.closest('button[data-copy]');
    if (cp) {
      const src = document.getElementById(cp.dataset.copy);
      if (src && navigator.clipboard) {
        navigator.clipboard.writeText(src.textContent.trim()).then(() => toast('Copied command!'));
      }
    }
  });

  try {
    const savedBefore = localStorage.getItem('ai-os-subtab-before');
    if (savedBefore && ['ci', 'tasks', 'updates'].includes(savedBefore)) setSubTab('before', savedBefore);
    const savedAfter = localStorage.getItem('ai-os-subtab-after');
    if (savedAfter && ['runtime', 'profiles'].includes(savedAfter)) setSubTab('after', savedAfter);
  } catch (_) {}

  function applyHashRoute() {
    const h = (window.location.hash || '').replace(/^#/, '').toLowerCase();
    if (!h) return;
    if (h === 'overview') return gotoStep(1, true);
    if (h.startsWith('before')) {
      const sub = h.split('/')[1];
      if (['ci', 'tasks', 'updates'].includes(sub)) setSubTab('before', sub);
      return gotoStep(2, true);
    }
    if (h.startsWith('after')) {
      const sub = h.split('/')[1];
      if (['runtime', 'profiles'].includes(sub)) setSubTab('after', sub);
      return gotoStep(3, true);
    }
    if (h === 'models') return gotoStep(4, true);
  }
  window.addEventListener('hashchange', applyHashRoute);
  if (window.location.hash) setTimeout(applyHashRoute, 0);

  /* --- Overview & Mission Control Top Bar --- */
  async function loadOverview() {
    const data = await api('/api/overview');
    const sel = document.getElementById('profile-select');
    sel.innerHTML = (data.profiles || ['default']).map(
      (p) => `<option value="${esc(p)}" ${p === activeProfile ? 'selected' : ''}>${esc(p)}</option>`
    ).join('');

    const aiPill = document.getElementById('ai-pill');
    if (aiPill) {
      aiPill.textContent = data.health.healthy ? `Local AI: ${data.model}` : 'Local AI: Standby';
      aiPill.className = 'meta-item ' + (data.health.healthy ? 'ok' : '');
    }
    const footAi = document.getElementById('foot-ai');
    if (footAi && aiPill) footAi.textContent = aiPill.textContent;
    const footProf = document.getElementById('foot-profile');
    if (footProf) footProf.textContent = `Profile: ${activeProfile}`;

    const h = data.host;
    const ramGb = Math.round(h.ram_mb / 1024);
    const vramGb = (h.vram_mb / 1024).toFixed(1).replace(/\.0$/, '');
    const vramUsedPct = Math.min(100, Math.round((Number(h.vram_mb) / 6144) * 100));
    const hwEl = document.getElementById('top-hw-pill');
    if (hwEl) {
      hwEl.textContent = `${ramGb} GB RAM ┬╖ ${vramGb} GB GPU`;
      hwEl.className = 'meta-item tnum';
    }
    const pcTitle = document.querySelector('.pc-title');
    if (pcTitle) pcTitle.textContent = `Your PC: ${ramGb} GB RAM ┬╖ ${h.cpu_threads} threads ┬╖ ${vramGb} GB GPU (${h.gpu_name})`;
    const pcChips = document.getElementById('pc-chips');
    if (pcChips) {
      pcChips.innerHTML = [
        `${ramGb >= 16 ? 'Γ£ô' : 'ΓÇó'} ${ramGb >= 16 ? 'Ready for AI-OS' : 'Use Battery OS preset'}`,
        '0 MB GPU while designing',
      ].map((t) => `<span class="chip ok">${esc(t)}</span>`).join('');
    }

    // GPU VRAM headroom graph
    const gpuTitle = document.getElementById('gpu-title');
    const gpuPct = document.getElementById('gpu-pct-val');
    const gpuFill = document.getElementById('gpu-meter-fill');
    const gpuSub = document.getElementById('gpu-sub');
    const gpuChips = document.getElementById('gpu-chips');
    if (gpuTitle) gpuTitle.textContent = `GPU Memory (${vramGb} / 6 GB)`;
    if (gpuPct) gpuPct.textContent = `${vramUsedPct}%`;
    if (gpuFill) {
      gpuFill.style.width = `${vramUsedPct}%`;
      gpuFill.className = `meter-fill ${vramUsedPct >= 86 ? 'bad' : vramUsedPct >= 72 ? 'warn' : 'ok'}`;
    }
    if (gpuSub) gpuSub.textContent = `${h.gpu_name || 'RTX 3060'} ┬╖ ${vramUsedPct >= 86 ? 'Near 5.3 GB cap' : 'Within safe ceiling'}`;
    if (gpuChips) gpuChips.textContent = 'Internal cap 5,300 MB ┬╖ External cap 4,800 MB';

    const toolEl = document.getElementById('toolchain-chips');
    if (toolEl) {
      toolEl.innerHTML = Object.entries(h.tools || {})
        .map(([name, ok]) => `<span class="chip ${ok ? 'ok' : ''}">${ok ? 'Γ£ô' : 'Γùï'} ${esc(name)}</span>`).join('');
    }

    const epEl = document.getElementById('set-endpoint');
    const modEl = document.getElementById('set-model');
    const cpuEpEl = document.getElementById('set-cpu-endpoint');
    const cpuModEl = document.getElementById('set-cpu-model');
    if (epEl && !epEl.matches(':focus')) epEl.value = stripScheme(data.endpoint || '');
    if (modEl && !modEl.matches(':focus')) modEl.value = data.model || '';
    if (cpuEpEl && !cpuEpEl.matches(':focus')) cpuEpEl.value = stripScheme(data.cpu_endpoint || '');
    if (cpuModEl && !cpuModEl.matches(':focus')) cpuModEl.value = data.cpu_model || '';

    if (data.models_runtime) renderModelsRuntime(data.models_runtime);
    if (data.learning) renderLearningPanel(data.learning);
  }

  /* --- Ticket Pipeline Metrics & Stacked Distribution Bar --- */
  async function loadTicketStats() {
    try {
      const data = await api('/api/ticket-stats');
      const kpis = [
        { key: 'passed', label: 'Passed', cls: 'passed' },
        { key: 'pending', label: 'Pending', cls: 'pending' },
        { key: 'running', label: 'Running', cls: 'running' },
        { key: 'failed', label: 'Failed', cls: 'failed' },
        { key: 'escalated', label: 'Blocked', cls: 'escalated' },
      ];
      const total = kpis.reduce((acc, k) => acc + Math.max(0, Number(data[k.key] || 0)), 0);
      const totalEl = document.getElementById('ticket-total-val');
      if (totalEl) totalEl.textContent = String(total);
      const barEl = document.getElementById('ticket-stacked-bar');
      if (barEl) {
        if (total === 0) {
          barEl.innerHTML = '';
        } else {
          barEl.innerHTML = kpis
            .filter((k) => Number(data[k.key] || 0) > 0)
            .map((k) => `<div class="seg-${k.key}" style="width:${(Number(data[k.key]) / total * 100).toFixed(1)}%" title="${esc(k.label)}: ${esc(data[k.key])}"></div>`)
            .join('');
        }
      }
      const listEl = document.getElementById('ticket-kpis');
      if (listEl) {
        listEl.innerHTML = kpis.map((k) => `
          <span class="ticket-kpi ${k.cls}">
            <span class="val">${esc(data[k.key] ?? 0)}</span>
            <span class="lbl">${esc(k.label)}</span>
          </span>`).join('');
      }
    } catch (_) {
      // ignore transient errors
    }
  }

  /* --- Varlink RPC Status --- */
  async function loadVarlinkStatus() {
    try {
      const data = await api('/api/varlink-status');
      const container = document.getElementById('varlink-pills');
      if (!container || !data.endpoints) return;
      container.innerHTML = data.endpoints.map((e) => `
        <div class="varlink-pill ${e.status === 'active' ? 'active' : ''}">
          <span>${esc(e.name)}</span>
          <span class="state-txt">${e.status === 'active' ? 'Active' : 'Standby'}</span>
        </div>`).join('');
    } catch (_) {
      // ignore transient errors
    }
  }

  /* --- Guided Onboarding --- */
  async function checkOnboarding() {
    try {
      const data = await api('/api/onboarding-state');
      const backdrop = document.getElementById('onboarding-backdrop');
      if (!backdrop) return;
      if (data.onboarded) {
        backdrop.classList.add('hidden');
      } else {
        backdrop.classList.remove('hidden');
      }
    } catch (_) {
      // ignore
    }
  }

  document.getElementById('btn-onboarding-start').addEventListener('click', async () => {
    await api('/api/onboarding-complete', {});
    document.getElementById('onboarding-backdrop').classList.add('hidden');
    toast('Welcome to Mission Control!');
  });

  document.getElementById('btn-onboarding-skip').addEventListener('click', async () => {
    await api('/api/onboarding-complete', {});
    document.getElementById('onboarding-backdrop').classList.add('hidden');
    toast('Onboarding skipped. You can reopen via Ctrl+K ΓåÆ guide.');
  });

  document.getElementById('profile-select').addEventListener('change', (ev) => {
    activeProfile = ev.target.value;
    const footProf = document.getElementById('foot-profile');
    if (footProf) footProf.textContent = `Profile: ${activeProfile}`;
    toast(`Switched to OS profile: ${activeProfile}`);
    loadLayers();
    if (currentStep === 2) {
      loadKnowledge();
      loadResearch();
    }
  });

  // Inline New Profile modal (replaces native window.prompt inside iframe)
  const profileModal = document.getElementById('profile-modal');
  const profileInput = document.getElementById('profile-modal-input');
  const closeProfileModal = () => { if (profileModal) profileModal.classList.add('hidden'); };
  document.getElementById('btn-new-profile').addEventListener('click', () => {
    if (!profileModal) return;
    profileInput.value = '';
    profileModal.classList.remove('hidden');
    profileInput.focus();
  });
  document.getElementById('btn-profile-cancel')?.addEventListener('click', closeProfileModal);
  profileModal?.addEventListener('click', (ev) => { if (ev.target === profileModal) closeProfileModal(); });
  document.getElementById('profile-modal-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const name = (profileInput?.value || '').trim();
    if (!name) return;
    const res = await api('/api/profiles', { name, base_profile: activeProfile });
    if (res.ok) {
      activeProfile = res.profile;
      closeProfileModal();
      await loadOverview();
      await loadLayers();
      toast(`Created OS profile: ${res.profile}`);
    } else {
      toast(res.error || 'Could not create OS profile');
    }
  });

  document.getElementById('preset-grid').addEventListener('click', async (ev) => {
    const card = ev.target.closest('.preset-card');
    if (!card) return;
    const preset = PRESETS[card.dataset.preset];
    if (!preset) return;
    document.querySelectorAll('.preset-card').forEach((c) => c.classList.toggle('active', c === card));
    const current = await api(`/api/layers?profile=${encodeURIComponent(activeProfile)}`);
    const existingIds = new Set((current.layers || []).map((l) => l.id));
    const ops = [];
    for (const id of preset.enable) {
      if (existingIds.has(id)) ops.push(api('/api/layers/toggle', { profile: activeProfile, layer_id: id, enabled: true }));
    }
    for (const id of preset.disable) {
      if (existingIds.has(id)) ops.push(api('/api/layers/toggle', { profile: activeProfile, layer_id: id, enabled: false }));
    }
    await Promise.all(ops);
    await loadLayers();
    await pollState();
    toast(`Applied "${preset.label}" blueprint`);
  });

  document.getElementById('settings-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    const payload = {
      endpoint: f.get('endpoint'),
      model: f.get('model'),
      cpu_endpoint: f.get('cpu_endpoint'),
      cpu_model: f.get('cpu_model'),
    };
    const res = await api('/api/settings', payload);
    document.getElementById('settings-status').textContent = res.ok
      ? `Saved GPU (${res.model}) & CPU (${res.cpu_model || 'LFM3-1.7B-Q4_K_M'}) endpoints`
      : `Error: ${res.error}`;
    await loadOverview();
    await pollState();
  });

  async function runAutodetectGateways(btn) {
    if (btn) btn.disabled = true;
    try {
      const res = await api('/api/settings/autodetect', {});
      const gpuTxt = res.healthy ? `GPU ${res.model} online` : `GPU standby (${res.model})`;
      const cpuTxt = res.cpu_healthy ? `CPU ${res.cpu_model} online` : `CPU standby (${res.cpu_model})`;
      const statusEl = document.getElementById('settings-status');
      if (statusEl) statusEl.textContent = `${gpuTxt} ┬╖ ${cpuTxt}`;
      toast(res.healthy || res.cpu_healthy ? `Detected: ${gpuTxt}, ${cpuTxt}` : 'No local GPU/CPU server detected yet');
      await loadOverview();
      await pollState();
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  document.getElementById('btn-autodetect-ai').addEventListener('click', (ev) => runAutodetectGateways(ev.currentTarget));
  const modelsProbeBtn = document.getElementById('btn-models-autodetect');
  if (modelsProbeBtn) modelsProbeBtn.addEventListener('click', (ev) => runAutodetectGateways(ev.currentTarget));

  /* --- Step 1: Layers --- */
  document.getElementById('btn-toggle-custom-layer').addEventListener('click', () => {
    document.getElementById('custom-layer-drawer').classList.toggle('hidden');
  });

  async function loadLayers() {
    const data = await api(`/api/layers?profile=${encodeURIComponent(activeProfile)}`);
    const warns = data.warnings || [];
    document.getElementById('layer-warnings').innerHTML = warns.map(
      (w) => `<div class="alert ${w.severity === 'error' ? 'error' : ''}">${esc(w.message)}</div>`
    ).join('');

    const layers = data.layers || [];
    const onCount = layers.filter((l) => l.enabled).length;
    document.getElementById('layers-count-hint').textContent = `${onCount} of ${layers.length} installed`;

    document.getElementById('layers-grid').innerHTML = layers.map((l) => {
      const cat = CATEGORY_LABELS[l.category] || l.category;
      const labWarn = l.risk_level === 'lab_warning';
      return `
        <div class="layer-card ${l.enabled ? 'on' : 'off'} ${labWarn && l.enabled ? 'warn' : ''}">
          <div class="layer-top">
            <div>
              <div class="layer-name">${esc(l.name)}</div>
              <span class="layer-cat">${esc(cat)}${labWarn ? ' ┬╖ Experimental' : ''}</span>
            </div>
            <label class="layer-toggle">
              <input type="checkbox" data-toggle-id="${esc(l.id)}" ${l.enabled ? 'checked' : ''} />
              <span class="track"></span>
              <span>${l.enabled ? 'ON' : 'OFF'}</span>
            </label>
          </div>
          <p class="layer-desc">${esc(l.compatibility_notes || 'Custom Git repository layer.')}</p>
          <input data-ref-id="${esc(l.id)}" value="${esc(l.ref)}" placeholder="branch/tag/sha" style="font-size:11.5px;padding:5px 8px" />
        </div>`;
    }).join('');
  }

  document.getElementById('layers-grid').addEventListener('change', async (ev) => {
    if (ev.target.dataset.toggleId) {
      await api('/api/layers/toggle', { profile: activeProfile, layer_id: ev.target.dataset.toggleId, enabled: ev.target.checked });
      await loadLayers();
      await pollState();
    } else if (ev.target.dataset.refId) {
      await api('/api/layers/toggle', { profile: activeProfile, layer_id: ev.target.dataset.refId, ref: ev.target.value });
      await loadLayers();
      await pollState();
    }
  });

  document.getElementById('add-layer-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    const res = await api('/api/layers/add', {
      profile: activeProfile, id: f.get('id'), name: f.get('name'),
      category: f.get('category'), repo_url: f.get('repo_url'), ref: f.get('ref'),
    });
    if (res.ok) {
      ev.target.reset();
      document.getElementById('custom-layer-drawer').classList.add('hidden');
      await loadLayers();
      toast('Added custom layer');
    } else {
      toast(res.error || 'Could not add layer');
    }
  });

  document.getElementById('btn-gen-cf').addEventListener('click', async () => {
    const res = await api(`/api/layers/containerfile?profile=${encodeURIComponent(activeProfile)}`);
    document.getElementById('containerfile-preview').textContent = res.containerfile || res.error || '';
  });

  /* --- Step 2: AI Models + Visual VRAM Budget Bar + Upgrade Recommendations --- */
  function renderModelsRuntime(runtime) {
    const grid = document.getElementById('models-runtime-grid');
    if (!grid || !runtime) return;
    const gpu = runtime.gpu || {};
    const cpu = runtime.cpu || {};
    const gpuPort = portFromUrl(gpu.endpoint, 12349);
    const cpuPort = portFromUrl(cpu.endpoint, 8081);
    const gpuBadge = gpu.busy
      ? ['Busy (Lease Active)', 'warn']
      : (gpu.healthy ? ['Online', 'ok'] : ['Standby', '']);
    const cpuBadge = cpu.healthy ? ['Online', 'ok'] : ['Standby', ''];

    grid.innerHTML = `
      <div class="runtime-card ${gpu.healthy ? 'online' : ''} ${gpu.busy ? 'busy' : ''}">
        <div class="row-between">
          <strong>GPU Gateway (:${esc(gpuPort)})</strong>
          <span class="pill ${gpuBadge[1]}">${esc(gpuBadge[0])}</span>
        </div>
        <div class="model-file">${esc(gpu.model || 'qwen3.5-4b-mtp@q4_k_m')}</div>
        <div class="hint">Endpoint: <code>${esc(stripScheme(gpu.endpoint || '127.0.0.1:12349/v1/chat/completions'))}</code></div>
        <div class="rec-meta-row">
          <span>resident_max: <strong>${esc(gpu.resident_max ?? 1)}</strong></span>
          <span>┬╖</span>
          <span>Lease: <strong>${gpu.busy ? 'Locked (In Flight)' : 'Free'}</strong></span>
        </div>
      </div>
      <div class="runtime-card ${cpu.healthy ? 'online' : ''}">
        <div class="row-between">
          <strong>CPU Router (:${esc(cpuPort)})</strong>
          <span class="pill ${cpuBadge[1]}">${esc(cpuBadge[0])}</span>
        </div>
        <div class="model-file">${esc(cpu.model || 'LFM3-1.7B-Q4_K_M')}</div>
        <div class="hint">Endpoint: <code>${esc(stripScheme(cpu.endpoint || '127.0.0.1:8081/v1/chat/completions'))}</code></div>
        <div class="rec-meta-row">
          <span>VRAM: <strong>${esc(cpu.vram_mb ?? 0)} MB</strong></span>
          <span>┬╖</span>
          <span>AVX-512 VNNI P-Core Tier</span>
        </div>
      </div>`;
  }

  function renderUpgradeRecommendations(recs) {
    latestRecommendations = recs || [];
    const grid = document.getElementById('upgrade-recs-grid');
    if (!grid) return;
    if (!latestRecommendations.length) {
      grid.innerHTML = '<div class="hint">No upgrade recommendations returned.</div>';
      return;
    }
    grid.innerHTML = latestRecommendations.map((r) => {
      let fitText = 'FITS';
      let fitCls = 'ok';
      if (r.fit === 'OVER_VRAM_CAP') {
        fitText = 'OVER_VRAM_CAP';
        fitCls = 'bad';
      } else if (r.fit === 'GATED_RAM') {
        fitText = 'GATED_RAM';
        fitCls = 'warn';
      } else if (r.fit === 'FITS_EXTERNAL') {
        fitText = 'FITS ┬╖ Ext. 4.8 GB';
      } else if (r.fit === 'FITS_CPU_ONLY') {
        fitText = 'FITS ┬╖ CPU Only';
      } else {
        fitText = 'FITS ┬╖ Internal';
      }
      const companionHtml = r.companion_file
        ? `<div class="hint">Companion: <code>${esc(r.companion_file)}</code></div>`
        : '';
      const sha = shaMeta(r.sha256_status, r.sha256_pinned);
      const shaHtml = `<span>SHA256: <span class="pill ${sha.cls}">${esc(sha.text)}</span>${sha.short ? ` <code>${esc(sha.short)}</code>` : ''}</span>`;
      const taglineHtml = r.tagline
        ? `<div class="hint" style="margin:6px 0 4px;color:var(--text,#e2e8f0);">${esc(r.tagline)}</div>`
        : '';
      const bestForHtml = r.best_for
        ? `<div class="hint" style="margin-bottom:6px;"><strong>Best for:</strong> ${esc(r.best_for)}</div>`
        : '';
      const capsHtml = Array.isArray(r.capabilities) && r.capabilities.length
        ? `<div class="rec-meta-row" style="flex-wrap:wrap;gap:4px;">${r.capabilities.map((c) => `<span class="chip">${esc(c)}</span>`).join('')}</div>`
        : '';
      return `
        <div class="model-card">
          <div class="row-between">
            <div class="model-role">${esc(r.name)}</div>
            <span class="pill ${fitCls}">${esc(fitText)}</span>
          </div>
          ${taglineHtml}
          ${bestForHtml}
          ${capsHtml}
          <div class="rec-meta-row">
            <span class="chip">${esc(String(r.target_device || 'gpu').toUpperCase())}</span>
            <span class="chip">${esc(r.quantization || '')}</span>
            <span class="chip">${esc(r.expected_tok_s || '')}</span>
          </div>
          <div class="model-file">${esc(r.model_file)}</div>
          ${companionHtml}
          <div class="rec-meta-row">
            <span>VRAM: <strong>${Number(r.est_vram_mb || 0).toLocaleString()} MB</strong></span>
            <span>┬╖</span>
            <span>RAM: <strong>${Number(r.est_ram_mb || 0).toLocaleString()} MB</strong></span>
            <span>┬╖</span>
            ${shaHtml}
          </div>
          <p class="layer-desc">${esc(r.fit_reason || '')}</p>
          <div class="rec-cmd" title="Manual CLI command">${esc(r.download_command || '')}</div>
          <div class="model-foot">
            <span class="hint">${r.installed ? 'Installed locally Γ£ô' : esc(r.hf_repo || '')}</span>
            <button type="button" class="btn-primary" data-stage-rec="${esc(r.id)}">Stage in Download Form</button>
          </div>
        </div>`;
    }).join('');
  }

  async function loadModels() {
    const ext = document.getElementById('model-ext-toggle').checked;
    const capMb = ext ? 4800 : 5300;
    const totalMb = 6144;
    const resMb = totalMb - capMb;
    const capPct = Math.round((capMb / totalMb) * 100);
    const lbl = document.getElementById('vram-budget-label');
    const resLbl = document.getElementById('vram-budget-reserve');
    const fill = document.getElementById('vram-budget-fill');
    const resBar = document.getElementById('vram-budget-resbar');
    if (lbl) lbl.textContent = `VRAM Safety Ceiling: ${capMb.toLocaleString()} MB / ${totalMb.toLocaleString()} MB (${ext ? 'External dGPU Display' : 'Internal Display'})`;
    if (resLbl) resLbl.textContent = `${resMb.toLocaleString()} MB reserved for compositor & desktop`;
    if (fill) {
      fill.style.width = `${capPct}%`;
      fill.className = 'vram-bar-fill' + (ext ? ' warn' : '');
    }
    if (resBar) resBar.style.width = `${100 - capPct}%`;

    const data = await api(`/api/models?external=${ext ? '1' : '0'}`);
    document.getElementById('models-grid').innerHTML = (data.models || []).map((m) => {
      const [label, cls] = FRIENDLY_FIT[m.fit] || [m.fit, ''];
      const disk = m.installed ? `Downloaded (${(m.size_bytes / (1024 * 1024)).toFixed(1)} MB)` : 'Not downloaded yet';
      const meterPct = m.fit === 'FITS_CPU_ONLY' ? 8 : (m.fit === 'OVER_VRAM_CAP' ? 100 : (m.fit === 'GATED_RAM' ? 92 : 76));
      const meterCls = m.fit === 'OVER_VRAM_CAP' ? 'bad' : (m.fit === 'GATED_RAM' ? 'warn' : '');
      return `
        <div class="model-card">
          <div class="row-between">
            <div class="model-role">${esc(m.name)}</div>
            <span class="pill ${cls}">${esc(label)}</span>
          </div>
          <div class="model-file">${esc(m.model_file)}</div>
          <div class="mini-meter"><div class="vram-bar-fill ${meterCls}" style="width:${meterPct}%"></div></div>
          <div class="hint">${esc(disk)}</div>
          <div class="model-foot">
            <span class="hint">${m.device === 'cpu' ? 'Runs on CPU (0 GPU VRAM)' : 'Uses GPU (single resident)'}</span>
            <button type="button" class="btn-soft" data-verify="${esc(m.model_file)}" data-sha="${esc(m.expected_sha256)}" ${m.installed ? '' : 'disabled'}>Verify File</button>
          </div>
        </div>`;
    }).join('');

    let recs = data.recommendations;
    if (!recs) {
      const recRes = await api(`/api/models/recommendations?external=${ext ? '1' : '0'}`);
      recs = recRes.recommendations || [];
    }
    renderUpgradeRecommendations(recs);
    if (latestState && latestState.models_runtime) {
      renderModelsRuntime(latestState.models_runtime);
    }
  }

  document.getElementById('model-ext-toggle').addEventListener('change', async (ev) => {
    loadModels();
    try {
      await api('/api/bridge/vram/monitor', { external_monitor: Boolean(ev.target.checked) });
      await loadBridgeOverview(true);
    } catch (_) {}
  });
  document.getElementById('models-grid').addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button[data-verify]');
    if (!btn) return;
    const res = await api('/api/models/verify', { filename: btn.dataset.verify, sha256: btn.dataset.sha });
    document.getElementById('model-console').textContent = JSON.stringify(res, null, 2);
    const verifyLabels = {
      VERIFIED: 'Verified Γ£ô',
      UNPINNED: 'Recorded (not pre-pinned)',
      DOWNLOADED_UNPINNED: 'Computed on download',
      MISSING: 'Missing',
      MISMATCH: 'Mismatch',
    };
    const label = verifyLabels[res.status] || res.status;
    toast(res.ok ? `${res.file || 'Model'}: ${label}` : `Verification failed: ${label}`);
  });

  const recsGridEl = document.getElementById('upgrade-recs-grid');
  if (recsGridEl) {
    recsGridEl.addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-stage-rec]');
      if (!btn) return;
      const rec = latestRecommendations.find((r) => r.id === btn.dataset.stageRec);
      if (!rec) return;
      const form = document.getElementById('download-model-form');
      if (!form) return;
      form.elements.filename.value = rec.model_file || '';
      form.elements.url.value = rec.download_url || '';
      const sha = shaMeta(rec.sha256_status, rec.sha256_pinned);
      form.elements.sha256.value = sha.pinned ? String(rec.sha256_status || '').trim() : '';
      const drawer = document.getElementById('download-model-drawer');
      if (drawer) drawer.open = true;
      const consoleEl = document.getElementById('model-console');
      if (consoleEl) {
        const lines = [
          `Staged recommendation: ${rec.name} (${rec.fit})`,
          `File: ${rec.model_file}`,
          `SHA256: ${sha.text}${sha.short ? ` (${sha.short})` : ''}`,
        ];
        if (rec.companion_file) {
          lines.push(`Companion File Required for Vision: ${rec.companion_file}`);
        }
        if (rec.download_command) {
          lines.push(`CLI Command: ${rec.download_command}`);
        }
        lines.push('Auto-download is disabled. Review fields and click "Download Locally" when ready.');
        consoleEl.textContent = lines.join('\n');
      }
      form.scrollIntoView({ behavior: 'smooth', block: 'center' });
      toast(`Staged ${rec.model_file} in download form (no auto-download)`);
    });
  }

  document.getElementById('download-model-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    document.getElementById('model-console').textContent = 'Validating & queueing in Promotion Gate (dry-run)ΓÇª';
    const res = await api('/api/models/download', { filename: f.get('filename'), url: f.get('url'), sha256: f.get('sha256') });
    document.getElementById('model-console').textContent = JSON.stringify(res, null, 2);
    toast(res && res.ok ? 'Model download queued in Promotion Gate.' : (res?.error || 'Download validation failed.'));
    await loadBridgeOverview(true);
    await loadModels();
    await pollState();
  });

  /* --- Step 3: Knowledge Hub, Research & Discovery --- */
  async function loadKnowledge() {
    kbCache = await api(`/api/knowledge?profile=${encodeURIComponent(activeProfile)}`);
    const inst = kbCache.installed_layers || [];
    const avail = kbCache.available_layers || [];
    const pkts = kbCache.research_packets || [];
    const docs = kbCache.docs || [];
    document.getElementById('kb-kpis').innerHTML = [
      ['Installed Layers', inst.length],
      ['Available to Install', avail.length],
      ['Update Summaries', pkts.length],
      ['System Notes', docs.length],
    ].map(([l, v]) => `<div class="kpi"><div class="lbl">${esc(l)}</div><div class="val">${esc(v)}</div></div>`).join('');
    renderKnowledgeList();
  }

  function renderKnowledgeList() {
    if (!kbCache) return;
    const q = (document.getElementById('kb-search').value || '').trim().toLowerCase();
    const items = [];

    if (kbFilter === 'all' || kbFilter === 'installed') {
      (kbCache.installed_layers || []).forEach((l) => {
        items.push({
          kind: 'installed',
          title: l.name,
          sub: `${CATEGORY_LABELS[l.category] || l.category} ┬╖ ref: ${l.ref}${l.upstream_repo ? ' ┬╖ ' + l.upstream_repo : ''}`,
          badge: ['Installed Γ£ô', 'ok'],
          body: l.compatibility_notes || '',
          layerId: l.id,
          enabled: true,
        });
      });
    }
    if (kbFilter === 'all' || kbFilter === 'available') {
      (kbCache.available_layers || []).forEach((l) => {
        items.push({
          kind: 'available',
          title: l.name,
          sub: `${CATEGORY_LABELS[l.category] || l.category} ┬╖ ref: ${l.ref}${l.risk_level === 'lab_warning' ? ' ┬╖ Experimental' : ''}`,
          badge: [l.risk_level === 'lab_warning' ? 'Lab Only' : 'Available', l.risk_level === 'lab_warning' ? 'warn' : ''],
          body: l.compatibility_notes || '',
          layerId: l.id,
          enabled: false,
        });
      });
    }
    if (kbFilter === 'all' || kbFilter === 'research') {
      (kbCache.research_packets || []).forEach((p) => {
        items.push({
          kind: 'research',
          title: p.title,
          sub: p.name,
          badge: ['Research Packet', 'info'],
          body: p.content || p.preview || '',
        });
      });
    }
    if (kbFilter === 'all' || kbFilter === 'docs') {
      (kbCache.docs || []).forEach((d) => {
        items.push({
          kind: 'docs',
          title: d.title,
          sub: d.name,
          badge: ['Spec / ADR', ''],
          body: d.content || '',
        });
      });
    }

    const filtered = q
      ? items.filter((it) => (it.title + ' ' + it.sub + ' ' + it.body).toLowerCase().includes(q))
      : items;

    const listEl = document.getElementById('kb-list');
    if (!filtered.length) {
      listEl.innerHTML = `
        <div class="empty-state">
          <div>No items match this filter yet.</div>
          <div class="inline-group">
            <button type="button" class="btn-soft" data-empty-act="clear">Clear Filter</button>
            <button type="button" class="btn-primary" data-empty-act="scan">Run Free Upstream Scan</button>
          </div>
        </div>`;
      return;
    }

    listEl.innerHTML = filtered.map((it) => {
      if (it.kind === 'installed' || it.kind === 'available') {
        const btnLabel = it.enabled ? 'Remove' : 'Install';
        const btnCls = it.enabled ? 'btn-soft' : 'btn-primary';
        return `
          <div class="radar-row">
            <div class="radar-main">
              <div class="radar-title">${esc(it.title)}</div>
              <div class="radar-sub">${esc(it.sub)}${it.body ? ' ΓÇö ' + esc(it.body) : ''}</div>
            </div>
            <div class="inline-group">
              <span class="pill ${esc(it.badge[1])}">${esc(it.badge[0])}</span>
              <button type="button" class="${btnCls}" data-kb-toggle="${esc(it.layerId)}" data-kb-next="${it.enabled ? '0' : '1'}">${btnLabel}</button>
            </div>
          </div>`;
      }
      return `
        <details class="kb-item">
          <summary>
            <div>
              <div class="radar-title">${esc(it.title)}</div>
              <div class="radar-sub">${esc(it.sub)}</div>
            </div>
            <span class="pill ${esc(it.badge[1])}">${esc(it.badge[0])}</span>
          </summary>
          <pre class="code-box mt">${esc(it.body)}</pre>
        </details>`;
    }).join('');
  }

  document.getElementById('kb-filters').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-kb-filter]');
    if (!btn) return;
    kbFilter = btn.dataset.kbFilter;
    try { localStorage.setItem('ai-os-kb-filter', kbFilter); } catch (_) {}
    document.querySelectorAll('#kb-filters .seg-btn').forEach((p) => p.classList.toggle('active', p === btn));
    renderKnowledgeList();
  });
  document.querySelectorAll('#kb-filters .seg-btn').forEach((p) => p.classList.toggle('active', p.dataset.kbFilter === kbFilter));
  document.getElementById('kb-search').addEventListener('input', renderKnowledgeList);
  document.getElementById('kb-list').addEventListener('click', async (ev) => {
    const emp = ev.target.closest('button[data-empty-act]');
    if (emp) {
      if (emp.dataset.emptyAct === 'clear') {
        kbFilter = 'all';
        try { localStorage.setItem('ai-os-kb-filter', 'all'); } catch (_) {}
        document.getElementById('kb-search').value = '';
        document.querySelectorAll('#kb-filters .seg-btn').forEach((p) => p.classList.toggle('active', p.dataset.kbFilter === 'all'));
        renderKnowledgeList();
      } else {
        document.getElementById('btn-scan-radar').click();
      }
      return;
    }
    const btn = ev.target.closest('button[data-kb-toggle]');
    if (!btn) return;
    const enable = btn.dataset.kbNext === '1';
    btn.disabled = true;
    await api('/api/layers/toggle', { profile: activeProfile, layer_id: btn.dataset.kbToggle, enabled: enable });
    toast(enable ? `Installed ${btn.dataset.kbToggle}` : `Disabled ${btn.dataset.kbToggle}`);
    await loadKnowledge();
  });

  async function loadResearch() {
    const data = await api(`/api/research?profile=${encodeURIComponent(activeProfile)}`);
    const last = data.meta.last_scan_ts ? new Date(data.meta.last_scan_ts * 1000).toLocaleString() : 'never';
    document.getElementById('radar-meta').textContent = `Last checked: ${last} ┬╖ ${data.meta.scan_due ? 'Check recommended' : 'Up to date'}`;
    if (data.meta.scan_due && !autoScannedThisSession) {
      autoScannedThisSession = true;
      api('/api/research/scan', { profile: activeProfile }).then(() => {
        if (currentStep === 3) loadResearch();
      }).catch(() => {});
    }
    const byId = {};
    (data.state || []).forEach((s) => { byId[s.layer_id] = s; });

    document.getElementById('radar-list').innerHTML = (data.layers || []).filter((l) => l.upstream_repo).map((l) => {
      const s = byId[l.id] || {};
      const st = s.status || 'NOT_CHECKED';
      const friendly = st === 'UP_TO_DATE' ? ['Up to date', 'ok'] : (st === 'UPDATE_AVAILABLE' ? ['Update available', 'warn'] : (st === 'UNREACHABLE' ? ['Offline', ''] : ['Not checked', '']));
      return `
        <div class="radar-row">
          <div class="radar-main">
            <div class="radar-title">${esc(l.name)}</div>
            <div class="radar-sub">${esc(l.upstream_repo)} ┬╖ pinned: ${esc(l.ref)}${s.latest_ref ? ` ΓåÆ latest: ${esc(s.latest_ref)}` : ''}</div>
          </div>
          <span class="pill ${friendly[1]}">${esc(friendly[0])}</span>
          <div class="inline-group">
            ${st === 'UPDATE_AVAILABLE' && s.latest_ref ? `<button type="button" class="btn-primary" data-upgrade-pin="${esc(l.id)}" data-new-ref="${esc(s.latest_ref)}">Safe Update</button>` : ''}
            <button type="button" class="btn-soft" data-distill="${esc(l.id)}">Summarize (Local AI)</button>
          </div>
        </div>`;
    }).join('');
  }

  document.getElementById('btn-scan-radar').addEventListener('click', async (ev) => {
    ev.target.disabled = true;
    try {
      await api('/api/research/scan', { profile: activeProfile });
      await loadResearch();
      toast('Finished checking upstream updates');
    } finally {
      ev.target.disabled = false;
    }
  });

  document.getElementById('btn-smart-refresh').addEventListener('click', async (ev) => {
    ev.target.disabled = true;
    try {
      toast('Scanning repos & summarizing updates locallyΓÇª');
      const res = await api('/api/research/smart-refresh', { profile: activeProfile });
      await loadResearch();
      await loadKnowledge();
      toast(`Scanned ${res.scanned} repos ┬╖ ${(res.distilled || []).length} summarized`);
    } finally {
      ev.target.disabled = false;
    }
  });

  document.getElementById('radar-list').addEventListener('click', async (ev) => {
    const up = ev.target.closest('button[data-upgrade-pin]');
    if (up) {
      up.disabled = true;
      try {
        const res = await api('/api/layers/upgrade-pin', {
          profile: activeProfile, layer_id: up.dataset.upgradePin, new_ref: up.dataset.newRef,
        });
        toast(res.ok ? `Updated ${up.dataset.upgradePin} ΓåÆ ${res.new_ref}` : `Rolled back: ${res.error || 'failed'}`);
        await loadResearch();
        await loadKnowledge();
      } finally {
        up.disabled = false;
      }
      return;
    }
    const btn = ev.target.closest('button[data-distill]');
    if (!btn) return;
    btn.disabled = true;
    try {
      const res = await api('/api/research/distill', { profile: activeProfile, layer_id: btn.dataset.distill });
      toast(res.ok ? `Saved packet: ${res.packet_path}` : `Local AI unavailable: ${res.error || res.status}`);
      await loadResearch();
      await loadKnowledge();
    } finally {
      btn.disabled = false;
    }
  });

  // Smart Online Discovery
  document.getElementById('discover-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target);
    const useAi = document.getElementById('discover-ai').checked;
    const recBox = document.getElementById('discover-rec');
    const out = document.getElementById('discover-results');
    recBox.classList.add('hidden');
    out.innerHTML = '<div class="hint">Searching onlineΓÇª</div>';
    const res = await api('/api/discover', {
      query: f.get('query'), source: f.get('source'), use_ai: useAi,
    });
    if (!res.ok) {
      out.innerHTML = `<div class="alert error">${esc(res.error || 'Discovery failed')}</div>`;
      return;
    }
    if (res.recommendation && res.recommendation.ok) {
      recBox.textContent = `Local AI Pick (${res.recommendation.model}): ${res.recommendation.text}`;
      recBox.classList.remove('hidden');
    }
    const items = res.items || [];
    if (!items.length) {
      out.innerHTML = '<div class="hint">No results found.</div>';
      return;
    }
    out.innerHTML = items.map((it) => `
      <div class="layer-card on ${it.risk_level === 'lab_warning' ? 'warn' : ''}">
        <div class="layer-top">
          <div>
            <div class="layer-name">${esc(it.name)}</div>
            <span class="layer-cat">${esc(it.language)} ┬╖ ${it.source === 'crates' ? 'downloads' : 'Γÿà'} ${Number(it.stars).toLocaleString()}</span>
          </div>
          <button type="button" class="btn-primary btn-add-found"
            data-id="${esc(it.id)}" data-name="${esc(it.name)}" data-url="${esc(it.repo_url)}"
            data-ref="${esc(it.default_branch)}" data-desc="${esc(it.description)}" data-risk="${esc(it.risk_level)}">+ Install</button>
        </div>
        <p class="layer-desc">${esc(it.description || 'No description provided.')}</p>
      </div>`).join('');
  });

  document.getElementById('discover-results').addEventListener('click', async (ev) => {
    const btn = ev.target.closest('.btn-add-found');
    if (!btn) return;
    btn.disabled = true;
    const res = await api('/api/layers/add', {
      profile: activeProfile,
      id: btn.dataset.id,
      name: btn.dataset.name,
      category: 'custom_repo',
      repo_url: safeHref(btn.dataset.url),
      ref: btn.dataset.ref || 'main',
      compatibility_notes: btn.dataset.desc,
      risk_level: btn.dataset.risk || 'production',
    });
    if (res.ok) {
      btn.textContent = 'Installed Γ£ô';
      await loadKnowledge();
      toast(`Installed ${btn.dataset.name}`);
    } else {
      btn.disabled = false;
      toast(res.error || 'Could not install layer');
    }
  });

  document.getElementById('btn-check-upgrade').addEventListener('click', async () => {
    const res = await api('/api/self-upgrade/status');
    document.getElementById('self-upgrade-status').textContent = `HEAD: ${res.head} ┬╖ ${res.message}`;
  });
  document.getElementById('btn-apply-upgrade').addEventListener('click', async (ev) => {
    ev.target.disabled = true;
    try {
      const res = await api('/api/self-upgrade/apply', {});
      document.getElementById('self-upgrade-status').textContent = res.ok
        ? res.message
        : `${res.rolled_back ? '[ROLLED BACK] ' : ''}${res.error}`;
      toast(res.ok ? 'Studio upgraded!' : (res.error || 'Upgrade skipped'));
    } finally {
      ev.target.disabled = false;
    }
  });
  document.getElementById('btn-show-sched').addEventListener('click', async () => {
    const box = document.getElementById('scheduler-box');
    const res = await api('/api/research/scheduler');
    if (box) {
      box.textContent = res.windows + '\n---\n' + res.linux;
      box.classList.remove('hidden');
    }
  });

  /* --- Step 4: Live Cloud bootc CI Monitor --- */
  function ciPillInfo(status, conclusion) {
    if (status === 'completed') {
      if (conclusion === 'success') return ['Passed Γ£ô', 'ok'];
      if (conclusion === 'failure') return ['Failed Γ£ò', 'bad'];
      return [conclusion || 'Completed', 'warn'];
    }
    if (status === 'in_progress') return ['BuildingΓÇª', 'warn'];
    if (status === 'queued' || status === 'waiting') return ['Queued', 'info'];
    return [status || 'Idle', ''];
  }

  async function loadCiStatus() {
    if (window.__aiOsGithubPanel && typeof window.__aiOsGithubPanel.refreshOverview === 'function') {
      return window.__aiOsGithubPanel.refreshOverview();
    }
    try {
      const data = await api('/api/ci-status');
      const topPill = document.getElementById('top-ci-pill');
      if (data.repo) {
        const sw = document.getElementById('cmd-switch');
        if (sw) sw.textContent = `sudo bootc switch ghcr.io/${data.repo.toLowerCase()}:canary`;
      }
      if (topPill && data.ok && (data.runs || []).length) {
        const latest = data.runs[0];
        const [label, cls] = ciPillInfo(latest.status, latest.conclusion);
        topPill.textContent = `Cloud Build: ${label}`;
        topPill.className = 'pill ' + cls;
      }
    } catch (_) {
      // handled by github-panel.js
    }
  }

  function startCiPolling() {
    clearInterval(ciPollTimer);
    if (window.__aiOsGithubPanel && typeof window.__aiOsGithubPanel.startPolling === 'function') {
      window.__aiOsGithubPanel.startPolling();
    }
  }

  async function loadGitHubReady() {
    if (window.__aiOsGithubPanel && typeof window.__aiOsGithubPanel.loadReadyTickets === 'function') {
      return window.__aiOsGithubPanel.loadReadyTickets();
    }
  }

  async function loadGitHubRuns() {
    if (window.__aiOsGithubPanel && typeof window.__aiOsGithubPanel.refreshRuns === 'function') {
      return window.__aiOsGithubPanel.refreshRuns();
    }
  }

  /* --- Step 4: Local SSE Jobs & Auto-Pilot --- */
  let activeJobResolver = null;
  function settleActiveJob(ok) {
    const fn = activeJobResolver;
    activeJobResolver = null;
    if (fn) fn(ok);
  }
  function runJobPromise(recipe) {
    return new Promise((resolve) => {
      activeJobResolver = resolve;
      const term = document.getElementById('build-console');
      const pill = document.getElementById('job-pill');
      const btnCancel = document.getElementById('btn-cancel-job');
      const btnDiag = document.getElementById('btn-diagnose-job');
      term.textContent += `\n=== ${recipe} ===\n`;
      btnDiag.disabled = true;
      api('/api/jobs/start', { recipe, profile: activeProfile }).then((res) => {
        if (!res.ok) {
          term.textContent += JSON.stringify(res, null, 2) + '\n';
          resolve(false);
          return;
        }
        activeJobId = res.job.id;
        pill.textContent = `Running: ${recipe}`;
        pill.className = 'pill warn';
        btnCancel.disabled = false;
        pollState();
        if (activeSSE) activeSSE.close();
        activeSSE = new EventSource(`/api/jobs/${encodeURIComponent(activeJobId)}/stream`);
        activeSSE.onmessage = (e) => {
          term.textContent += e.data + '\n';
          term.scrollTop = term.scrollHeight;
        };
        activeSSE.addEventListener('done', (e) => {
          activeSSE.close();
          activeSSE = null;
          const summary = JSON.parse(e.data);
          const ok = summary.status === 'passed';
          pill.textContent = ok ? 'Done Γ£ô' : (summary.status === 'needs_linux_toolchain' ? 'Needs Linux / WSL2' : 'Failed');
          pill.className = 'pill ' + (ok ? 'ok' : (summary.status === 'needs_linux_toolchain' ? 'warn' : 'bad'));
          btnCancel.disabled = true;
          btnDiag.disabled = ok;
          pollState();
          settleActiveJob(ok);
        });
        activeSSE.onerror = () => {
          if (activeSSE) {
            activeSSE.close();
            activeSSE = null;
          }
          pill.textContent = 'Disconnected';
          pill.className = 'pill warn';
          btnCancel.disabled = true;
          settleActiveJob(false);
        };
      }).catch(() => settleActiveJob(false));
    });
  }

  const AUTO_STEP_LABELS = {
    ci: '1. Local Test',
    export: '2. Export USB',
    cloud: '3. Cloud Build',
  };
  const AUTO_STATE_TEXT = {
    idle: 'Ready',
    running: 'RunningΓÇª',
    done: 'Passed',
    failed: 'Failed',
    skipped: 'Skipped',
  };

  function setAutoStep(key, state, detail = '') {
    const el = document.getElementById(`ap-step-${key}`);
    if (!el) return;
    el.className = `auto-step-state ${state === 'idle' ? '' : state}`.trim();
    el.textContent = `${AUTO_STEP_LABELS[key]}: ${detail || AUTO_STATE_TEXT[state] || 'Ready'}`;
  }

  function setAutoStatusLine(msg) {
    const el = document.getElementById('autopilot-status-line');
    if (el) el.textContent = msg;
  }

  document.getElementById('ap-link-ci')?.addEventListener('click', () => {
    setSubTab('before', 'ci');
    document.querySelector('.gh-tab[data-gh-tab="workflows"]')?.click();
    document.getElementById('github-control-deck')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

  document.getElementById('btn-bb-jump-tasks')?.addEventListener('click', () => {
    setSubTab('before', 'tasks');
  });

  document.addEventListener('click', (ev) => {
    const item = ev.target.closest('.action-menu .menu-item, .row-menu .menu-item');
    if (item) {
      const details = item.closest('details');
      if (details) details.open = false;
      return;
    }
    document.querySelectorAll('details.action-menu[open], details.row-menu[open]').forEach((d) => {
      if (!d.contains(ev.target)) d.open = false;
    });
  });

  function showApStrip() {
    document.getElementById('autopilot-progress-strip')?.classList.remove('hidden');
  }
  function openLocalLog() {
    const det = document.getElementById('local-log-disclosure');
    if (det) det.open = true;
  }

  async function startJob(recipe) {
    setSubTab('before', 'ci');
    showApStrip();
    openLocalLog();
    if (recipe === 'local-ci') setAutoStep('ci', 'running');
    if (recipe === 'export-bundle') setAutoStep('export', 'running');
    document.getElementById('build-console').textContent = '';
    const ok = await runJobPromise(recipe);
    if (recipe === 'local-ci') setAutoStep('ci', ok ? 'done' : 'failed');
    if (recipe === 'export-bundle') setAutoStep('export', ok ? 'done' : 'failed');
    toast(ok ? `${recipe} completed!` : `${recipe} stopped or failed`);
  }

  let apElapsedTimer = null;
  let autopilotCancelled = false;
  function startApTimer() {
    const el = document.getElementById('ap-elapsed');
    const retry = document.getElementById('btn-autopilot-retry');
    const cancel = document.getElementById('btn-autopilot-cancel');
    if (retry) retry.classList.add('hidden');
    if (cancel) cancel.classList.remove('hidden');
    clearInterval(apElapsedTimer);
    const startedAt = Date.now();
    if (el) el.textContent = '00:00';
    apElapsedTimer = setInterval(() => {
      if (el) el.textContent = fmtDur((Date.now() - startedAt) / 1000);
    }, 500);
  }
  function stopApTimer(showRetry = false) {
    clearInterval(apElapsedTimer);
    apElapsedTimer = null;
    const retry = document.getElementById('btn-autopilot-retry');
    const cancel = document.getElementById('btn-autopilot-cancel');
    if (cancel) cancel.classList.add('hidden');
    if (retry) retry.classList.toggle('hidden', !showRetry);
  }
  document.getElementById('btn-autopilot-retry')?.addEventListener('click', () => {
    document.getElementById('btn-autopilot')?.click();
  });
  document.getElementById('btn-autopilot-cancel')?.addEventListener('click', async () => {
    autopilotCancelled = true;
    const cancelBtn = document.getElementById('btn-autopilot-cancel');
    if (cancelBtn) cancelBtn.disabled = true;
    if (activeSSE) {
      activeSSE.close();
      activeSSE = null;
    }
    settleActiveJob(false);
    if (activeJobId) {
      try {
        await api(`/api/jobs/${encodeURIComponent(activeJobId)}/cancel`, {});
      } catch (_) {}
    }
    stopSprintLivePolling();
    stopApTimer(true);
    setAutoStatusLine('Pipeline cancelled');
    const pill = document.getElementById('job-pill');
    if (pill) {
      pill.textContent = 'Cancelled';
      pill.className = 'pill warn';
    }
    const runBtn = document.getElementById('btn-autopilot');
    if (runBtn) runBtn.disabled = false;
    if (cancelBtn) cancelBtn.disabled = false;
    toast('Pipeline & live polling cancelled');
    pollState(true);
  });

  document.getElementById('btn-autopilot').addEventListener('click', async (ev) => {
    setSubTab('before', 'ci');
    showApStrip();
    openLocalLog();
    const btn = ev.currentTarget;
    btn.disabled = true;
    autopilotCancelled = false;
    startApTimer();
    setAutoStep('ci', 'running');
    setAutoStep('export', 'idle');
    setAutoStep('cloud', 'idle');
    setAutoStatusLine('Running step 1 of 3ΓÇª');
    const term = document.getElementById('build-console');
    term.textContent = 'Starting pipeline: Local Check ΓåÆ Export USB ΓåÆ Cloud Build\n';
    let failed = false;
    try {
      const ciOk = await runJobPromise('local-ci');
      if (autopilotCancelled) {
        failed = true;
        setAutoStep('ci', 'skipped', 'Cancelled');
        return;
      }
      if (!ciOk) {
        failed = true;
        setAutoStep('ci', 'failed');
        setAutoStep('export', 'skipped');
        setAutoStep('cloud', 'skipped');
        setAutoStatusLine('Stopped at Local Test');
        toast('Auto-Pilot stopped: Safety Check failed');
        return;
      }
      setAutoStep('ci', 'done');
      setAutoStep('export', 'running');
      setAutoStatusLine('Running step 2 of 3ΓÇª');
      const expOk = await runJobPromise('export-bundle');
      if (autopilotCancelled) {
        failed = true;
        setAutoStep('export', 'skipped', 'Cancelled');
        return;
      }
      if (!expOk) {
        failed = true;
        setAutoStep('export', 'failed');
        setAutoStep('cloud', 'skipped');
        setAutoStatusLine('Stopped at Export USB');
        toast('Auto-Pilot stopped: Export failed');
        return;
      }
      setAutoStep('export', 'done');
      setAutoStep('cloud', 'running');
      setAutoStatusLine('Triggering step 3 of 3ΓÇª');
      term.textContent += '\n=== trigger cloud bootc build ===\n';
      const trig = await api('/api/ci-trigger', {});
      if (autopilotCancelled) {
        failed = true;
        setAutoStep('cloud', 'skipped', 'Cancelled');
        return;
      }
      term.textContent += (trig.ok ? trig.message : (trig.error || 'Cloud trigger skipped')) + '\n';
      term.scrollTop = term.scrollHeight;
      setAutoStep('cloud', trig.ok ? 'done' : 'skipped', trig.ok ? 'Triggered' : 'Skipped');
      setAutoStatusLine(trig.ok ? 'Pipeline complete ┬╖ Cloud triggered' : 'Local & Export passed ┬╖ Cloud skipped');
      toast(trig.ok ? 'Auto-Pilot complete ΓÇö Cloud build triggered!' : 'Local checks & export passed!');
      if (trig.ok) {
        setTimeout(() => {
          loadCiStatus();
          document.getElementById('btn-gh-refresh')?.click();
        }, 3500);
      }
    } finally {
      stopApTimer(failed);
      btn.disabled = false;
    }
  });

  document.querySelectorAll('.job-btn').forEach((b) => b.addEventListener('click', () => startJob(b.dataset.recipe)));
  document.getElementById('btn-cancel-job').addEventListener('click', async () => {
    if (activeJobId) {
      await api(`/api/jobs/${encodeURIComponent(activeJobId)}/cancel`, {});
      await pollState();
    }
  });
  document.getElementById('btn-diagnose-job').addEventListener('click', async () => {
    if (!activeJobId) return;
    const term = document.getElementById('build-console');
    term.textContent += '\n--- Asking Local AI ---\n';
    const res = await api(`/api/jobs/${encodeURIComponent(activeJobId)}/diagnose`, {});
    term.textContent += (res.diagnosis || JSON.stringify(res, null, 2)) + '\n';
    term.scrollTop = term.scrollHeight;
  });

  /* --- Step 4: Learning & Planning Engine + Pro Developer Task Queue --- */
  function renderPlanView(plan) {
    const box = document.getElementById('learning-plan-view');
    if (!box || !plan) return;
    box.classList.remove('hidden');
    const confPct = Math.round(Number(plan.confidence || 0) * 100);
    const policyCls = plan.policy_status === 'LOCAL_SAFE' ? 'ok' : 'warn';
    const stepsHtml = (plan.steps || []).map((st) => {
      const status = friendlyStepStatus(st.status);
      return `
        <div class="plan-step">
          <div class="row-between">
            <span class="plan-step-num">Step ${esc(st.step)}</span>
            <span class="pill ${status.cls}">${esc(status.label)}</span>
          </div>
          <strong>${esc(st.name)}</strong>
          <div class="hint">${esc(st.detail)}</div>
        </div>`;
    }).join('');
    const hintsHtml = (plan.hints || []).length
      ? `<div class="mt"><div class="sub-label">Planner Hints</div><ul class="hints-list">${plan.hints.map((h) => `<li>${esc(h)}</li>`).join('')}</ul></div>`
      : '';
    box.innerHTML = `
      <div class="row-between">
        <div>
          <strong>Execution Plan: <code>${esc(plan.ticket_id)}</code></strong>
          <div class="hint">${esc(plan.goal || '')}</div>
        </div>
        <div class="inline-group">
          <span class="pill ${policyCls}">${esc(plan.policy_status || 'LOCAL_SAFE')}</span>
          <span class="pill info">Route: ${esc(plan.route_chosen || 'gpu_gateway')}</span>
          <span class="pill">Confidence: ${confPct}%</span>
          <span class="pill">${esc(plan.estimated_prompt_tokens ?? 0)}/${esc(plan.tier_token_limit ?? 0)} tok</span>
        </div>
      </div>
      <div class="hint mt-xs">${esc(plan.route_reason || '')}</div>
      <div class="plan-steps">${stepsHtml}</div>
      ${hintsHtml}`;
  }

  let recentEpisodesCache = [];

  function renderLearningPanel(learning, ledger = null) {
    if (!learning) return;
    const prefEl = document.getElementById('learn-pref-pill');
    if (prefEl) prefEl.textContent = `Preferred Route: ${learning.preferred_route || 'gpu_gateway'}`;

    const kpisEl = document.getElementById('learning-kpis');
    if (kpisEl) {
      const fprPct = `${Math.round(Number(learning.first_pass_rate || 0) * 100)}%`;
      // Ledger KPIs
      const totalRuns = ledger ? ledger.total_runs : 0;
      const passed = ledger ? ledger.passed : 0;
      const failed = ledger ? ledger.failed : 0;
      const escalated = ledger ? ledger.escalated : 0;
      const localTokens = ledger ? ledger.total_local_tokens : 0;
      const cloudSaved = ledger ? ledger.total_cloud_tokens_saved : 0;
      kpisEl.innerHTML = [
        ['Total Signals', learning.total_signals ?? 0],
        ['First-Pass Rate', fprPct],
        ['EMA Reward', Number(learning.ema_reward || 0).toFixed(2)],
        ['Avg Reward', Number(learning.avg_reward || 0).toFixed(2)],
        // New ledger KPIs
        ['Total Runs', totalRuns],
        ['Passed Γ£ô', passed],
        ['Failed Γ£ò', failed],
        ['Escalated ΓÜá', escalated],
        ['Local Tokens', localTokens],
        ['Cloud Saved', cloudSaved],
      ].map(([l, v]) => `<div class="kpi"><div class="lbl">${esc(l)}</div><div class="val">${esc(v)}</div></div>`).join('');
    }

    const formEl = document.getElementById('learning-formulas');
    if (formEl) {
      const ucb = learning.ucb1_scores || {};
      const health = learning.route_health || {};
      const eff = learning.efficiency || {};
      const fm = learning.formulas || {};
      const gpuLbl = health.gpu_gateway === false ? 'UCB1 GPU Score (offline)' : 'UCB1 GPU Score';
      const cpuLbl = health.cpu_router === false ? 'UCB1 CPU Score (offline)' : 'UCB1 CPU Score';
      formEl.innerHTML = [
        [gpuLbl, ucb.gpu_gateway !== undefined ? Number(ucb.gpu_gateway).toFixed(4) : '-', fm.ucb1 || ''],
        [cpuLbl, ucb.cpu_router !== undefined ? Number(ucb.cpu_router).toFixed(4) : '-', `Best Online: ${learning.ucb1_recommended_route || 'gpu_gateway'}`],
        ['Savings Efficiency', eff.savings_efficiency_pct !== undefined ? `${Number(eff.savings_efficiency_pct).toFixed(1)}%` : '-', fm.efficiency || ''],
        ['Leverage Ratio', eff.local_leverage_ratio !== undefined ? `${Number(eff.local_leverage_ratio).toFixed(2)}x` : '-', fm.ema || ''],
      ].map(([l, v, sub]) => `<div class="formula-card"><div class="lbl">${esc(l)}</div><div class="val">${esc(v)}</div><div class="hint">${esc(sub)}</div></div>`).join('');
    }

    const efficiencyEl = document.getElementById('learning-efficiency');
    if (efficiencyEl) {
      const eff = learning.efficiency || {};
      const fmtInt = (n) => Number(n || 0).toLocaleString();
      const fmtPct = (v) => `${(Number(v || 0) * 100).toFixed(0)}%`;
      const fmtSec = (ms) => `${(Number(ms || 0) / 1000).toFixed(1)}s`;
      const recent = learning.recent_route_stats || {};
      const routeLabels = {
        gpu_gateway: 'Recent GPU Gateway',
        cpu_router: 'Recent CPU Router',
        tier3_cloud: 'Recent Cloud Route',
        dry_run: 'Recent Dry Run',
      };
      const items = [
        {
          label: 'Productive Local Tokens',
          val: fmtInt(eff.productive_local_tokens),
          sub: `Net saved est.: ${fmtInt(eff.net_saved_tokens_estimate)} ┬╖ Wasted: ${fmtInt(eff.wasted_local_tokens)} (${Number(eff.local_token_waste_pct || 0).toFixed(1)}%)`,
          pct: Math.max(0, Math.min(100, 100 - Number(eff.local_token_waste_pct || 0))),
          cls: Number(eff.local_token_waste_pct || 0) > 35 ? 'warn' : 'ok',
        },
      ];
      const routeOrder = Array.from(new Set([...Object.keys(routeLabels), ...Object.keys(recent)]));
      routeOrder.forEach((route) => {
        const r = recent[route];
        if (!r || !Number(r.runs || 0)) {
          if (route === 'gpu_gateway' || route === 'cpu_router') {
            items.push({ label: routeLabels[route] || route, val: 'ΓÇö', sub: 'No recent runs', pct: 0, cls: '' });
          }
          return;
        }
        const runs = Number(r.runs || 0);
        const pct = Math.max(0, Math.min(100, Math.round(Number(r.pass_rate || 0) * 100)));
        const tokens = Number(r.avg_local_tokens || 0);
        const sub = `${runs} run${runs === 1 ? '' : 's'} ┬╖ ${tokens ? `${fmtInt(tokens)} tok ┬╖ ` : ''}${fmtSec(r.avg_duration_ms)} avg`;
        items.push({ label: routeLabels[route] || route, val: `${pct}% pass`, sub, pct, cls: pct >= 70 ? 'ok' : pct >= 40 ? 'warn' : 'bad' });
      });
      efficiencyEl.innerHTML = items.map((it) => `
        <div class="route-bar-item">
          <div class="row-between"><span>${esc(it.label)}</span><strong class="tnum">${esc(it.val)}</strong></div>
          <div class="meter-track"><div class="meter-fill ${it.cls}" style="width:${it.pct}%"></div></div>
          <span class="hint">${esc(it.sub)}</span>
        </div>`).join('');
    }

    const taxEl = document.getElementById('learning-taxonomy');
    if (taxEl) {
      const entries = Object.entries(learning.failure_taxonomy || {});
      taxEl.innerHTML = entries.length
        ? entries.map(([k, v]) => `<span class="pill warn">${esc(k)}: ${esc(v)}</span>`).join('')
        : '<span class="pill ok">No failures recorded</span>';
    }

    const hintsEl = document.getElementById('learning-hints');
    if (hintsEl) {
      const hints = learning.adapted_hints || [];
      hintsEl.innerHTML = hints.length
        ? hints.map((h) => `<li>${esc(h)}</li>`).join('')
        : '<li>No adaptation warnings ΓÇö pipeline nominal.</li>';
    }

    recentEpisodesCache = learning.recent_episodes || [];
    const epsEl = document.getElementById('learning-episodes');
    if (epsEl) {
      epsEl.innerHTML = recentEpisodesCache.length
        ? recentEpisodesCache.slice(0, 5).map((ep, idx) => {
          const stCls = ep.status === 'passed' ? 'ok' : (ep.status === 'planned' ? 'info' : 'warn');
          return `
            <button type="button" class="episode-row" data-ep-idx="${idx}">
              <div>
                <div><code>${esc(ep.ticket_id)}</code> ┬╖ <strong>${esc(ep.route_chosen)}</strong></div>
                <div class="hint">${esc(String(ep.goal || '').slice(0, 72))}</div>
              </div>
              <span class="pill ${stCls}">${esc(ep.status)} (${Math.round(Number(ep.confidence || 0) * 100)}%)</span>
            </button>`;
        }).join('')
        : '<div class="hint">No plan episodes yet. Click "Plan" on any ticket in Pro Mode.</div>';
    }
  }

  const episodesListEl = document.getElementById('learning-episodes');
  if (episodesListEl) {
    episodesListEl.addEventListener('click', (ev) => {
      const row = ev.target.closest('button[data-ep-idx]');
      if (!row) return;
      const ep = recentEpisodesCache[Number(row.dataset.epIdx)];
      if (!ep) return;
      renderPlanView({
        ticket_id: ep.ticket_id,
        goal: ep.goal,
        policy_status: ep.route_chosen === 'tier3_cloud' ? 'ESCALATE_CLOUD' : 'LOCAL_SAFE',
        route_chosen: ep.route_chosen,
        confidence: ep.confidence,
        estimated_prompt_tokens: '-',
        tier_token_limit: '-',
        route_reason: ep.notes || 'Historical plan episode',
        steps: ep.steps || [],
        hints: ep.notes ? [ep.notes] : [],
      });
    });
  }

  const btnRefreshLearning = document.getElementById('btn-refresh-learning');
  if (btnRefreshLearning) {
    btnRefreshLearning.addEventListener('click', async () => {
      const data = await api('/api/learning');
      renderLearningPanel(data);
      toast('Refreshed learning & planning metrics');
    });
  }

  let lastTasksSnapshot = null;
  let sprintLiveTimer = null;
  let activeTicketId = '';
  let expandedTicketId = '';
  let showAllTasks = false;
  let taskSearchQuery = '';

  function isBlockerTicket(t) {
    return /release blocker/i.test(String(t?.title || ''));
  }

  function friendlyStatus(status, tid, ticket) {
    if (tid && tid === activeTicketId) return { label: 'RunningΓÇª', cls: 'info' };
    if (status === 'passed') return { label: 'Done Γ£ô', cls: 'ok' };
    if (status === 'pending') return { label: 'Waiting', cls: isBlockerTicket(ticket) ? 'bad' : 'info' };
    if (status === 'escalated' || status === 'failed') {
      if (ticket && ticket.tier === 'tier3_cloud') return { label: 'Blocked', cls: 'warn' };
      return { label: 'Needs Review', cls: 'warn' };
    }
    return { label: status || 'unknown', cls: '' };
  }

  function taskSortRank(t) {
    if (t.id === activeTicketId) return 0;
    if (isBlockerTicket(t) && t.status !== 'passed') return 1;
    if (t.status === 'escalated' || t.status === 'failed') return 2;
    if (t.status === 'pending') return 3;
    return 4;
  }

  function ticketNumericId(id) {
    const m = String(id || '').match(/(\d+)$/);
    return m ? Number(m[1]) : 0;
  }

  function renderTasksFromState(s) {
    if (!s) return;
    lastTasksSnapshot = s;
    const tickets = s.tickets || [];
    const pendingCount = tickets.filter((t) => t.status === 'pending').length;
    const reviewCount = tickets.filter((t) => t.status === 'escalated' || t.status === 'failed').length;
    const doneCount = tickets.filter((t) => t.status === 'passed').length;

    const kpisEl = document.getElementById('task-kpis');
    if (kpisEl) {
      kpisEl.innerHTML = [
        ['Waiting', pendingCount],
        ['Done Γ£ô', doneCount],
        ['Needs Review', reviewCount],
        ['Cloud Tokens Saved', Number(s.ledger?.total_cloud_tokens_saved || 0).toLocaleString()],
      ].map(([l, v]) => `<div class="kpi"><div class="lbl">${esc(l)}</div><div class="val">${esc(v)}</div></div>`).join('');
    }

    const openCount = tickets.filter((t) => t.status !== 'passed' && t.status !== 'skipped').length;
    const countsMap = {
      open: openCount,
      pending: pendingCount,
      escalated: reviewCount,
      all: tickets.length,
      passed: doneCount,
    };
    const labelMap = {
      open: 'Open',
      pending: 'Waiting',
      escalated: 'Review',
      all: 'All',
      passed: 'Done',
    };
    document.querySelectorAll('#sprint-filter-pills button[data-tfilter]').forEach((b) => {
      const k = b.dataset.tfilter;
      if (k && Object.prototype.hasOwnProperty.call(countsMap, k)) {
        b.textContent = `${labelMap[k]} (${countsMap[k]})`;
      }
      b.classList.toggle('active', k === currentTaskFilter);
    });

    const runBtn = document.getElementById('btn-run-sprint');
    if (runBtn && !sprintLiveTimer) {
      runBtn.textContent = pendingCount > 0 ? `Run (${pendingCount})` : 'All Done Γ£ô';
      runBtn.classList.toggle('btn-primary', pendingCount > 0);
      runBtn.classList.toggle('btn-soft', pendingCount === 0);
    }
    const retryBtn = document.getElementById('btn-retry-failed');
    if (retryBtn) {
      retryBtn.textContent = `Retry Failed (${reviewCount})`;
      retryBtn.disabled = reviewCount === 0;
    }

    const q = taskSearchQuery.trim().toLowerCase();
    const filtered = tickets
      .filter((t) => {
        if (currentTaskFilter === 'open') {
          if (t.status === 'passed' || t.status === 'skipped') return false;
        } else if (currentTaskFilter === 'escalated') {
          if (t.status !== 'escalated' && t.status !== 'failed') return false;
        } else if (currentTaskFilter !== 'all' && t.status !== currentTaskFilter) {
          return false;
        }
        if (!q) return true;
        const hay = `${t.id || ''} ${t.title || ''} ${(t.target_files || []).join(' ')}`.toLowerCase();
        return hay.includes(q);
      })
      .slice()
      .sort((a, b) => {
        const ra = taskSortRank(a);
        const rb = taskSortRank(b);
        if (ra !== rb) return ra - rb;
        return ticketNumericId(b.id) - ticketNumericId(a.id);
      });

    const TASK_PAGE_CAP = 20;
    const visibleRows = showAllTasks ? filtered : filtered.slice(0, TASK_PAGE_CAP);
    const moreBar = document.getElementById('tasks-more-bar');
    const moreBtn = document.getElementById('btn-tasks-show-all');
    if (moreBar && moreBtn) {
      const hasOverflow = filtered.length > TASK_PAGE_CAP;
      moreBar.classList.toggle('hidden', !hasOverflow);
      if (hasOverflow) {
        moreBtn.textContent = showAllTasks ? 'Show top 20' : `Show all (${filtered.length}) ΓåÆ`;
      }
    }

    const rowsEl = document.getElementById('ticket-rows');
    if (rowsEl) {
      rowsEl.innerHTML = visibleRows.length
        ? visibleRows.map((t) => {
          const st = friendlyStatus(t.status, t.id, t);
          const isRunning = t.id === activeTicketId;
          const isBlocker = isBlockerTicket(t) && t.status !== 'passed';
          const isReview = t.status === 'escalated' || t.status === 'failed';
          const rowCls = isRunning ? 'row-running' : isBlocker ? 'row-blocker' : isReview ? 'row-review' : '';
          const fileShort = (t.target_files || [])[0] || '';
          const fileBase = fileShort ? fileShort.split(/[\\/]/).pop() : '';
          const cleanTitle = String(t.title || '').replace(/^Release blocker:\s*/i, '');
          const isExpanded = expandedTicketId === t.id;
          const filesList = (t.target_files || []).length
            ? (t.target_files || []).map((f) => `<code>${esc(f)}</code>`).join(', ')
            : '<span>None specified</span>';
          const metaExtras = [t.complexity, t.route_hint, t.model_preference].filter(Boolean).map((m) => `<code>${esc(m)}</code>`).join(' ┬╖ ');
          const detailRow = isExpanded
            ? `<tr class="ticket-scope-row">
                <td colspan="4">
                  <div class="subpanel" style="margin:2px 0">
                    <div class="meta-line" style="font-size:12px">
                      <strong>Tier:</strong> ${esc(t.tier || 'default')}
                      ┬╖ <strong>Tries:</strong> <span class="tnum">${t.attempts}/${t.max_attempts}</span>
                      ┬╖ <strong>Files:</strong> ${filesList}
                      ${metaExtras ? ` ┬╖ <strong>Hints:</strong> ${metaExtras}` : ''}
                    </div>
                    ${t.goal ? `<div class="hint mt-xs"><strong>Goal:</strong> ${esc(t.goal)}</div>` : ''}
                    ${t.verify_cmd ? `<div class="hint mt-xs"><strong>Verify:</strong> <code>${esc(t.verify_cmd)}</code></div>` : ''}
                    ${t.last_error ? `<div class="hint mt-xs"><strong>Last note:</strong> ${esc(String(t.last_error).slice(0, 260))}</div>` : ''}
                    <div class="inline-group mt-xs">
                      <button type="button" class="btn-soft" data-tact="escalation" data-tid="${esc(t.id)}">Copy Escalation Pack</button>
                      <button type="button" class="btn-soft" data-tact="policy" data-tid="${esc(t.id)}">Check Tier Policy</button>
                    </div>
                  </div>
                </td>
              </tr>`
            : '';
          return `
        <tr class="${rowCls}">
          <td class="task-id-cell"><code>${esc(t.id)}</code></td>
          <td><span class="task-status-txt ${st.cls}">${esc(st.label)}</span></td>
          <td class="task-main-cell" tabindex="0" role="button" aria-expanded="${isExpanded ? 'true' : 'false'}" data-toggle-scope="${esc(t.id)}" title="${esc(t.title)}${fileShort ? ' ΓÇö ' + esc(fileShort) : ''} (click for details)">
            ${isBlocker ? '<span class="task-prio-tag">Blocker</span>' : ''}<span class="task-title-txt">${esc(cleanTitle)}</span>${fileBase ? `<span class="task-file-dim">${esc(fileBase)}</span>` : ''}
          </td>
          <td class="task-actions-cell">
            <div class="task-actions-inner">
              <button type="button" class="btn-soft" data-tact="run-local" data-tid="${esc(t.id)}" title="Run this ticket">Run</button>
              <button type="button" class="btn-soft" data-tact="scope" data-tid="${esc(t.id)}" title="Show files, tries, goal, and verify command">${isExpanded ? 'Hide' : 'Scope'}</button>
              <details class="row-menu">
                <summary class="btn-ghost-sm" aria-label="More ticket actions">Γï»</summary>
                <div class="action-menu-panel" role="menu">
                  <button type="button" class="menu-item" data-tact="escalation" data-tid="${esc(t.id)}">Escalation Pack</button>
                  <button type="button" class="menu-item" data-tact="plan" data-tid="${esc(t.id)}">Plan Steps</button>
                  <button type="button" class="menu-item" data-tact="reset" data-tid="${esc(t.id)}">Reset Ticket</button>
                  <button type="button" class="menu-item translate-json-btn" data-tid="${esc(t.id)}">Translate Output</button>
                </div>
              </details>
            </div>
          </td>
        </tr>${detailRow}`;
        }).join('')
        : '<tr><td colspan="4" class="hint">No tasks match the selected filter.</td></tr>';
    }
  }

  function renderSprintLive(live) {
    if (!live) return;
    activeTicketId = live.running ? (live.current_ticket_id || '') : '';
    const panelEl = document.getElementById('sprint-live-panel');
    const hasActivity = Boolean(live.running || (Array.isArray(live.events) && live.events.length > 0));
    if (panelEl) panelEl.classList.toggle('hidden', !hasActivity);
    const summaryEl = document.getElementById('sprint-live-summary');
    const counterEl = document.getElementById('sprint-live-counter');
    const timerEl = document.getElementById('sprint-live-timer');
    const fillEl = document.getElementById('sprint-progress-fill');
    const feedEl = document.getElementById('sprint-event-feed');

    if (summaryEl) summaryEl.textContent = live.summary || 'Ready.';
    const total = Number(live.total_count || 0);
    const done = Number(live.completed_count || 0);
    if (counterEl) counterEl.textContent = `${done} / ${total}`;
    if (timerEl) timerEl.textContent = `${Number(live.elapsed_s || 0).toFixed(1)}s`;
    if (fillEl) {
      const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : (live.running ? 12 : 0);
      fillEl.style.width = `${live.running && pct === 0 ? 12 : pct}%`;
      fillEl.classList.toggle('is-running', Boolean(live.running));
    }

    if (feedEl) {
      const events = live.events || [];
      feedEl.innerHTML = events.length
        ? events.slice(0, 6).map((ev) => `<div class="event-item ${esc(ev.kind || 'info')}"><span class="event-time">${esc(ev.time || '')}</span><span>${esc(ev.text || '')}</span></div>`).join('')
        : '<div class="hint">No recent activity yet.</div>';
    }

    if (live.pr_preview && taskConsole && !live.running) {
      taskConsole.textContent = JSON.stringify(
        { pr_url: live.pr_url || '', pr_preview: live.pr_preview },
        null,
        2
      );
    }

    if (lastTasksSnapshot) renderTasksFromState(lastTasksSnapshot);
  }

  function stopSprintLivePolling() {
    if (sprintLiveTimer) {
      clearInterval(sprintLiveTimer);
      sprintLiveTimer = null;
    }
    const runBtn = document.getElementById('btn-run-sprint');
    if (runBtn) runBtn.disabled = false;
  }

  let sprintLiveInFlight = false;
  async function pollSprintLive() {
    if (sprintLiveInFlight) return null;
    sprintLiveInFlight = true;
    try {
      const live = await api('/api/sprint/live');
      renderSprintLive(live);
      if (!live.running && sprintLiveTimer) {
        stopSprintLivePolling();
        await loadTasks();
      }
      return live;
    } catch {
      return null;
    } finally {
      sprintLiveInFlight = false;
    }
  }

  function startSprintLivePolling() {
    stopSprintLivePolling();
    const runBtn = document.getElementById('btn-run-sprint');
    if (runBtn) {
      runBtn.disabled = true;
      runBtn.textContent = 'RunningΓÇª';
    }
    sprintLiveTimer = setInterval(pollSprintLive, 750);
  }

  async function loadGitStatus() {
    const pill = document.getElementById('git-status-pill');
    if (!pill) return;
    try {
      const gs = await api('/api/git/status');
      const ahead = Number(gs.ahead || 0);
      const behind = Number(gs.behind || 0);
      const dirty = Number(gs.dirty_count || 0);
      const syncParts = [];
      if (ahead) syncParts.push(`Γåæ${ahead}`);
      if (behind) syncParts.push(`Γåô${behind}`);
      const syncTxt = syncParts.length ? syncParts.join(' ') : 'up to date';
      const dirtyTxt = dirty ? ` ┬╖ ${dirty} unsaved` : '';
      pill.textContent = `Git: ${gs.branch || 'unknown'} ┬╖ ${syncTxt}${dirtyTxt}`;
      pill.className = `pill ${dirty || behind ? 'warn' : 'ok'}`;
    } catch {
      pill.textContent = 'Git: Unavailable';
      pill.className = 'pill warn';
    }
  }

  async function loadTasks() {
    const s = await api('/api/state');
    applyStateSnapshot(s);
    await loadGitStatus();
  }

  const taskConsole = document.getElementById('task-console');
  document.getElementById('btn-refresh-tasks').addEventListener('click', () => {
    loadTasks();
    pollSprintLive();
  });

  const filterPillsEl = document.getElementById('sprint-filter-pills');
  if (filterPillsEl) {
    filterPillsEl.querySelectorAll('button[data-tfilter]').forEach((b) => b.classList.toggle('active', b.dataset.tfilter === currentTaskFilter));
    filterPillsEl.addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-tfilter]');
      if (!btn) return;
      currentTaskFilter = btn.dataset.tfilter || 'all';
      showAllTasks = false;
      try { localStorage.setItem('ai-os-task-filter', currentTaskFilter); } catch (_) {}
      filterPillsEl.querySelectorAll('button[data-tfilter]').forEach((b) => b.classList.toggle('active', b === btn));
      if (lastTasksSnapshot) renderTasksFromState(lastTasksSnapshot);
    });
  }

  document.getElementById('btn-tasks-show-all')?.addEventListener('click', () => {
    showAllTasks = !showAllTasks;
    if (lastTasksSnapshot) renderTasksFromState(lastTasksSnapshot);
  });

  document.getElementById('task-search')?.addEventListener('input', (ev) => {
    taskSearchQuery = ev.target.value || '';
    showAllTasks = false;
    if (lastTasksSnapshot) renderTasksFromState(lastTasksSnapshot);
  });

  document.getElementById('btn-copy-escalation')?.addEventListener('click', async () => {
    const tickets = Array.isArray(lastTasksSnapshot?.tickets) ? lastTasksSnapshot.tickets : [];
    const flagged = tickets.filter((t) => t.status === 'escalated' || t.status === 'failed').slice(-5);
    const rd = latestReadiness;
    const pack = [
      '# Tier 3 Escalation Pack (<= 1,500 tokens)',
      rd ? `Readiness: ${rd.overall_pct}% (Before ${rd.phases?.before_boot?.pct ?? 0}% ┬╖ After ${rd.phases?.after_boot?.pct ?? 0}%) ┬╖ Boundary clean: ${rd.separation?.clean}` : 'Readiness: unknown',
      '',
      '## Flagged Tickets',
      ...(flagged.length ? flagged.map((t) => `- ${t.id} [${t.status}] ${t.title} ΓÇö file: ${t.file || 'n/a'} (attempts: ${t.attempts || 0})`) : ['- None currently failed or escalated.']),
      '',
      '## Question',
      'Review the diff/failures above and suggest the smallest safe patch respecting AGENTS.md invariants (single GPU resident, 5300/4800 MB caps, Studio excluded from os/Containerfile).',
    ].join('\n');
    try {
      await navigator.clipboard.writeText(pack);
      toast('Escalation pack copied!');
    } catch (_) {
      document.getElementById('task-console').textContent = pack;
      toast('Escalation pack printed to Technical Output.');
    }
  });

  async function launchAsyncSprint(limit = 3) {
    const sel = document.getElementById('run-backend-select');
    const backend = sel ? sel.value : 'auto';
    const runRes = await api('/api/sprint/run', { backend, limit, async: true });
    taskConsole.textContent = JSON.stringify(runRes, null, 2);
    if (runRes.live) renderSprintLive(runRes.live);
    if (runRes.started || runRes.already_running) {
      startSprintLivePolling();
    } else if (runRes.learning) {
      renderLearningPanel(runRes.learning);
      toast(runRes.detail || 'All tasks are up to date');
    }
    return runRes;
  }

  async function createSprintPreset(preset) {
    try {
      const autoRun = Boolean(document.getElementById('chk-sprint-autorun')?.checked);
      const res = await api('/api/sprint/create', { preset });
      taskConsole.textContent = JSON.stringify(res, null, 2);
      const createdCount = (res.created || []).length;
      const reusedCount = (res.reused || []).length;
      const totalReady = createdCount + reusedCount;
      await loadTasks();
      if (res.already_done) {
        const msg = res.detail || 'All built-in tasks are already complete Γ£ô';
        const sumEl = document.getElementById('sprint-live-summary');
        if (sumEl) sumEl.textContent = msg;
        toast(msg);
      } else if (autoRun && totalReady > 0) {
        toast(`Running ${totalReady} task${totalReady === 1 ? '' : 's'} liveΓÇª`);
        await launchAsyncSprint(Math.min(5, totalReady));
      } else if (createdCount > 0) {
        toast(`Added ${createdCount} task${createdCount === 1 ? '' : 's'} to queue`);
      } else if (reusedCount > 0) {
        toast(`${reusedCount} matching task(s) already waiting`);
      }
    } catch (err) {
      toast(`Could not start task: ${err.message || err}`);
    }
  }

  const btnSprintOs = document.getElementById('btn-sprint-os');
  if (btnSprintOs) btnSprintOs.addEventListener('click', () => createSprintPreset('os-layering'));
  const btnSprintSafety = document.getElementById('btn-sprint-safety');
  if (btnSprintSafety) btnSprintSafety.addEventListener('click', () => createSprintPreset('safety-audit'));
  const btnSprintPhase3 = document.getElementById('btn-sprint-phase3');
  if (btnSprintPhase3) btnSprintPhase3.addEventListener('click', () => createSprintPreset('phase3-build'));

  const quickTaskForm = document.getElementById('quick-task-form');
  const btnToggleQuick = document.getElementById('btn-toggle-quick-task');
  if (btnToggleQuick && quickTaskForm) {
    btnToggleQuick.addEventListener('click', () => {
      quickTaskForm.classList.toggle('hidden');
    });
    quickTaskForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const fd = new FormData(quickTaskForm);
      const payload = {
        preset: 'custom',
        title: String(fd.get('title') || '').trim(),
        file: String(fd.get('file') || '').trim(),
        goal: String(fd.get('goal') || '').trim(),
        verify: String(fd.get('verify') || '').trim(),
      };
      try {
        const res = await api('/api/sprint/create', payload);
        taskConsole.textContent = JSON.stringify(res, null, 2);
        quickTaskForm.reset();
        quickTaskForm.classList.add('hidden');
        const created = (res.created || [])[0] || (res.reused || [])[0];
        toast(`Added task ${created?.id || ''}`);
        await loadTasks();
        if (Boolean(document.getElementById('chk-sprint-autorun')?.checked)) {
          await launchAsyncSprint(1);
        }
      } catch (err) {
        toast(`Add task failed: ${err.message || err}`);
      }
    });
  }

  const btnRunSprint = document.getElementById('btn-run-sprint');
  if (btnRunSprint) {
    btnRunSprint.addEventListener('click', async () => {
      try {
        await launchAsyncSprint(3);
      } catch (err) {
        toast(`Run failed: ${err.message || err}`);
      }
    });
  }

  const btnRetryFailed = document.getElementById('btn-retry-failed');
  if (btnRetryFailed) {
    btnRetryFailed.addEventListener('click', async () => {
      try {
        const res = await api('/api/sprint/retry-failed', {});
        taskConsole.textContent = JSON.stringify(res, null, 2);
        const n = (res.reset_ids || []).length;
        toast(n ? `Ready to retry ${n} task(s)` : 'Nothing needs review');
        await loadTasks();
      } catch (err) {
        toast(`Retry failed: ${err.message || err}`);
      }
    });
  }

  const btnPreviewPr = document.getElementById('btn-preview-pr');
  if (btnPreviewPr) {
    btnPreviewPr.addEventListener('click', async () => {
      try {
        const res = await api('/api/git/pr', { draft: true, dry_run: true });
        taskConsole.textContent = JSON.stringify(res, null, 2);
        const drawer = document.querySelector('.tech-drawer');
        if (drawer) drawer.open = true;
        toast(`Draft PR preview ready (${res.branch || ''})`);
      } catch (err) {
        toast(`PR preview failed: ${err.message || err}`);
      }
    });
  }

  const btnCreatePr = document.getElementById('btn-create-pr');
  if (btnCreatePr) {
    btnCreatePr.addEventListener('click', async () => {
      btnCreatePr.disabled = true;
      try {
        const res = await api('/api/git/pr', { draft: true, dry_run: false });
        taskConsole.textContent = JSON.stringify(res, null, 2);
        toast(res.ok ? `Draft PR opened: ${res.url || res.branch}` : `PR failed: ${res.detail || ''}`);
        await loadGitStatus();
      } catch (err) {
        toast(`PR failed: ${err.message || err}`);
      } finally {
        btnCreatePr.disabled = false;
      }
    });
  }

  const btnSprintCi = document.getElementById('btn-sprint-local-ci');
  if (btnSprintCi) {
    btnSprintCi.addEventListener('click', async () => {
      btnSprintCi.disabled = true;
      toast('Running local check (0 tokens)ΓÇª');
      try {
        const res = await api('/api/local-ci', {});
        taskConsole.textContent = res.output || JSON.stringify(res, null, 2);
        toast(res.ok ? 'All local checks passed (0 tokens)' : `Local check failed (exit ${res.exit_code})`);
      } catch (err) {
        toast(`Local check error: ${err.message || err}`);
      } finally {
        btnSprintCi.disabled = false;
      }
    });
  }

  function renderSprintSchedule(sched) {
    if (!sched) return;
    const chk = document.getElementById('chk-sprint-schedule');
    const sel = document.getElementById('sel-schedule-interval');
    const pill = document.getElementById('schedule-status-pill');
    const chkPr = document.getElementById('chk-autopilot-pr');
    if (chk) chk.checked = Boolean(sched.enabled);
    if (sel && sched.interval_min) sel.value = String(sched.interval_min);
    if (chkPr && typeof sched.auto_pr === 'boolean') chkPr.checked = sched.auto_pr;
    if (pill) {
      if (sched.enabled) {
        pill.textContent = `Auto every ${sched.interval_min || 60}m`;
        pill.className = 'pill ok';
      } else {
        pill.textContent = 'Schedule: OFF';
        pill.className = 'pill';
      }
    }
  }

  async function loadSprintSchedule() {
    try {
      const sched = await api('/api/sprint/schedule');
      renderSprintSchedule(sched);
    } catch {
      // ignore if endpoint unavailable
    }
  }

  async function saveSprintSchedule() {
    const chk = document.getElementById('chk-sprint-schedule');
    const sel = document.getElementById('sel-schedule-interval');
    const chkPr = document.getElementById('chk-autopilot-pr');
    const routeSel = document.getElementById('run-backend-select');
    try {
      const res = await api('/api/sprint/schedule', {
        enabled: Boolean(chk?.checked),
        interval_min: Number(sel?.value || 60),
        auto_pr: Boolean(chkPr?.checked),
        backend: routeSel ? routeSel.value : 'auto',
      });
      renderSprintSchedule(res);
      toast(res.enabled ? `Auto-Schedule ON (every ${res.interval_min}m)` : 'Auto-Schedule OFF');
    } catch (err) {
      toast(`Schedule error: ${err.message || err}`);
    }
  }

  const btnAutopilotSprint = document.getElementById('btn-sprint-autopilot');
  if (btnAutopilotSprint) {
    btnAutopilotSprint.addEventListener('click', async () => {
      setSubTab('before', 'tasks');
      btnAutopilotSprint.disabled = true;
      const routeSel = document.getElementById('run-backend-select');
      const chkPr = document.getElementById('chk-autopilot-pr');
      const backend = routeSel ? routeSel.value : 'auto';
      const autoPr = Boolean(chkPr?.checked);
      toast(`Auto-Pilot started (${backend}, ${autoPr ? 'Draft PR ON' : 'PR Preview'})ΓÇª`);
      try {
        const res = await api('/api/sprint/autopilot', {
          backend,
          limit: 3,
          auto_pr: autoPr,
          async: true,
        });
        taskConsole.textContent = JSON.stringify(res, null, 2);
        if (res.live) renderSprintLive(res.live);
        if (res.started || res.already_running) {
          startSprintLivePolling();
        }
      } catch (err) {
        toast(`Auto-Pilot failed: ${err.message || err}`);
      } finally {
        btnAutopilotSprint.disabled = false;
      }
    });
  }

  const chkScheduleEl = document.getElementById('chk-sprint-schedule');
  const selScheduleEl = document.getElementById('sel-schedule-interval');
  const chkAutopilotPrEl = document.getElementById('chk-autopilot-pr');
  const btnNightlyEl = document.getElementById('btn-preset-nightly');
  if (chkScheduleEl) chkScheduleEl.addEventListener('change', saveSprintSchedule);
  if (selScheduleEl) selScheduleEl.addEventListener('change', saveSprintSchedule);
  if (chkAutopilotPrEl) chkAutopilotPrEl.addEventListener('change', saveSprintSchedule);
  if (btnNightlyEl) {
    btnNightlyEl.addEventListener('click', async () => {
      if (chkScheduleEl) chkScheduleEl.checked = true;
      if (selScheduleEl) selScheduleEl.value = '1440';
      await saveSprintSchedule();
      toast('Nightly Auto-Check preset enabled (24h)');
    });
  }

  loadGitStatus();
  loadSprintSchedule();
  pollSprintLive();
  document.getElementById('ticket-rows').addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter' && ev.key !== ' ') return;
    const scopeCell = ev.target.closest('[data-toggle-scope]');
    if (!scopeCell) return;
    ev.preventDefault();
    const tid = scopeCell.dataset.toggleScope;
    expandedTicketId = expandedTicketId === tid ? '' : tid;
    if (lastTasksSnapshot) renderTasksFromState(lastTasksSnapshot);
  });
  document.getElementById('ticket-rows').addEventListener('click', async (ev) => {
    const scopeCell = ev.target.closest('[data-toggle-scope]');
    if (scopeCell) {
      const tid = scopeCell.dataset.toggleScope;
      expandedTicketId = expandedTicketId === tid ? '' : tid;
      if (lastTasksSnapshot) renderTasksFromState(lastTasksSnapshot);
      return;
    }
    const btn = ev.target.closest('button[data-tact]');
    if (!btn) return;
    const openMenu = btn.closest('details.row-menu');
    if (openMenu) openMenu.open = false;
    const id = btn.dataset.tid;
    if (btn.dataset.tact === 'scope') {
      expandedTicketId = expandedTicketId === id ? '' : id;
      if (lastTasksSnapshot) renderTasksFromState(lastTasksSnapshot);
      return;
    }
    btn.disabled = true;
    try {
      let res;
      if (btn.dataset.tact === 'escalation') {
        res = await api('/api/bridge/escalation/' + encodeURIComponent(id) + '?log=1');
        if (res && res.ok && res.text) {
          let copied = false;
          try {
            await navigator.clipboard.writeText(res.text);
            copied = true;
          } catch (_) {}
          const box = document.getElementById('bridge-escalation-preview');
          const titleEl = document.getElementById('bridge-esc-title');
          const textEl = document.getElementById('bridge-esc-text');
          if (box && textEl) {
            if (titleEl) titleEl.textContent = `Escalation Pack ┬╖ ${id} (~${res.token_estimate} / ${res.max_tokens} tokens)`;
            textEl.value = res.text;
            box.classList.remove('hidden');
          }
          toast(copied ? `Escalation pack copied (~${res.token_estimate} tok)` : `Escalation pack ready (~${res.token_estimate} tok)`);
          loadBridgeOverview(true);
        }
        return;
      }
      if (btn.dataset.tact === 'plan') {
        res = await api('/api/learning/plan', { ticket_id: id });
        if (res.plan) renderPlanView(res.plan);
        if (res.learning) renderLearningPanel(res.learning);
      } else if (btn.dataset.tact === 'policy') {
        res = await api('/api/check-policy', { ticket_id: id });
      } else if (btn.dataset.tact === 'run-local') {
        const sel = document.getElementById('run-backend-select');
        const backend = sel ? sel.value : 'auto';
        res = await api('/api/run', { ticket_id: id, backend });
      } else {
        res = await api('/api/reset', { ticket_id: id });
      }
      document.getElementById('task-console').textContent = JSON.stringify(res, null, 2);
      renderJsonTranslator(res, id);
      await pollState();
    } finally {
      btn.disabled = false;
    }
  });

  /* --- JSON Terminal Translator --- */
  let lastJsonResponse = null;
  let lastJsonTicketId = null;

  function translateJsonToPlainEnglish(res) {
    if (!res || typeof res !== 'object') {
      return '<div class="hint">No JSON data to translate.</div>';
    }

    const status = res.status || 'unknown';
    const ticketId = res.ticket_id || lastJsonTicketId || 'unknown';
    const reason = res.reason || '';
    const route = res.route || '';
    const cloudTokensSaved = res.cloud_tokens_saved || 0;
    const localTokensUsed = res.local_tokens_used || 0;
    const verifyCmd = res.verify_cmd || '';
    const rollback = res.rollback || false;

    let html = '';

    // Status translation
    let statusMsg = '';
    let statusCls = 'info';
    switch (status) {
      case 'passed':
        statusMsg = 'Γ£ô <strong>Success:</strong> The ticket completed successfully.';
        statusCls = 'ok';
        break;
      case 'failed':
        statusMsg = 'Γ£ò <strong>Failed:</strong> The ticket did not pass verification.';
        statusCls = 'bad';
        break;
      case 'running':
        statusMsg = 'ΓùÉ <strong>Running:</strong> The ticket is currently executing.';
        statusCls = 'warn';
        break;
      case 'pending':
        statusMsg = 'Γùï <strong>Pending:</strong> The ticket is waiting to run.';
        statusCls = 'info';
        break;
      case 'escalated':
        statusMsg = 'Γû▓ <strong>Escalated:</strong> The ticket requires human review before it can run.';
        statusCls = 'bad';
        break;
      case 'rolled_back':
        statusMsg = 'Γå║ <strong>Rolled Back:</strong> Changes were undone after a failure.';
        statusCls = 'warn';
        break;
      case 'backend_offline':
        statusMsg = 'Γèÿ <strong>Backend Offline:</strong> The AI model server is not available.';
        statusCls = 'bad';
        break;
      default:
        statusMsg = `ΓÇó <strong>Status:</strong> ${esc(status)}`;
    }
    html += `<div class="result-status ${statusCls}">${statusMsg}</div>`;

    // Ticket info
    if (ticketId) {
      html += `<div class="result-ticket"><strong>Ticket ID:</strong> ${esc(ticketId)}</div>`;
    }

    // Reason
    if (reason) {
      html += `<div class="result-reason"><strong>Why:</strong> ${esc(reason)}</div>`;
    }

    // Route
    if (route) {
      let routeDesc = '';
      switch (route) {
        case 'gpu_gateway': routeDesc = 'GPU model (uses VRAM)'; break;
        case 'cpu_router': routeDesc = 'CPU model (0 MB VRAM)'; break;
        case 'dry_run': routeDesc = 'Dry run (no actual changes)'; break;
        case 'tier3_cloud': routeDesc = 'Cloud model (requires human approval)'; break;
        default: routeDesc = esc(route);
      }
      html += `<div class="result-route"><strong>Route:</strong> ${routeDesc}</div>`;
    }

    // Token info
    if (cloudTokensSaved > 0) {
      html += `<div class="result-tokens"><strong>Cloud tokens saved:</strong> ${cloudTokensSaved.toLocaleString()}</div>`;
    }
    if (localTokensUsed > 0) {
      html += `<div class="result-tokens"><strong>Local tokens used:</strong> ${localTokensUsed.toLocaleString()}</div>`;
    }

    // Verify command
    if (verifyCmd) {
      html += `<div class="result-verify"><strong>Verification command:</strong> <code>${esc(verifyCmd)}</code></div>`;
    }

    // Rollback notice
    if (rollback) {
      html += `<div class="result-rollback"><strong>Rollback:</strong> Changes were automatically undone.</div>`;
    }

    // Raw JSON note
    html += `<div class="result-note"><em>See the raw JSON above for full technical details.</em></div>`;

    return html;
  }

  function renderJsonTranslator(res, ticketId) {
    const output = document.getElementById('json-translator-output');
    if (!output) return;
    if (!res) {
      output.innerHTML = '<div class="hint">No JSON response to translate yet. Run a ticket first.</div>';
      return;
    }
    lastJsonResponse = res;
    lastJsonTicketId = ticketId || null;
    output.innerHTML = translateJsonToPlainEnglish(res);
  }

  // Translate Last Result button
  document.getElementById('btn-translate-last').addEventListener('click', () => {
    renderJsonTranslator(lastJsonResponse, lastJsonTicketId);
  });

  // Clear button
  document.getElementById('btn-translate-clear').addEventListener('click', () => {
    const output = document.getElementById('json-translator-output');
    if (output) output.innerHTML = '<div class="hint">Cleared. Run a ticket to generate JSON.</div>';
    lastJsonResponse = null;
    lastJsonTicketId = null;
  });

  /* --- Per-task Translate JSON button --- */
  document.getElementById('ticket-rows').addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button.translate-json-btn');
    if (!btn) return;
    const openMenu = btn.closest('details.row-menu');
    if (openMenu) openMenu.open = false;
    btn.disabled = true;
    const tid = btn.dataset.tid;
    try {
      const res = await api('/api/task-summary/' + encodeURIComponent(tid));
      document.getElementById('task-console').textContent = JSON.stringify(res, null, 2);
      renderJsonTranslator(res, tid);
    } catch (_) {
      document.getElementById('task-console').textContent = 'Failed to load task summary.';
    } finally {
      btn.disabled = false;
    }
  });

  /* --- Global Command Palette (Ctrl+K) & Keyboard Shortcuts --- */
  const cmdkBackdrop = document.getElementById('cmdk-backdrop');
  const cmdkInput = document.getElementById('cmdk-input');
  const cmdkList = document.getElementById('cmdk-list');
  let cmdkActions = [];
  let cmdkIndex = 0;

  function buildCmdkActions() {
    return [
      { label: 'Overview ΓÇö Before & After Map', hint: '1', run: () => gotoStep(1) },
      { label: 'Before Boot ΓÇö CI & ISO', hint: '2', run: () => { gotoStep(2); setSubTab('before', 'ci'); } },
      { label: 'Before Boot ΓÇö Tasks & PRs', hint: '2', run: () => { gotoStep(2); setSubTab('before', 'tasks'); } },
      { label: 'Before Boot ΓÇö Updates & Studio', hint: '2', run: () => { gotoStep(2); setSubTab('before', 'updates'); } },
      { label: 'After Boot ΓÇö Capabilities & Services', hint: '3', run: () => { gotoStep(3); setSubTab('after', 'runtime'); } },
      { label: 'After Boot ΓÇö Profiles & Endpoints', hint: '3', run: () => { gotoStep(3); setSubTab('after', 'profiles'); } },
      { label: 'Models ΓÇö Local AI & VRAM', hint: '4', run: () => gotoStep(4) },
      { label: 'Refresh Readiness Scan', hint: 'OS', run: () => loadOsReadiness() },
      { label: 'Run Full Build Pipeline', hint: 'CI', run: () => { gotoStep(2); setSubTab('before', 'ci'); document.getElementById('btn-autopilot').click(); } },
      { label: 'Run Local Tests', hint: 'CI', run: () => { gotoStep(2); setSubTab('before', 'ci'); startJob('local-ci'); } },
      { label: 'Export USB Package', hint: 'OS', run: () => { gotoStep(2); setSubTab('before', 'ci'); startJob('export-bundle'); } },
      { label: 'Check Software Updates', hint: 'KB', run: () => { gotoStep(2); setSubTab('before', 'updates'); document.getElementById('btn-scan-radar').click(); } },
      { label: 'Check & Summarize Updates', hint: 'AI', run: () => { gotoStep(2); setSubTab('before', 'updates'); document.getElementById('btn-smart-refresh').click(); } },
      { label: 'Create New OS Profile', hint: 'OS', run: () => { gotoStep(3); setSubTab('after', 'profiles'); document.getElementById('btn-new-profile').click(); } },
    ];
  }

  function renderCmdk() {
    const q = (cmdkInput.value || '').trim().toLowerCase();
    cmdkActions = buildCmdkActions().filter((a) => !q || a.label.toLowerCase().includes(q) || a.hint.toLowerCase().includes(q));
    cmdkIndex = Math.min(cmdkIndex, Math.max(0, cmdkActions.length - 1));
    cmdkList.innerHTML = cmdkActions.length
      ? cmdkActions.map((a, i) => `<button type="button" class="cmdk-item ${i === cmdkIndex ? 'active' : ''}" data-cmdk-idx="${i}"><span>${esc(a.label)}</span><span class="cmdk-kbd">${esc(a.hint)}</span></button>`).join('')
      : '<div class="hint" style="padding:12px">No matching commands.</div>';
  }

  function openCmdk() {
    cmdkBackdrop.classList.remove('hidden');
    cmdkInput.value = '';
    cmdkIndex = 0;
    renderCmdk();
    cmdkInput.focus();
  }

  function closeCmdk() {
    cmdkBackdrop.classList.add('hidden');
  }

  document.getElementById('btn-open-cmdk').addEventListener('click', openCmdk);
  document.getElementById('foot-cmdk-btn')?.addEventListener('click', openCmdk);
  cmdkBackdrop.addEventListener('click', (ev) => { if (ev.target === cmdkBackdrop) closeCmdk(); });
  cmdkInput.addEventListener('input', () => { cmdkIndex = 0; renderCmdk(); });
  cmdkList.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-cmdk-idx]');
    if (!btn) return;
    const act = cmdkActions[Number(btn.dataset.cmdkIdx)];
    closeCmdk();
    if (act) act.run();
  });

  document.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') {
      ev.preventDefault();
      if (cmdkBackdrop.classList.contains('hidden')) openCmdk();
      else closeCmdk();
      return;
    }
    if (ev.key === 'Escape' && profileModal && !profileModal.classList.contains('hidden')) {
      closeProfileModal();
      return;
    }
    const onboarding = document.getElementById('onboarding-backdrop');
    if (ev.key === 'Escape' && onboarding && !onboarding.classList.contains('hidden')) {
      onboarding.classList.add('hidden');
      return;
    }
    const ghModal = document.getElementById('gh-confirm-modal');
    if (ev.key === 'Escape' && ghModal && !ghModal.classList.contains('hidden')) {
      document.getElementById('btn-gh-confirm-cancel')?.click();
      return;
    }
    if (!cmdkBackdrop.classList.contains('hidden')) {
      if (ev.key === 'Escape') { closeCmdk(); return; }
      if (ev.key === 'ArrowDown') { ev.preventDefault(); cmdkIndex = Math.min(cmdkActions.length - 1, cmdkIndex + 1); renderCmdk(); return; }
      if (ev.key === 'ArrowUp') { ev.preventDefault(); cmdkIndex = Math.max(0, cmdkIndex - 1); renderCmdk(); return; }
      if (ev.key === 'Enter' && cmdkActions[cmdkIndex]) { ev.preventDefault(); const act = cmdkActions[cmdkIndex]; closeCmdk(); act.run(); return; }
      return;
    }
    if (ev.key === 'Escape') {
      const openMenus = document.querySelectorAll('details.action-menu[open], details.row-menu[open]');
      if (openMenus.length) {
        openMenus.forEach((d) => { d.open = false; });
        return;
      }
    }
    const tag = (ev.target && ev.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (['1', '2', '3', '4'].includes(ev.key)) gotoStep(Number(ev.key));
  });

  /* --- Real-Time Canvas 2D Neural Telemetry Mesh & 3000ms State Sync --- */
  function isNodeFocused(nodeId) {
    if (neuralFilter === 'all') return true;
    const set = NEURAL_FOCUS_GROUPS[neuralFilter];
    return set ? set.has(nodeId) : true;
  }

  function nodeColorForStatus(status) {
    if (status === 'sorted' || status === 'ok') return '#34d399';
    if (status === 'active') return '#38bdf8';
    if (status === 'partial' || status === 'warn' || status === 'needs_verify') return '#fbbf24';
    if (status === 'attention' || status === 'escalated' || status === 'bad' || status === 'error') return '#fb7185';
    return '#64748b';
  }

  function bezierPoint(p0, p1, p2, p3, t) {
    const u = 1 - t;
    const tt = t * t;
    const uu = u * u;
    const uuu = uu * u;
    const ttt = tt * t;
    return {
      x: uuu * p0.x + 3 * uu * t * p1.x + 3 * u * tt * p2.x + ttt * p3.x,
      y: uuu * p0.y + 3 * uu * t * p1.y + 3 * u * tt * p2.y + ttt * p3.y,
    };
  }

  function resizeNeuralCanvas() {
    const wrap = document.getElementById('neural-canvas-wrap');
    const canvas = document.getElementById('neural-canvas');
    if (!wrap || !canvas) return null;
    const rect = wrap.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(rect.width * dpr);
    const targetH = Math.round(rect.height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    return { canvas, width: rect.width, height: rect.height, dpr };
  }

  function getReadinessGraph() {
    if (latestReadiness && latestReadiness.graph && Array.isArray(latestReadiness.graph.nodes)) {
      return latestReadiness.graph;
    }
    return {
      columns: ['Before Boot ┬╖ Build & ISO', 'Boot Hand-off', 'After Boot ┬╖ Running OS'],
      nodes: [
        { id: 'bf-ci', layer: 0, label: 'GitHub CI & ISO', short: 'ScanningΓÇª', pct: 0, status: 'partial', status_label: 'Scanning', what: 'Builds the signed OS image and USB ISO before boot.', done: [], open: [], target_step: 2, action_label: 'Open Before Boot' },
        { id: 'bf-tasks', layer: 0, label: 'Work Queue', short: 'ScanningΓÇª', pct: 0, status: 'partial', status_label: 'Scanning', what: 'Tracks build tasks and review items before shipping.', done: [], open: [], target_step: 2, action_label: 'Open Tasks' },
        { id: 'bf-boundary', layer: 0, label: 'Studio Boundary', short: 'CheckingΓÇª', pct: 0, status: 'partial', status_label: 'Scanning', what: 'Keeps Studio files out of the OS image.', done: [], open: [], target_step: 2, action_label: 'Review Before Boot' },
        { id: 'ho-iso', layer: 1, label: 'Bootable OS ISO', short: 'ScanningΓÇª', pct: 0, status: 'partial', status_label: 'Scanning', what: 'Bridges Before Boot (build) to After Boot (running OS).', done: [], open: [], target_step: 2, action_label: 'Build / Flash ISO' },
        { id: 'ho-models', layer: 1, label: 'Model Manifest', short: 'ScanningΓÇª', pct: 0, status: 'partial', status_label: 'Scanning', what: 'Verified model checksums and VRAM caps.', done: [], open: [], target_step: 4, action_label: 'Open Models' },
        { id: 'af-services', layer: 2, label: 'Background Services', short: 'ScanningΓÇª', pct: 0, status: 'partial', status_label: 'Scanning', what: 'Systemd services that auto-start after boot.', done: [], open: [], target_step: 3, action_label: 'Inspect Services' },
        { id: 'af-ui', layer: 2, label: 'Desktop UI & HUD', short: 'ScanningΓÇª', pct: 0, status: 'partial', status_label: 'Scanning', what: 'On-screen desktop overlay after boot.', done: [], open: [], target_step: 3, action_label: 'Open After Boot' },
        { id: 'af-security', layer: 2, label: 'Runtime Safety', short: 'ScanningΓÇª', pct: 0, status: 'partial', status_label: 'Scanning', what: 'Taint gate, airgap, and thermal guard after boot.', done: [], open: [], target_step: 3, action_label: 'Open After Boot' },
      ],
      edges: [
        { source: 'bf-ci', target: 'ho-iso', active: false },
        { source: 'bf-boundary', target: 'ho-iso', active: false },
        { source: 'ho-iso', target: 'af-services', active: false },
        { source: 'ho-iso', target: 'af-ui', active: false },
        { source: 'ho-iso', target: 'af-security', active: false },
        { source: 'ho-models', target: 'af-services', active: false },
      ],
    };
  }

  function roundedRectPath(ctx, x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rr, y);
    ctx.arcTo(x + w, y, x + w, y + h, rr);
    ctx.arcTo(x + w, y + h, x, y + h, rr);
    ctx.arcTo(x, y + h, x, y, rr);
    ctx.arcTo(x, y, x + w, y, rr);
    ctx.closePath();
  }

  function drawNeuralMesh() {
    const geom = resizeNeuralCanvas();
    if (!geom) return;
    const { canvas, width: w, height: h, dpr } = geom;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const graph = getReadinessGraph();
    const columns = graph.columns || ['Inputs & Build', 'Core OS Systems', 'Boot & Health Outcomes'];
    const nodes = graph.nodes || [];
    const edges = graph.edges || [];

    // 3 evenly spaced, generously sized columns
    const colCount = 3;
    const cardW = Math.max(122, Math.min(198, w * 0.25));
    const cardH = 54;
    const sidePad = Math.max(cardW / 2 + 16, w * 0.14);
    const usableW = Math.max(80, w - sidePad * 2);

    ctx.font = '600 11px "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    for (let c = 0; c < colCount; c += 1) {
      const cx = sidePad + (c / (colCount - 1)) * usableW;
      ctx.fillStyle = 'rgba(139, 155, 180, 0.85)';
      ctx.fillText(columns[c] || `Stage ${c + 1}`, cx, 20);
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cx, 30);
      ctx.lineTo(cx, h - 14);
      ctx.stroke();
    }

    const byLayer = [[], [], []];
    nodes.forEach((n) => {
      const l = Math.max(0, Math.min(2, Number(n.layer || 0)));
      byLayer[l].push(n);
    });

    const nodeMap = {};
    const boxes = [];
    const yTop = 40;
    const yBot = h - 16;
    const spanY = Math.max(60, yBot - yTop);

    for (let l = 0; l < colCount; l += 1) {
      const group = byLayer[l];
      const cx = sidePad + (l / (colCount - 1)) * usableW;
      const count = group.length;
      group.forEach((n, idx) => {
        const cy = count === 1 ? yTop + spanY / 2 : yTop + ((idx + 0.5) / count) * spanY;
        const pos = {
          id: n.id,
          x: cx,
          y: cy,
          left: cx - cardW / 2,
          right: cx + cardW / 2,
          top: cy - cardH / 2,
          bottom: cy + cardH / 2,
          w: cardW,
          h: cardH,
          node: n,
        };
        nodeMap[n.id] = pos;
        boxes.push(pos);
      });
    }
    nodeHitBoxes = boxes;

    const reduceMotion = !!(reducedMotionQuery && reducedMotionQuery.matches);
    const activeInspectId = selectedNodeId || hoveredNodeId;

    // Draw smooth connecting edges + subtle signal pulses
    edges.forEach((e, idx) => {
      const s = nodeMap[e.source];
      const d = nodeMap[e.target];
      if (!s || !d) return;
      const focused = isNodeFocused(s.id) && isNodeFocused(d.id);
      const isHighlighted = activeInspectId && (s.id === activeInspectId || d.id === activeInspectId);
      const alpha = !focused ? 0.12 : (isHighlighted ? 0.92 : (e.active ? 0.52 : 0.25));
      const p0 = { x: s.right, y: s.y };
      const p3 = { x: d.left, y: d.y };
      const dx = p3.x - p0.x;
      const p1 = { x: p0.x + dx * 0.48, y: p0.y };
      const p2 = { x: p3.x - dx * 0.48, y: p3.y };

      const colorHex = nodeColorForStatus(d.node.status);
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.strokeStyle = isHighlighted ? '#38bdf8' : (e.active ? colorHex : 'rgba(148, 163, 184, 0.55)');
      ctx.lineWidth = isHighlighted ? 2.2 : (e.active ? 1.6 : 1.1);
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.bezierCurveTo(p1.x, p1.y, p2.x, p2.y, p3.x, p3.y);
      ctx.stroke();

      if (!reduceMotion && focused && (e.active || isHighlighted)) {
        const speed = isHighlighted ? 0.42 : 0.22;
        const t = (animPhase * speed + idx * 0.19) % 1;
        const pt = bezierPoint(p0, p1, p2, p3, t);
        ctx.fillStyle = isHighlighted ? '#7dd3fc' : colorHex;
        ctx.globalAlpha = isHighlighted ? 1 : 0.85;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, isHighlighted ? 3.2 : 2.3, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    });

    // Draw clean self-explanatory node cards with radial readiness ring
    boxes.forEach((b) => {
      const n = b.node;
      const focused = isNodeFocused(n.id);
      const isSelected = activeInspectId === n.id;
      const pct = Math.max(0, Math.min(100, Math.round(Number(n.pct || 0))));
      const color = nodeColorForStatus(n.status);

      ctx.save();
      ctx.globalAlpha = focused ? 1 : 0.22;

      // Node container
      roundedRectPath(ctx, b.left, b.top, b.w, b.h, 9);
      ctx.fillStyle = isSelected ? '#142033' : '#0c1320';
      ctx.fill();
      ctx.strokeStyle = isSelected ? '#38bdf8' : 'rgba(148, 163, 184, 0.22)';
      ctx.lineWidth = isSelected ? 1.8 : 1;
      ctx.stroke();

      // Readiness ring on left side of card
      const rx = b.left + 22;
      const ry = b.y;
      const rr = 12;
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.18)';
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.arc(rx, ry, rr, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = color;
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.arc(rx, ry, rr, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.max(0.05, pct / 100));
      ctx.stroke();

      ctx.fillStyle = '#eef2f8';
      ctx.font = '600 8.5px "JetBrains Mono", ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(`${pct}`, rx, ry + 0.5);

      // Plain-English node title + short real metric
      const tx = b.left + 42;
      const maxTextW = b.w - 50;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = isSelected ? '#ffffff' : '#e2e8f0';
      ctx.font = '600 12px "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      let label = String(n.label || n.id);
      if (ctx.measureText(label).width > maxTextW) {
        while (label.length > 4 && ctx.measureText(label + 'ΓÇª').width > maxTextW) label = label.slice(0, -1);
        label += 'ΓÇª';
      }
      ctx.fillText(label, tx, b.y - 4);

      ctx.fillStyle = color;
      ctx.font = '500 10.5px "Plus Jakarta Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      let sub = String(n.short || n.status_label || '');
      if (ctx.measureText(sub).width > maxTextW) {
        while (sub.length > 4 && ctx.measureText(sub + 'ΓÇª').width > maxTextW) sub = sub.slice(0, -1);
        sub += 'ΓÇª';
      }
      ctx.fillText(sub, tx, b.y + 12);

      ctx.restore();
    });
  }

  // Neural animation frame rate limiter: cap at ~30fps when active, ~15fps when idle
  let lastNeuralFrameTs = 0;
  const NEURAL_ACTIVE_INTERVAL_MS = 33;   // ~30fps when there is activity
  const NEURAL_IDLE_INTERVAL_MS = 66;     // ~15fps when idle

  function neuralStep(ts) {
    if (document.hidden || neuralPaused || (reducedMotionQuery && reducedMotionQuery.matches)) {
      rafId = null;
      return;
    }
    if (!lastAnimTs) lastAnimTs = ts;
    const dt = Math.min(0.1, Math.max(0, (ts - lastAnimTs) / 1000));
    lastAnimTs = ts;
    animPhase += dt;
    // Frame rate limiting: skip drawing if not enough time has elapsed
    const hasActivity = latestState && latestState.telemetry && latestState.telemetry.mode === 'active';
    const minInterval = hasActivity ? NEURAL_ACTIVE_INTERVAL_MS : NEURAL_IDLE_INTERVAL_MS;
    if (ts - lastNeuralFrameTs >= minInterval) {
      drawNeuralMesh();
      lastNeuralFrameTs = ts;
    }
    rafId = requestAnimationFrame(neuralStep);
  }

  function syncNeuralAnimation() {
    const blocked = document.hidden || neuralPaused || (reducedMotionQuery && reducedMotionQuery.matches);
    if (blocked) {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      lastAnimTs = 0;
      drawNeuralMesh();
      return;
    }
    if (rafId === null) {
      lastAnimTs = 0;
      rafId = requestAnimationFrame(neuralStep);
    }
  }

  function renderNodeInspector() {
    const el = document.getElementById('neural-inspector');
    if (!el) return;
    const graph = getReadinessGraph();
    const nodes = graph.nodes || [];
    if (!nodes.length) return;
    const targetId = selectedNodeId || hoveredNodeId;
    let node = nodes.find((n) => n.id === targetId) || nodes.find((n) => n.id === 'out-boot') || nodes[0];
    if (!node) return;

    const pct = Math.max(0, Math.min(100, Math.round(Number(node.pct || 0))));
    const statusCls = node.status === 'sorted' ? 'sorted' : (node.status === 'active' ? 'active' : (node.status === 'attention' ? 'attention' : 'partial'));
    const barCls = node.status === 'sorted' ? 'ok' : (node.status === 'attention' ? 'bad' : (node.status === 'active' ? '' : 'warn'));
    const colLabel = (graph.columns && graph.columns[Number(node.layer || 0)]) || 'System';
    const doneItems = Array.isArray(node.done) ? node.done : [];
    const openItems = Array.isArray(node.open) ? node.open : [];

    el.innerHTML = `
      <div class="inspector-head">
        <div>
          <div class="section-label">${esc(colLabel)}</div>
          <div class="inspector-title mt-xs">${esc(node.label)}</div>
          <div class="inspector-sub tnum">${esc(node.short || '')}</div>
        </div>
        <span class="inspector-status-text ${statusCls}">${esc(node.status_label || '')}</span>
      </div>
      <p class="inspector-what">${esc(node.what || '')}</p>
      <div>
        <div class="row-between">
          <span class="hint">Repo readiness</span>
          <span class="metric-inline tnum">${pct}%</span>
        </div>
        <div class="meter-track mt-xs"><div class="meter-fill ${barCls}" style="width:${pct}%"></div></div>
      </div>
      <div class="inspector-lists">
        ${doneItems.length ? `<div><div class="inspector-list-title">Already sorted</div><ul class="inspector-ul done">${doneItems.slice(0, 5).map((d) => `<li>${esc(d)}</li>`).join('')}</ul></div>` : ''}
        ${openItems.length ? `<div><div class="inspector-list-title">Still open / needs check</div><ul class="inspector-ul open">${openItems.slice(0, 4).map((o) => `<li>${esc(o)}</li>`).join('')}</ul></div>` : ''}
      </div>
      <div class="inspector-action">
        <button type="button" class="btn-soft" style="width:100%" id="btn-inspector-go">${esc(node.action_label || 'Inspect')} ΓåÆ</button>
      </div>`;
    el.querySelector('#btn-inspector-go')?.addEventListener('click', () => gotoStep(Number(node.target_step || 2)));
  }

  function renderNodePills() {
    const wrap = document.getElementById('neural-node-pills');
    if (!wrap) return;
    const graph = getReadinessGraph();
    const activeId = selectedNodeId || hoveredNodeId;
    wrap.innerHTML = (graph.nodes || []).map((n) => {
      const sel = activeId === n.id;
      const dim = !isNodeFocused(n.id);
      return `<button type="button" class="neural-node-pill ${sel ? 'selected' : ''} ${dim ? 'dim' : ''}" data-nid="${esc(n.id)}" aria-pressed="${sel ? 'true' : 'false'}">${esc(n.label)}</button>`;
    }).join('');
  }

  function renderPhaseBridge(data) {
    const wrap = document.getElementById('phase-bridge-grid');
    if (!wrap || !data || !data.phases) return;
    const list = [data.phases.before_boot, data.phases.after_boot].filter(Boolean);
    wrap.innerHTML = list.map((ph) => {
      const isBefore = ph.id === 'before_boot';
      const barCls = ph.status === 'sorted' ? 'ok' : (ph.status === 'attention' ? 'bad' : 'warn');
      return `<article class="surface phase-card">
        <div class="row-between">
          <span class="phase-kicker ${isBefore ? 'before' : 'after'}">${isBefore ? 'Phase 1 ┬╖ Before Boot' : 'Phase 2 ┬╖ After Boot'}</span>
          <span class="pillar-verdict ${esc(ph.status)}">${esc(ph.status_label)} ┬╖ <span class="tnum">${Number(ph.pct || 0)}%</span></span>
        </div>
        <h2>${esc(ph.subtitle)}</h2>
        <div class="meter-track"><div class="meter-fill ${barCls}" style="width:${Math.max(4, Number(ph.pct || 0))}%"></div></div>
        <ul class="phase-highlights">${(ph.highlights || []).map((h) => `<li>┬╖ ${esc(h)}</li>`).join('')}</ul>
        <div class="phase-card-foot">
          <span class="hint tnum">${Number(ph.done_count || 0)} sorted ┬╖ ${Number(ph.open_count || 0)} open</span>
          <button type="button" class="${isBefore ? 'btn-primary' : 'btn-soft'}" data-goto="${Number(ph.target_step || 2)}">${esc(ph.action_label)} ΓåÆ</button>
        </div>
      </article>`;
    }).join('');
  }

  function renderPillarListInto(elId, items) {
    const grid = document.getElementById(elId);
    if (!grid) return;
    if (!items.length) {
      grid.innerHTML = '<div class="surface-flat hint">No checks for this phase yet.</div>';
      return;
    }
    grid.innerHTML = items.map((p) => {
      const barCls = p.status === 'sorted' ? 'ok' : (p.status === 'attention' ? 'bad' : 'warn');
      return `<button type="button" class="pillar-card" data-pillar-step="${Number(p.target_step || 2)}" data-pillar-id="${esc(p.id)}">
        <div class="row-between" style="width:100%">
          <span class="pillar-question">${esc(p.question)}</span>
          <span class="pillar-verdict ${esc(p.status)}">${esc(p.status_label)}</span>
        </div>
        <div class="meter-track"><div class="meter-fill ${barCls}" style="width:${Math.max(4, Number(p.pct || 0))}%"></div></div>
        <div class="row-between" style="width:100%">
          <span class="pillar-metric">${esc(p.metric)}</span>
          <span class="hint tnum">${Number(p.pct || 0)}%</span>
        </div>
        <span class="pillar-note">${esc(p.open && p.open.length ? `Next: ${p.open[0]}` : p.summary)}</span>
      </button>`;
    }).join('');
    grid.querySelectorAll('.pillar-card').forEach((card) => {
      card.addEventListener('click', () => gotoStep(Number(card.dataset.pillarStep || 2)));
    });
  }

  function renderReadinessPillars(data) {
    if (!data || !Array.isArray(data.pillars)) return;
    renderPillarListInto('before-pillars-grid', data.pillars.filter((p) => p.phase === 'before_boot'));
    renderPillarListInto('after-pillars-grid', data.pillars.filter((p) => p.phase === 'after_boot'));
  }

  function renderServicesTable(data) {
    const tbody = document.getElementById('services-table-body');
    const summary = document.getElementById('services-summary-line');
    if (!tbody || !data || !Array.isArray(data.services_inventory)) return;
    const units = data.services_inventory;
    const enabledCount = units.filter((u) => u.enabled).length;
    const optionalCount = units.filter((u) => u.mode === 'optional').length;
    if (summary) summary.textContent = `${enabledCount} auto-start ┬╖ ${optionalCount} optional`;
    tbody.innerHTML = units.map((u) => {
      const optAction = (!u.enabled && u.copied && u.mode === 'optional')
        ? ` <button type="button" class="meta-link" data-copy-svc="sudo systemctl enable --now ${esc(u.name)}" title="Copy enable command">Copy cmd</button>`
        : '';
      return `
      <tr>
        <td class="mono" style="color:var(--text)">${esc(u.name)}</td>
        <td class="hint">${esc(u.type)}</td>
        <td class="${u.copied ? 'svc-ok' : 'svc-muted'}">${u.copied ? 'Yes' : (u.mode === 'optional' ? 'Optional' : 'Not copied')}</td>
        <td class="${u.enabled ? 'svc-ok' : 'svc-muted'}">${esc(u.boot_label || (u.enabled ? 'Auto-start' : 'Manual / off'))}${optAction}</td>
        <td class="hint">${esc(u.role)}</td>
      </tr>`;
    }).join('');
    tbody.querySelectorAll('button[data-copy-svc]').forEach((b) => {
      b.addEventListener('click', () => {
        if (navigator.clipboard) {
          navigator.clipboard.writeText(b.dataset.copySvc).then(() => toast(`Copied: ${b.dataset.copySvc}`));
        }
      });
    });
  }

  function renderSeparationPanel(data) {
    const sep = data && data.separation;
    if (!sep) return;
    const st = document.getElementById('sep-status-label');
    if (st) {
      st.textContent = sep.clean ? 'Cleanly separated' : 'Leak detected';
      st.className = 'meta-item ' + (sep.clean ? 'ok' : 'bad');
    }
    const osCnt = document.getElementById('sep-os-count');
    if (osCnt) osCnt.textContent = `${sep.os_files_total} files`;
    const stCnt = document.getElementById('sep-studio-count');
    if (stCnt) stCnt.textContent = `${sep.studio_files_total} files`;
    const osList = document.getElementById('sep-os-list');
    if (osList) {
      osList.innerHTML = (sep.os_paths || []).slice(0, 6).map((item) =>
        `<div class="sep-row"><span class="sep-path">${esc(item.path)}/</span><span class="sep-role tnum">${item.files} files</span></div>`
      ).join('');
    }
    const stList = document.getElementById('sep-studio-list');
    if (stList) {
      stList.innerHTML = (sep.studio_paths || []).slice(0, 6).map((item) =>
        `<div class="sep-row"><span class="sep-path">${esc(item.path)}</span><span class="sep-role tnum">${item.files} file${item.files === 1 ? '' : 's'}</span></div>`
      ).join('');
    }
    const proof = document.getElementById('sep-proof-line');
    if (proof) {
      proof.textContent = sep.clean
        ? 'Verified: 0 Studio web files are copied into os/Containerfile.'
        : `Warning: found Studio references in os/Containerfile (${sep.leaked_refs.join(', ')}).`;
    }
    const bPill = document.getElementById('boundary-pill');
    if (bPill) {
      bPill.textContent = sep.clean ? 'Studio Separate ┬╖ Not in ISO' : 'Warning: Studio in OS Image';
      bPill.className = 'meta-item ' + (sep.clean ? 'ok' : 'bad');
    }
  }

  function renderCapabilitiesGrid(data) {
    const grid = document.getElementById('capabilities-grid');
    if (!grid || !data || !Array.isArray(data.capabilities)) return;
    const runtimeCaps = data.capabilities.filter((c) => !c.phase || c.phase === 'after_boot');
    const filtered = runtimeCaps.filter((c) => {
      if (capFilter === 'all') return true;
      if (capFilter === 'needs_verify') return c.status === 'needs_verify' || c.status === 'partial' || c.status === 'attention';
      return c.status === capFilter;
    });
    if (!filtered.length) {
      grid.innerHTML = '<div class="surface-flat hint">No running-OS capabilities match this filter.</div>';
      return;
    }
    grid.innerHTML = filtered.map((c) => `
      <article class="cap-card">
        <div class="cap-kicker">
          <span>${esc(c.area)}</span>
          <span class="cap-status ${esc(c.status)}">${esc(c.status_label)}</span>
        </div>
        <h3>${esc(c.name)}</h3>
        <p class="cap-what">${esc(c.what)}</p>
        <div class="cap-evidence">${(c.evidence || []).map((f) => esc(f)).join(' ┬╖ ')}</div>
      </article>`).join('');
  }

  function renderBeforeCapabilitiesGrid(data) {
    const grid = document.getElementById('before-capabilities-grid');
    if (!grid || !data || !Array.isArray(data.capabilities)) return;
    const buildCaps = data.capabilities.filter((c) => c.phase === 'before_boot');
    grid.innerHTML = buildCaps.map((c) => `
      <article class="cap-card">
        <div class="cap-kicker">
          <span>Before Boot ┬╖ ${esc(c.area)}</span>
          <span class="cap-status ${esc(c.status)}">${esc(c.status_label)}</span>
        </div>
        <h3>${esc(c.name)}</h3>
        <p class="cap-what">${esc(c.what)}</p>
        <div class="cap-evidence">${(c.evidence || []).map((f) => esc(f)).join(' ┬╖ ')}</div>
      </article>`).join('');
  }

  let readinessInFlight = false;
  async function loadOsReadiness(forceRefresh = false) {
    if (readinessInFlight && !forceRefresh) return;
    readinessInFlight = true;
    const updatedEl = document.getElementById('readiness-updated-at');
    try {
      const qs = forceRefresh ? 'refresh=1&_=' : '_=';
      const data = await api(`/api/os-readiness?${qs}${Date.now()}`);
      if (!data) return;
      latestReadiness = data;
      const liveSentence = document.getElementById('readiness-live-sentence');
      if (liveSentence && data.live_summary) liveSentence.textContent = data.live_summary;
      const overallPill = document.getElementById('neural-overall-pill');
      if (overallPill) overallPill.textContent = `Overall: ${Number(data.overall_pct || 0)}%`;
      if (updatedEl && data.generated_at) {
        updatedEl.className = 'hint tnum';
        updatedEl.textContent = `Scanned ${new Date(data.generated_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
      }
      renderPhaseBridge(data);
      renderReadinessPillars(data);
      renderServicesTable(data);
      renderSeparationPanel(data);
      renderBeforeCapabilitiesGrid(data);
      renderCapabilitiesGrid(data);
      renderNodePills();
      renderNodeInspector();
      drawNeuralMesh();
    } catch (_) {
      if (updatedEl) {
        updatedEl.className = 'meta-item warn';
        updatedEl.textContent = 'Stale ΓÇö retryingΓÇª';
      }
    } finally {
      readinessInFlight = false;
    }
  }

  function renderActivitySparkline(pct) {
    activityHistory.push(Math.max(0, Math.min(100, Number(pct || 0))));
    if (activityHistory.length > MAX_ACTIVITY_SAMPLES) activityHistory.shift();
    const valEl = document.getElementById('pulse-spark-val');
    if (valEl) valEl.textContent = `${Math.round(pct)}%`;
    const wrap = document.getElementById('pulse-activity-spark');
    if (!wrap) return;
    const w = 240;
    const h = 44;
    const pts = activityHistory.length === 1 ? [activityHistory[0], activityHistory[0]] : activityHistory;
    const step = w / Math.max(1, pts.length - 1);
    const coords = pts.map((v, i) => [+(i * step).toFixed(1), +(h - 4 - (v / 100) * (h - 8)).toFixed(1)]);
    const line = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x},${y}`).join(' ');
    const area = `${line} L${w},${h} L0,${h} Z`;
    const last = coords[coords.length - 1];
    wrap.innerHTML = `<svg class="spark-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true">
      <defs><linearGradient id="sparkGrad" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.28"/>
        <stop offset="100%" stop-color="#38bdf8" stop-opacity="0"/>
      </linearGradient></defs>
      <path d="${area}" fill="url(#sparkGrad)"/>
      <path d="${line}" fill="none" stroke="#38bdf8" stroke-width="1.8" vector-effect="non-scaling-stroke"/>
      <circle cx="${last[0]}" cy="${last[1]}" r="2.6" fill="#38bdf8"/>
    </svg>`;
  }

  function renderTelemetryUI(s) {
    if (!s) return;
    const tel = s.telemetry || {};
    const modePill = document.getElementById('neural-mode-pill');
    const actPill = document.getElementById('neural-activity-pill');
    const isLive = tel.mode === 'active';
    const pct = Math.round(Number(tel.activity_level || 0.15) * 100);
    if (modePill) {
      modePill.textContent = isLive ? 'Status: Active' : 'Status: Ready';
      modePill.className = 'meta-item ' + (isLive ? 'ok' : '');
    }
    if (actPill) {
      actPill.textContent = `Activity: ${pct}%`;
      actPill.className = 'meta-item tnum';
    }
    renderActivitySparkline(pct);

    const rt = s.models_runtime || {};
    const gpu = rt.gpu || {};
    const cpu = rt.cpu || {};
    const gpuPill = document.getElementById('rt-gpu-pill');
    const cpuPill = document.getElementById('rt-cpu-pill');
    const learnPill = document.getElementById('rt-learn-pill');
    const jobsPill = document.getElementById('rt-jobs-pill');

    if (gpuPill) {
      gpuPill.textContent = `GPU: ${gpu.healthy ? (gpu.busy ? 'Busy' : 'Ready') : 'Standby'}`;
      gpuPill.className = 'meta-item ' + (gpu.busy ? 'warn' : (gpu.healthy ? 'ok' : ''));
    }
    if (cpuPill) {
      cpuPill.textContent = `CPU: ${cpu.healthy ? 'Ready' : 'Standby'}`;
      cpuPill.className = 'meta-item ' + (cpu.healthy ? 'ok' : '');
    }
    if (learnPill && s.learning) {
      const fpr = Math.round(Number(s.learning.first_pass_rate || 0) * 100);
      learnPill.textContent = `Success: ${fpr}%`;
      learnPill.className = 'meta-item tnum';
    }
    if (jobsPill) {
      const pending = (s.tickets || []).filter((t) => t.status === 'pending').length;
      const activeJ = (s.active_jobs || []).length;
      jobsPill.textContent = activeJ > 0 ? `Tasks: ${pending} waiting ┬╖ ${activeJ} running` : `Tasks: ${pending} waiting`;
      jobsPill.className = 'meta-item tnum ' + (activeJ > 0 ? 'warn' : '');
    }

    renderNodePills();
    renderNodeInspector();
    drawNeuralMesh();
  }

  function applyStateSnapshot(s) {
    if (!s) return;
    latestState = s;
    const aiPill = document.getElementById('ai-pill');
    if (aiPill && s.health) {
      aiPill.textContent = s.health.healthy ? `Local AI: ${s.model}` : 'Local AI: Standby';
      aiPill.className = 'meta-item ' + (s.health.healthy ? 'ok' : '');
      const footAi = document.getElementById('foot-ai');
      if (footAi) footAi.textContent = aiPill.textContent;
    }
    renderTelemetryUI(s);
    if (s.models_runtime) renderModelsRuntime(s.models_runtime);
    if (s.learning) renderLearningPanel(s.learning, s.ledger || {});
    renderTasksFromState(s);
  }

  // Fresh-state fetch with cache bypass and single-flight guard
  let statePollInFlight = false;
  async function pollState(force = false) {
    if (statePollInFlight && !force) return null;
    statePollInFlight = true;
    try {
      const s = await api('/api/state' + (force ? '?_=' + Date.now() : ''));
      applyStateSnapshot(s);
      return s;
    } catch (_) {
      // ignore transient poll errors when shutting down
      return null;
    } finally {
      statePollInFlight = false;
    }
  }

  function startStatePolling() {
    clearInterval(statePollTimer);
    if (!document.hidden) {
      statePollTimer = setInterval(() => {
        if (!document.hidden) pollState();
      }, 2000);
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearInterval(statePollTimer);
      clearInterval(ciPollTimer);
      syncNeuralAnimation();
    } else {
      pollState();
      startStatePolling();
      startCiPolling();
      syncNeuralAnimation();
    }
  });

  // Click GPU banner to force-refresh live trackers
  const gpuBanner = document.getElementById('gpu-banner');
  if (gpuBanner) {
    gpuBanner.style.cursor = 'pointer';
    gpuBanner.title = 'Click to refresh live status';
    gpuBanner.addEventListener('click', async () => {
      gpuBanner.classList.add('refreshing');
      const s = await pollState(true);
      if (s) {
        gpuBanner.classList.remove('refreshing');
        gpuBanner.classList.add('refreshed');
        setTimeout(() => gpuBanner.classList.remove('refreshed'), 1000);
      }
    });
  }

  // Neural controls: filter, pause, canvas hit-testing, and keyboard node pills
  const neuralFilterEl = document.getElementById('neural-filter-pills');
  if (neuralFilterEl) {
    neuralFilterEl.addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-neural-filter]');
      if (!btn) return;
      neuralFilter = btn.dataset.neuralFilter;
      neuralFilterEl.querySelectorAll('.seg-btn').forEach((p) => p.classList.toggle('active', p === btn));
      renderNodePills();
      drawNeuralMesh();
    });
  }

  const refreshReadinessBtn = document.getElementById('btn-refresh-readiness');
  if (refreshReadinessBtn) {
    refreshReadinessBtn.addEventListener('click', async () => {
      refreshReadinessBtn.disabled = true;
      await loadOsReadiness(true);
      refreshReadinessBtn.disabled = false;
      toast('OS readiness refreshed.');
    });
  }

  document.getElementById('btn-export-readiness')?.addEventListener('click', () => {
    const a = document.createElement('a');
    a.href = '/api/os-readiness/export?format=md';
    a.download = 'ai-os-readiness.md';
    document.body.appendChild(a);
    a.click();
    a.remove();
    toast('Readiness snapshot downloaded (ai-os-readiness.md).');
  });

  const capFilterEl = document.getElementById('cap-filter-pills');
  if (capFilterEl) {
    capFilterEl.querySelectorAll('.seg-btn').forEach((p) => p.classList.toggle('active', p.dataset.capFilter === capFilter));
    capFilterEl.addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-cap-filter]');
      if (!btn) return;
      capFilter = btn.dataset.capFilter;
      try { localStorage.setItem('ai-os-cap-filter', capFilter); } catch (_) {}
      capFilterEl.querySelectorAll('.seg-btn').forEach((p) => p.classList.toggle('active', p === btn));
      if (latestReadiness) renderCapabilitiesGrid(latestReadiness);
    });
  }

  const neuralPauseBtn = document.getElementById('btn-neural-pause');
  if (neuralPauseBtn) {
    neuralPauseBtn.addEventListener('click', () => {
      neuralPaused = !neuralPaused;
      neuralPauseBtn.textContent = neuralPaused ? 'Resume' : 'Pause';
      neuralPauseBtn.setAttribute('aria-pressed', String(neuralPaused));
      syncNeuralAnimation();
    });
  }

  const neuralPillsEl = document.getElementById('neural-node-pills');
  if (neuralPillsEl) {
    neuralPillsEl.addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-nid]');
      if (!btn) return;
      const nid = btn.dataset.nid;
      selectedNodeId = selectedNodeId === nid ? null : nid;
      renderNodePills();
      renderNodeInspector();
      drawNeuralMesh();
    });
    neuralPillsEl.addEventListener('keydown', (ev) => {
      if (ev.key !== 'ArrowRight' && ev.key !== 'ArrowLeft') return;
      const buttons = [...neuralPillsEl.querySelectorAll('button[data-nid]')];
      if (!buttons.length) return;
      const idx = buttons.indexOf(document.activeElement);
      const nextIdx = ev.key === 'ArrowRight'
        ? (idx + 1) % buttons.length
        : (idx - 1 + buttons.length) % buttons.length;
      ev.preventDefault();
      buttons[nextIdx].focus();
      selectedNodeId = buttons[nextIdx].dataset.nid;
      renderNodePills();
      renderNodeInspector();
      drawNeuralMesh();
    });
  }

  function findHitNode(canvas, clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    for (const b of nodeHitBoxes) {
      if (x >= b.left && x <= b.right && y >= b.top && y <= b.bottom) {
        return b;
      }
    }
    return null;
  }

  const neuralCanvasEl = document.getElementById('neural-canvas');
  if (neuralCanvasEl) {
    neuralCanvasEl.addEventListener('mousemove', (ev) => {
      const hit = findHitNode(neuralCanvasEl, ev.clientX, ev.clientY);
      const nextId = hit ? hit.id : null;
      neuralCanvasEl.style.cursor = hit ? 'pointer' : 'default';
      if (nextId !== hoveredNodeId) {
        hoveredNodeId = nextId;
        renderNodeInspector();
        renderNodePills();
        drawNeuralMesh();
      }
    });
    neuralCanvasEl.addEventListener('mouseleave', () => {
      if (hoveredNodeId !== null) {
        hoveredNodeId = null;
        neuralCanvasEl.style.cursor = 'default';
        renderNodeInspector();
        renderNodePills();
        drawNeuralMesh();
      }
    });
    neuralCanvasEl.addEventListener('click', (ev) => {
      const hit = findHitNode(neuralCanvasEl, ev.clientX, ev.clientY);
      selectedNodeId = hit ? (selectedNodeId === hit.id ? null : hit.id) : null;
      renderNodeInspector();
      renderNodePills();
      drawNeuralMesh();
    });
  }

  const neuralWrapEl = document.getElementById('neural-canvas-wrap');
  if (neuralWrapEl && window.ResizeObserver) {
    new ResizeObserver(() => drawNeuralMesh()).observe(neuralWrapEl);
  } else {
    window.addEventListener('resize', drawNeuralMesh);
  }
  if (reducedMotionQuery && reducedMotionQuery.addEventListener) {
    reducedMotionQuery.addEventListener('change', syncNeuralAnimation);
  }

  const GOAL_TEMPLATES = {
    'new-repo': { title: 'Create a New Software Repo', prompt: 'Scaffold a new local Git repository with AGENTS.md, llms.txt, starter queue.json, and optional GitHub remote via POST /api/projects/create.' },
    'report-room': { title: 'Build a PDF / Deal Report Room', prompt: 'Set up Docling + Open WebUI report room. CPU-pinned aios-docling on :5001, Open WebUI on :3000 ΓåÆ /var/lib/ai-os/reports.' },
    'upgrade-engine': { title: 'Upgrade AI-OS Engine', prompt: 'Phase-2 tickets: subagent.rs multi-CaMeL Blackboard, quantum_ising.rs dSB QUBO scheduler, reactive MorphogenicShell.qml v2, .frag.qsb shader CI check.' },
  };
  const goalGrid = document.getElementById('goal-grid');
  const goalHint = document.getElementById('goal-prompt-hint');
  if (goalGrid) {
    goalGrid.addEventListener('click', (ev) => {
      const card = ev.target.closest('button[data-goal]');
      if (!card) return;
      const tpl = GOAL_TEMPLATES[card.dataset.goal];
      if (!tpl) return;
      goalGrid.querySelectorAll('.goal-item').forEach((c) => {
        c.classList.remove('selected');
        c.setAttribute('aria-pressed', 'false');
      });
      card.classList.add('selected');
      card.setAttribute('aria-pressed', 'true');
      if (goalHint) {
        goalHint.classList.remove('hidden');
        goalHint.innerHTML = `<strong>${esc(tpl.title)}</strong><div class="hint mt-xs">${esc(tpl.prompt)}</div><div class="inline-group mt-xs"><button type="button" class="btn-soft" id="btn-goal-open-build">Open Before Boot ΓåÆ</button></div>`;
        goalHint.querySelector('#btn-goal-open-build')?.addEventListener('click', () => gotoStep(2));
      }
      const ci = document.getElementById('cmdk-input');
      if (ci) ci.value = tpl.prompt;
    });
  }

  async function loadProjects() {
    try {
      const resp = await fetch('/api/projects', { credentials: 'same-origin' });
      if (!resp.ok) return;
      const data = await resp.json();
      const projectPill = document.getElementById('project-pill');
      if (projectPill && data.default) projectPill.textContent = 'Project: ' + data.default;
    } catch (_) {}
  }

  async function loadDoctor() {
    try {
      const resp = await fetch('/api/doctor', { credentials: 'same-origin' });
      if (!resp.ok) return;
      const data = await resp.json();
      const healthPill = document.getElementById('health-pill');
      if (healthPill) {
        healthPill.textContent = data.ok ? 'Health: Healthy' : 'Health: Check Needed';
        healthPill.className = 'meta-item ' + (data.ok ? 'ok' : 'warn');
      }
    } catch (_) {}
  }

  /* --- OS <-> AI Bridge Contract Strip, Promotion Gate, Receipts & VRAM Guardrail --- */
  let bridgeOverviewCache = null;
  let receiptFilter = 'all';

  function setInlineBridgeMsg(id, text, tone = '') {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('hidden', !text);
    el.classList.remove('bridge-msg-ok', 'bridge-msg-warn', 'bridge-msg-bad');
    if (tone === 'ok') el.classList.add('bridge-msg-ok');
    else if (tone === 'warn') el.classList.add('bridge-msg-warn');
    else if (tone === 'bad') el.classList.add('bridge-msg-bad');
  }

  function renderBridgeOverview(ov) {
    if (!ov || !ov.ok) return;
    bridgeOverviewCache = ov;
    const c = ov.contract || {};
    const v = ov.vram || {};
    const g = ov.gate || { pending_count: 0, proposals: [] };
    const rc = ov.receipts || { total: 0, chain_valid: true, items: [] };

    // 1. Live Contract Strip
    const sigC = document.getElementById('bridge-sig-contract');
    if (sigC) {
      const paritySuffix = c.parity_status === 'drift' ? ' ┬╖ Drift' : c.parity_status === 'review' ? ' ┬╖ Review' : '';
      sigC.textContent = `Contract: ${c.rpc_count || 0} RPC ┬╖ ${c.event_count || 0} Events${paritySuffix}`;
      sigC.className = 'bridge-sig ' + (c.parity_status === 'drift' ? 'bad' : c.parity_status === 'review' ? 'warn' : 'ok');
    }
    const sigM = document.getElementById('bridge-sig-mode');
    if (sigM) {
      sigM.textContent = c.transport_state === 'live_socket' ? 'Mode: Live Socket' : 'Mode: Dry-Run Default';
      sigM.className = 'bridge-sig ' + (c.transport_state === 'live_socket' ? 'ok' : '');
    }
    const sigV = document.getElementById('bridge-sig-vram');
    if (sigV) {
      const capFmt = Number(v.cap_mb || 5300).toLocaleString();
      sigV.textContent = `VRAM Guard: ${v.resident_count || 0}/1 ┬╖ ${capFmt} MB cap`;
      sigV.className = 'bridge-sig tnum ' + ((v.used_mb || 0) > (v.cap_mb || 5300) ? 'bad' : (v.resident_count || 0) > 0 ? 'warn' : '');
    }
    const sigG = document.getElementById('bridge-sig-gate');
    if (sigG) {
      sigG.textContent = `Gate: ${g.pending_count || 0} Pending`;
      sigG.className = 'bridge-sig tnum ' + ((g.pending_count || 0) > 0 ? 'warn' : 'ok');
    }

    // 2. Dynamic RPC method selector in Proposal Form
    const rpcSel = document.getElementById('bridge-rpc-select');
    if (rpcSel && Array.isArray(c.rpc_methods)) {
      const curVal = rpcSel.value;
      rpcSel.innerHTML = '<option value="">RPC: None</option>' + c.rpc_methods
        .map((m) => `<option value="${esc(m.method)}">${esc(m.name)} (${esc(m.gate === 'approval_gated' ? 'Gated' : m.gate === 'policy_checked' ? 'Policy' : 'Read')})</option>`)
        .join('');
      if (curVal) rpcSel.value = curVal;
    }

    // 3. Promotion Gate list
    const listEl = document.getElementById('bridge-proposals-list');
    if (listEl) {
      const props = Array.isArray(g.proposals) ? g.proposals : [];
      if (!props.length) {
        listEl.innerHTML = '<div class="bridge-prop-row"><span class="hint">No pending promotions. Queue a dry-run proposal or click Check Contract.</span></div>';
      } else {
        listEl.innerHTML = props.slice(0, 8).map((p) => {
          const chk = p.checks || {};
          const checkParts = [
            `<span class="${chk.boundary_clean ? 'ok' : 'bad'}">Boundary ${chk.boundary_clean ? 'OK' : 'Leak'}</span>`,
            `<span class="${chk.dry_run_previewed ? 'ok' : 'warn'}">Dry-Run ${chk.dry_run_previewed ? 'OK' : 'Pending'}</span>`,
            `<span class="${chk.vram_safe ? 'ok' : 'bad'}">VRAM ${chk.vram_safe ? 'OK' : 'Over'}</span>`,
            `<span class="${chk.taint_cleared ? 'ok' : 'warn'}">Taint 0x${Number(p.taint_mask || 0).toString(16)}</span>`,
            '<span>Independent review required</span>',
          ].join(' ┬╖ ');
          const actions = p.status === 'pending_review'
            ? `<div class="inline-group">
                <button type="button" class="btn-soft" data-prop-act="approved" data-pid="${esc(p.id)}" ${!chk.boundary_clean ? 'disabled title="Fix repo boundary leak first"' : ''}>Approve</button>
                <button type="button" class="btn-soft" data-prop-act="rejected" data-pid="${esc(p.id)}">Reject</button>
              </div>`
            : `<span class="task-status-txt ${p.status === 'approved' ? 'ok' : p.status === 'rejected' ? 'bad' : 'warn'}">${esc(p.status === 'approved' ? 'Approved' : p.status === 'rejected' ? 'Rejected' : p.status)}</span>`;
          return `<div class="bridge-prop-row">
            <div class="bridge-prop-main">
              <div class="bridge-prop-title">${esc(p.title)}</div>
              <div class="bridge-prop-meta">
                <span>${esc(p.id)}</span> ┬╖ <span>${esc(p.kind)}</span> ┬╖ <span>${esc(p.target)}</span>${p.rpc_method ? ` ┬╖ <span>${esc(p.rpc_method)}</span>` : ''} ┬╖ <span>${esc(p.tier)}</span>
              </div>
              <div class="bridge-prop-checks">${checkParts}</div>
            </div>
            ${actions}
          </div>`;
        }).join('');
      }
    }

    // 4. Receipt Audit Log
    const sumEl = document.getElementById('bridge-receipts-summary');
    if (sumEl) sumEl.textContent = `${rc.total || 0} entries`;
    const chainEl = document.getElementById('bridge-chain-status');
    if (chainEl) {
      chainEl.textContent = rc.chain_valid ? `Chain: Valid (${rc.chain_checked || 0})` : 'Chain: Check Required';
      chainEl.className = 'hint tnum ' + (rc.chain_valid ? 'bridge-msg-ok' : 'bridge-msg-bad');
    }
    const rBody = document.getElementById('bridge-receipts-rows');
    if (rBody) {
      const allItems = Array.isArray(rc.items) ? rc.items : [];
      const filtered = allItems.filter((item) => {
        if (receiptFilter === 'all') return true;
        if (receiptFilter === 'blocked') return item.decision === 'blocked' || item.decision === 'vram_blocked' || item.decision === 'rejected';
        return item.decision === receiptFilter;
      });
      rBody.innerHTML = filtered.length
        ? filtered.slice(0, 20).map((r) => {
          const ts = r.timestamp ? new Date(r.timestamp).toLocaleTimeString([], { hour12: false }) : 'ΓÇö';
          const cls = r.decision === 'approved' ? 'ok' : (r.decision === 'blocked' || r.decision === 'vram_blocked' || r.decision === 'rejected') ? 'bad' : r.decision === 'escalated' ? 'warn' : 'info';
          return `<tr>
            <td class="tnum mono">${esc(ts)}</td>
            <td class="mono">${esc(r.action)}</td>
            <td>${esc(r.tier)}</td>
            <td><span class="task-status-txt ${cls}">${esc(r.decision)}</span></td>
            <td class="mono">${esc(r.actor)}</td>
            <td>${esc(r.summary)}</td>
          </tr>`;
        }).join('')
        : '<tr><td colspan="6" class="hint">No receipts match the selected filter.</td></tr>';
    }

    // 5. VRAM & Dual-Use CPU Guardrail in Models tab
    const slotEl = document.getElementById('vram-guard-slot');
    if (slotEl) {
      slotEl.textContent = v.active_model
        ? `Slot: 1/1 Active (${v.active_model.name} ┬╖ ${Number(v.active_model.vram_mb).toLocaleString()} MB)`
        : 'Slot: 0/1 Active';
    }
    const cpuEl = document.getElementById('cpu-companion-slot');
    if (cpuEl) {
      cpuEl.textContent = v.cpu_companion
        ? `CPU Companion: 1/1 (${v.cpu_companion.name} ┬╖ ${Number(v.cpu_companion.rss_mb).toLocaleString()} MB RAM ┬╖ 0 MB VRAM)`
        : 'CPU Companion: 0/1 Active (0 MB VRAM)';
    }
    const modeEl = document.getElementById('vram-guard-mode');
    if (modeEl) modeEl.textContent = `Mode: ${v.mode === 'measured' ? 'Measured' : v.mode === 'configured' ? 'Configured' : v.mode === 'cpu_only' ? 'CPU Only' : 'Standby'}`;
    const hrEl = document.getElementById('vram-guard-headroom');
    if (hrEl) hrEl.textContent = `Headroom: ${Number(v.headroom_mb || 0).toLocaleString()} MB`;
    const extToggle = document.getElementById('model-ext-toggle');
    if (extToggle && typeof v.external_monitor === 'boolean' && extToggle.checked !== v.external_monitor) {
      extToggle.checked = v.external_monitor;
    }
  }

  async function loadBridgeOverview(force = false) {
    try {
      const ov = await api('/api/bridge/overview' + (force ? '?_=' + Date.now() : ''));
      renderBridgeOverview(ov);
    } catch (_) {}
  }

  // Contract Strip click navigation
  document.getElementById('bridge-sig-contract')?.addEventListener('click', () => {
    gotoStep(2);
    setSubTab('before', 'tasks');
    document.getElementById('bridge-gate-section')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });
  document.getElementById('bridge-sig-mode')?.addEventListener('click', () => {
    gotoStep(2);
    setSubTab('before', 'tasks');
    document.getElementById('bridge-gate-section')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });
  document.getElementById('bridge-sig-vram')?.addEventListener('click', () => gotoStep(4));
  document.getElementById('bridge-sig-gate')?.addEventListener('click', () => {
    gotoStep(2);
    setSubTab('before', 'tasks');
    document.getElementById('bridge-gate-section')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });

  // Promotion Gate actions
  document.getElementById('btn-bridge-new-proposal')?.addEventListener('click', () => {
    document.getElementById('bridge-proposal-form')?.classList.toggle('hidden');
  });
  document.getElementById('btn-bridge-check')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    try {
      const res = await api('/api/bridge/check', {});
      if (res && res.ok) {
        renderBridgeOverview(res.overview);
        setInlineBridgeMsg('bridge-gate-msg', `Checked ${res.contract.rpc_count} RPC ┬╖ ${res.contract.event_count} Events (${res.contract.parity_status}, ${res.contract.transport_label}).`, 'ok');
        toast('Contract parity check recorded.');
      } else {
        setInlineBridgeMsg('bridge-gate-msg', res?.error || 'Contract check failed.', 'bad');
      }
    } finally {
      btn.disabled = false;
    }
  });
  document.getElementById('bridge-proposal-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.currentTarget);
    const res = await api('/api/bridge/proposals', {
      kind: f.get('kind'),
      title: f.get('title'),
      target: f.get('target'),
      rpc_method: f.get('rpc_method'),
      proposed_by: 'ai_proposal',
    });
    if (res && res.ok) {
      ev.currentTarget.reset();
      ev.currentTarget.classList.add('hidden');
      setInlineBridgeMsg('bridge-gate-msg', `Queued dry-run proposal ${res.proposal.id} for independent approval.`, 'ok');
      await loadBridgeOverview(true);
    } else {
      setInlineBridgeMsg('bridge-gate-msg', res?.error || 'Could not queue proposal.', 'bad');
    }
  });
  document.getElementById('bridge-proposals-list')?.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button[data-prop-act]');
    if (!btn) return;
    btn.disabled = true;
    try {
      const res = await api('/api/bridge/proposals/' + encodeURIComponent(btn.dataset.pid) + '/decide', {
        decision: btn.dataset.propAct,
        actor: 'human_operator',
        human_confirmed: true,
      });
      if (res && res.ok) {
        setInlineBridgeMsg('bridge-gate-msg', `${btn.dataset.propAct === 'approved' ? 'Approved' : 'Rejected'} ${res.proposal.id} (receipt ${res.receipt.receipt_id}).`, 'ok');
        toast(`Proposal ${btn.dataset.propAct}.`);
        await loadBridgeOverview(true);
      } else {
        setInlineBridgeMsg('bridge-gate-msg', res?.error || 'Decision blocked.', 'bad');
      }
    } finally {
      btn.disabled = false;
    }
  });

  // Receipt Audit Log filters & exports
  document.getElementById('bridge-receipt-filters')?.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-rfilter]');
    if (!btn) return;
    receiptFilter = btn.dataset.rfilter || 'all';
    document.querySelectorAll('#bridge-receipt-filters .seg-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.rfilter === receiptFilter);
    });
    if (bridgeOverviewCache) renderBridgeOverview(bridgeOverviewCache);
  });
  function triggerBridgeExport(fmt) {
    const a = document.createElement('a');
    a.href = `/api/bridge/export?format=${encodeURIComponent(fmt)}`;
    a.download = `ai-os-bridge-audit.${fmt === 'json' ? 'json' : 'md'}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
  document.getElementById('btn-bridge-export-md')?.addEventListener('click', () => triggerBridgeExport('md'));
  document.getElementById('btn-bridge-export-json')?.addEventListener('click', () => triggerBridgeExport('json'));
  document.getElementById('btn-bridge-esc-close')?.addEventListener('click', () => {
    document.getElementById('bridge-escalation-preview')?.classList.add('hidden');
  });

  // VRAM single-model guardrail buttons (Models tab)
  document.getElementById('btn-vram-reserve')?.addEventListener('click', async () => {
    const sel = document.getElementById('vram-test-model');
    const [model, mbStr] = String(sel?.value || 'Qwen3.5-4B Q4_K_M|3200').split('|');
    const ext = Boolean(document.getElementById('model-ext-toggle')?.checked);
    const res = await api('/api/bridge/vram/reserve', {
      id: model,
      model,
      vram_mb: Number(mbStr || 0),
      external_monitor: ext,
      priority: 'InteractiveUser',
      mode: 'configured',
    });
    if (res && res.ok) {
      setInlineBridgeMsg('vram-guard-msg', `Reserved 1 GPU slot for ${model} (${Number(mbStr).toLocaleString()} MB).`, 'ok');
      await loadBridgeOverview(true);
    } else {
      setInlineBridgeMsg('vram-guard-msg', res?.error || 'VRAM reservation blocked.', 'warn');
      await loadBridgeOverview(true);
    }
  });
  document.getElementById('btn-vram-yield')?.addEventListener('click', async () => {
    const res = await api('/api/bridge/vram/yield', { reason: 'GameYield' });
    if (res && res.ok) {
      setInlineBridgeMsg('vram-guard-msg', res.released ? `Released ${res.released} ΓåÆ 0 MB AI VRAM.` : 'Confirmed 0 MB AI VRAM reserved.', 'ok');
      await loadBridgeOverview(true);
    }
  });

  // Dual-Use CPU Companion controls (strictly 0 MB GPU VRAM)
  document.getElementById('btn-cpu-reserve')?.addEventListener('click', async () => {
    const sel = document.getElementById('cpu-companion-model');
    const [model, rssStr, rolesStr] = String(sel?.value || 'Qwen3.5-0.8B-Q8_0.gguf|1100|scout,log-filter').split('|');
    const res = await api('/api/bridge/vram/cpu', {
      id: model,
      model,
      rss_mb: Number(rssStr || 1100),
      roles: (rolesStr || 'scout').split(','),
    });
    if (res && res.ok) {
      setInlineBridgeMsg('vram-guard-msg', `Paired dual-use CPU companion ${model} (${Number(rssStr).toLocaleString()} MB RAM ┬╖ 0 MB VRAM).`, 'ok');
    } else {
      setInlineBridgeMsg('vram-guard-msg', res?.error || 'Could not reserve CPU companion.', 'warn');
    }
    await loadBridgeOverview(true);
  });
  document.getElementById('btn-cpu-release')?.addEventListener('click', async () => {
    const res = await api('/api/bridge/vram/cpu/release', {});
    if (res && res.ok) {
      setInlineBridgeMsg('vram-guard-msg', 'CPU companion slot released.', 'ok');
    } else {
      setInlineBridgeMsg('vram-guard-msg', res?.error || 'Could not release CPU companion.', 'warn');
    }
    await loadBridgeOverview(true);
  });

  // Studio Self-Check panel
  async function executeSelfCheck(logReceipt = true) {
    const panel = document.getElementById('self-check-panel');
    const sumEl = document.getElementById('self-check-summary');
    const rowsEl = document.getElementById('self-check-rows');
    if (panel) panel.classList.remove('hidden');
    if (sumEl) sumEl.textContent = 'Running checksΓÇª';
    if (rowsEl) rowsEl.innerHTML = '<tr><td colspan="3" class="hint">Checking runtime, contract, boundary, queue, manifests, receipts, and VRAMΓÇª</td></tr>';
    try {
      const res = logReceipt ? await api('/api/self-check', {}) : await api('/api/self-check');
      if (res && Array.isArray(res.checks)) {
        if (sumEl) {
          sumEl.textContent = `${res.summary} (${res.duration_ms}ms)`;
          sumEl.className = 'hint tnum ' + (res.failed > 0 ? 'bridge-msg-bad' : res.warned > 0 ? 'bridge-msg-warn' : 'bridge-msg-ok');
        }
        if (rowsEl) {
          rowsEl.innerHTML = res.checks.map((c) => {
            const cls = c.status === 'pass' ? 'ok' : c.status === 'warn' ? 'warn' : 'bad';
            const lbl = c.status === 'pass' ? 'Pass' : c.status === 'warn' ? 'Standby / Warn' : 'Fail';
            return `<tr>
              <td><strong>${esc(c.name)}</strong></td>
              <td><span class="task-status-txt ${cls}">${esc(lbl)}</span></td>
              <td>${esc(c.detail)}</td>
            </tr>`;
          }).join('');
        }
        if (res.overview) renderBridgeOverview(res.overview);
        toast(res.ok ? `Self-Check: ${res.passed}/${res.total} passed` : `Self-Check: ${res.failed} failed`);
      } else {
        const msg = res?.error || 'Self-check returned an unexpected response.';
        if (sumEl) {
          sumEl.textContent = msg;
          sumEl.className = 'hint tnum bridge-msg-bad';
        }
        if (rowsEl) rowsEl.innerHTML = `<tr><td colspan="3" class="hint bridge-msg-bad">${esc(msg)}</td></tr>`;
      }
    } catch (_) {
      if (sumEl) {
        sumEl.textContent = 'Self-check request failed.';
        sumEl.className = 'hint tnum bridge-msg-bad';
      }
      if (rowsEl) rowsEl.innerHTML = '<tr><td colspan="3" class="hint bridge-msg-bad">Could not reach /api/self-check.</td></tr>';
    }
  }
  document.getElementById('btn-self-check')?.addEventListener('click', () => executeSelfCheck(true));
  document.getElementById('btn-self-check-rerun')?.addEventListener('click', () => executeSelfCheck(true));
  document.getElementById('btn-self-check-close')?.addEventListener('click', () => {
    document.getElementById('self-check-panel')?.classList.add('hidden');
  });

  // Smart Model Finder (Local Knowledge + Live Hugging Face GGUF Search)
  async function runLocalModelMatch() {
    const q = document.getElementById('model-finder-query')?.value.trim() || '';
    const ext = Boolean(document.getElementById('model-ext-toggle')?.checked);
    const out = document.getElementById('model-finder-rec');
    if (!out) return;
    out.classList.remove('hidden');
    out.innerHTML = '<div class="hint">Matching local knowledge packs &amp; SHA256-pinned modelsΓÇª</div>';
    const res = await api('/api/models/recommend-for-task', { query: q, external_monitor: ext });
    if (!res || !res.ok) {
      out.innerHTML = `<div class="hint bridge-msg-bad">${esc(res?.error || 'Could not compute recommendation.')}</div>`;
      return;
    }
    const p = res.primary;
    const cpu = res.cpu_companion;
    const kList = (res.knowledge_matches || []).map((k) => esc(k.title)).join(', ') || 'All default packs';
    const dList = (res.doc_matches || []).map((d) => `<code>${esc(d)}</code>`).join(' ┬╖ ');
    out.innerHTML = `<div class="finder-rec-box">
      <div class="row-between">
        <strong>Best-Fit Dual-Use Pair</strong>
        <button type="button" class="btn-soft" id="btn-finder-use-hf" data-hf-q="${esc(res.suggested_hf_query || '')}">Search Online: ${esc(res.suggested_hf_query || 'GGUF')}</button>
      </div>
      <div class="hint mt-xs">${esc(res.rationale || '')}</div>
      <div class="meta-line mt-xs tnum">
        ${p ? `<span><strong>Primary (${esc(p.device.toUpperCase())}):</strong> <code>${esc(p.model_file)}</code> (${p.est_vram_mb ? `~${Number(p.est_vram_mb).toLocaleString()} / ${Number(p.max_vram_mb).toLocaleString()} MB cap` : '0 MB VRAM'} ┬╖ roles: ${esc((p.dual_use_roles || []).join(', '))})</span>` : ''}
      </div>
      ${cpu ? `<div class="meta-line mt-xs tnum"><span><strong>CPU Companion (0 MB VRAM):</strong> <code>${esc(cpu.model_file)}</code> (${Number(cpu.max_rss_mb).toLocaleString()} MB RAM ┬╖ roles: ${esc((cpu.dual_use_roles || []).join(', '))})</span></div>` : ''}
      <div class="hint mt-xs"><strong>Knowledge:</strong> ${kList}${dList ? ` ┬╖ ${dList}` : ''}</div>
      <div class="inline-group mt-xs">
        <button type="button" class="btn-soft" id="btn-finder-pair-now"
          data-p-model="${esc(p?.model_file || '')}"
          data-p-dev="${esc(p?.device || 'gpu')}"
          data-p-vram="${esc(p?.est_vram_mb ?? 3200)}"
          data-c-model="${esc(cpu?.model_file || '')}"
          data-c-rss="${esc(cpu?.max_rss_mb || 1100)}"
          data-c-roles="${esc((cpu?.dual_use_roles || ['scout']).join(','))}">Reserve Dual-Use Pair</button>
      </div>
    </div>`;
    out.querySelector('#btn-finder-use-hf')?.addEventListener('click', (ev) => {
      const inp = document.getElementById('model-finder-query');
      if (inp) inp.value = ev.currentTarget.dataset.hfQ || 'Qwen3.5-4B GGUF';
      runOnlineHfSearch();
    });
    out.querySelector('#btn-finder-pair-now')?.addEventListener('click', async (ev) => {
      const ds = ev.currentTarget.dataset;
      const btn = ev.currentTarget;
      btn.disabled = true;
      try {
        let gpuRes = null;
        let cpuRes = null;
        if (ds.pModel && ds.pDev === 'gpu') {
          gpuRes = await api('/api/bridge/vram/reserve', {
            id: ds.pModel,
            model: ds.pModel,
            vram_mb: Math.min(Number(ds.pVram || 3200), ext ? 4800 : 5300),
            external_monitor: ext,
            priority: 'InteractiveUser',
            mode: 'configured',
          });
        }
        if (ds.cModel) {
          cpuRes = await api('/api/bridge/vram/cpu', {
            id: ds.cModel,
            model: ds.cModel,
            rss_mb: Number(ds.cRss || 1100),
            roles: (ds.cRoles || 'scout').split(','),
          });
        }
        await loadBridgeOverview(true);
        const gpuFailed = gpuRes && !gpuRes.ok;
        const cpuFailed = cpuRes && !cpuRes.ok;
        if (gpuFailed || cpuFailed) {
          const msg = [gpuFailed ? gpuRes.error : '', cpuFailed ? cpuRes.error : ''].filter(Boolean).join(' ');
          setInlineBridgeMsg('model-finder-msg', msg || 'Could not reserve full dual-use pair.', 'warn');
          setInlineBridgeMsg('vram-guard-msg', msg || 'Could not reserve full dual-use pair.', 'warn');
          toast('Pair reservation blocked ΓÇö check inline message.');
        } else if (ds.pDev === 'cpu') {
          const msg = `Paired CPU companion ${ds.cModel || 'model'} (0 MB GPU VRAM ┬╖ CPU-only task).`;
          setInlineBridgeMsg('model-finder-msg', msg, 'ok');
          setInlineBridgeMsg('vram-guard-msg', msg, 'ok');
          toast('CPU-only pairing reserved.');
        } else {
          const msg = 'Dual-use pair reserved (1 GPU max + 0 MB VRAM CPU companion).';
          setInlineBridgeMsg('model-finder-msg', msg, 'ok');
          setInlineBridgeMsg('vram-guard-msg', msg, 'ok');
          toast('Dual-use pair reserved.');
        }
      } finally {
        btn.disabled = false;
      }
    });
  }

  async function runOnlineHfSearch() {
    const q = document.getElementById('model-finder-query')?.value.trim() || 'Qwen3.5-4B GGUF';
    const ext = Boolean(document.getElementById('model-ext-toggle')?.checked);
    const out = document.getElementById('model-finder-online');
    if (!out) return;
    out.classList.remove('hidden');
    out.innerHTML = '<div class="hint">Searching Hugging Face Hub for GGUF modelsΓÇª</div>';
    const res = await api('/api/models/search-online', { query: q, external_monitor: ext });
    if (!res || !res.ok) {
      out.innerHTML = `<div class="hint bridge-msg-warn">${esc(res?.error || 'Online search unavailable.')}</div>`;
      return;
    }
    const items = Array.isArray(res.items) ? res.items : [];
    if (!items.length) {
      out.innerHTML = '<div class="hint">No matching GGUF models found. Try a broader query (e.g. "Qwen3.5 GGUF").</div>';
      return;
    }
    out.innerHTML = `<div class="table-wrap"><table class="bb-table bb-table-receipts bb-table-hf">
      <thead><tr><th>Model (Hugging Face GGUF)</th><th>Laptop Fit</th><th>Downloads</th><th style="text-align:right">Action</th></tr></thead>
      <tbody>
        ${items.map((it) => {
          const cls = it.fit === 'fits_6gb' || it.fit === 'cpu_companion' ? 'ok' : it.fit === 'gated_over_cap' ? 'bad' : 'warn';
          return `<tr>
            <td class="mono"><a href="${safeHref(it.url)}" target="_blank" rel="noopener noreferrer">${esc(it.name)}</a></td>
            <td><span class="task-status-txt ${cls}">${esc(it.fit_label)}</span></td>
            <td class="tnum">${Number(it.downloads || 0).toLocaleString()}</td>
            <td style="text-align:right">
              <button type="button" class="btn-soft" data-queue-hf-file="${esc(it.suggested_filename)}" data-queue-hf-url="${esc(it.url)}">Queue Download</button>
            </td>
          </tr>`;
        }).join('')}
      </tbody>
    </table></div>`;
  }

  document.getElementById('btn-model-match-local')?.addEventListener('click', runLocalModelMatch);
  document.getElementById('btn-model-search-online')?.addEventListener('click', runOnlineHfSearch);
  document.getElementById('model-finder-query')?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); runLocalModelMatch(); }
  });
  document.getElementById('model-finder-online')?.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button[data-queue-hf-file]');
    if (!btn) return;
    btn.disabled = true;
    try {
      const res = await api('/api/models/download', {
        filename: btn.dataset.queueHfFile,
        url: btn.dataset.queueHfUrl,
        sha256: '',
      });
      if (res && res.ok) {
        toast(`Queued ${btn.dataset.queueHfFile} in Promotion Gate.`);
        setInlineBridgeMsg('model-finder-msg', res.message || 'Queued in Promotion Gate (attach exact .gguf link & SHA256 before local fetch).', 'ok');
        await loadBridgeOverview(true);
      } else {
        setInlineBridgeMsg('model-finder-msg', res?.error || 'Could not queue download.', 'warn');
        toast(res?.error || 'Could not queue download.');
      }
    } finally {
      btn.disabled = false;
    }
  });

  loadOsReadiness();
  loadBridgeOverview(true);
  clearInterval(readinessPollTimer);
  readinessPollTimer = setInterval(() => {
    if (!document.hidden) loadOsReadiness();
  }, 15000);
  loadProjects();
  loadDoctor();
  loadOverview();
  loadTicketStats();
  loadVarlinkStatus();
  loadLayers();
  applyProVisibility();
  loadCiStatus();
  loadGitHubReady();
  loadGitHubRuns();
  startCiPolling();
  pollState();
  startStatePolling();
  checkOnboarding();
  syncNeuralAnimation();
  if (currentStep !== 1) gotoStep(currentStep);
})();

