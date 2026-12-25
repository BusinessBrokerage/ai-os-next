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
    success: 'âœ“',
    failure: 'âœ—',
    cancelled: 'âŠ˜',
    skipped: 'â€“',
    in_progress: 'â³',
    queued: 'â—‹',
    waiting: 'â—‹',
  };

  const CI_STEP_INFO = {
    'Build and push bootc OCI image with GHA layer cache':
      'Running 3 stages: (1) Rust engine (ai-osd / ai-hw-probe / ai-ctl) â†’ (2) llama.cpp CUDA sm_86 + AVX-512 VNNI â†’ (3) bazzite-nvidia-open + bootc container lint â†’ push to ghcr.io.',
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
    engine: new Set(['sensor-queue', 'plan-graph', 'policy-gate', 'learn-adapter', 'ledger-mem', 'exec-forge']),
    models: new Set(['sensor-hw', 'gw-gpu', 'gw-cpu', 'tier3-esc', 'model-rec']),
    builds: new Set(['sensor-jobs', 'sensor-radar', 'exec-forge', 'verify-t0', 'ledger-mem']),
  };

  let currentStep = 1;
  let activeProfile = 'default';
  let proMode = false;
  let activeJobId = null;
  let activeSSE = null;
  let kbFilter = 'all';
  let kbCache = null;
  let ciPollEnabled = true;
  let ciPollTimer = null;
  let autoScannedThisSession = false;

  let latestState = null;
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

  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const SHA_PLACEHOLDER = 'PENDING_STAGE0_PIN';
  function shaMeta(raw, pinnedFlag) {
    const value = String(raw || '').trim();
    if (pinnedFlag === false || !value || value.toUpperCase() === SHA_PLACEHOLDER) {
      return { text: 'Computed at download', cls: '', short: '', pinned: false };
    }
    if (/^[a-fA-F0-9]{64}$/.test(value)) {
      return { text: 'Pinned', cls: 'ok', short: `${value.slice(0, 12)}â€¦`, pinned: true };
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
      const data = await res.json();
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
    document.querySelectorAll('.pro-only').forEach((el) => {
      el.classList.toggle('hidden', !proMode);
    });
    loadTasks();
  }

  document.getElementById('pro-toggle').addEventListener('change', (ev) => {
    proMode = ev.target.checked;
    applyProVisibility();
    loadLayers();
    toast(proMode ? 'Pro Mode ON â€” advanced controls visible' : 'Guided Mode â€” clean layout');
  });

  function gotoStep(n) {
    currentStep = Math.max(1, Math.min(4, Number(n)));
    document.querySelectorAll('.step-pill').forEach((b) => {
      const s = Number(b.dataset.step);
      b.classList.toggle('active', s === currentStep);
      b.classList.toggle('done', s < currentStep);
    });
    document.querySelectorAll('.wizard-step').forEach((sec) => {
      sec.classList.toggle('active', sec.id === `step-${currentStep}`);
    });
    if (currentStep === 1) loadLayers();
    if (currentStep === 2) loadModels();
    if (currentStep === 3) {
      loadKnowledge();
      loadResearch();
    }
    if (currentStep === 4) {
      loadCiStatus();
      loadTasks();
      loadGitHubReady();
      loadGitHubRuns();
      pollSprintLive();
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  document.getElementById('stepper').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-step]');
    if (btn) gotoStep(btn.dataset.step);
  });
  document.body.addEventListener('click', (ev) => {
    const go = ev.target.closest('button[data-goto]');
    if (go) gotoStep(go.dataset.goto);
    const cp = ev.target.closest('button[data-copy]');
    if (cp) {
      const src = document.getElementById(cp.dataset.copy);
      if (src && navigator.clipboard) {
        navigator.clipboard.writeText(src.textContent.trim()).then(() => toast('Copied command!'));
      }
    }
  });

  /* --- Overview & Mission Control Top Bar --- */
  async function loadOverview() {
    const data = await api('/api/overview');
    const sel = document.getElementById('profile-select');
    sel.innerHTML = (data.profiles || ['default']).map(
      (p) => `<option value="${esc(p)}" ${p === activeProfile ? 'selected' : ''}>${esc(p)}</option>`
    ).join('');

    const aiPill = document.getElementById('ai-pill');
    aiPill.textContent = data.health.healthy
      ? `Local AI: ${data.model}`
      : 'Local AI: Standby';
    aiPill.className = 'pill ' + (data.health.healthy ? 'ok' : '');
    const footAi = document.getElementById('foot-ai');
    if (footAi) footAi.textContent = aiPill.textContent;
    const footProf = document.getElementById('foot-profile');
    if (footProf) footProf.textContent = `Profile: ${activeProfile}`;

    const h = data.host;
    const ramGb = Math.round(h.ram_mb / 1024);
    const vramGb = (h.vram_mb / 1024).toFixed(1).replace(/\.0$/, '');
    const vramUsedPct = Math.min(100, Math.round((vramGb / 6) * 100));
    document.getElementById('top-hw-pill').textContent = `${ramGb} GB RAM â€¢ ${vramGb} GB GPU`;
    document.getElementById('top-hw-pill').className = 'pill info';
    document.querySelector('.pc-title').textContent = `Your PC: ${ramGb} GB RAM â€¢ ${h.cpu_threads} threads â€¢ ${vramGb} GB GPU (${h.gpu_name})`;
    document.getElementById('pc-chips').innerHTML = [
      `${ramGb >= 16 ? 'âœ“' : 'â€¢'} ${ramGb >= 16 ? 'Ready for AI-OS' : 'Use Battery OS preset'}`,
      '0 MB GPU while designing',
    ].map((t) => `<span class="chip ok">${esc(t)}</span>`).join('');

    // GPU VRAM banner
    const gpuTitle = document.getElementById('gpu-title');
    const gpuSub = document.getElementById('gpu-sub');
    const gpuChips = document.getElementById('gpu-chips');
    if (gpuTitle) gpuTitle.textContent = `GPU Memory: ${vramGb} GB / 6 GB`;
    if (gpuSub) gpuSub.textContent = `${vramUsedPct}% of VRAM cap â€¢ ${vramGb >= 5 ? 'Near cap' : vramGb >= 4 ? 'High usage' : 'Within safe range'}`;
    if (gpuChips) {
      gpuChips.innerHTML = [
        `${vramGb >= 5 ? 'âš ' : 'âœ“'} ${vramGb >= 5 ? 'Above safe cap' : 'Within VRAM cap'}`,
        `${h.gpu_name || 'RTX 3060'} â€¢ sm_86`,
        '6 GB GDDR6 â€¢ nvidia-open',
      ].map((t) => `<span class="chip ${vramGb >= 5 ? 'bad' : 'ok'}">${esc(t)}</span>`).join('');
    }

    document.getElementById('toolchain-chips').innerHTML = Object.entries(h.tools || {})
      .map(([name, ok]) => `<span class="chip ${ok ? 'ok' : ''}">${ok ? 'âœ“' : 'â—‹'} ${esc(name)}</span>`).join('');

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

  /* --- Ticket Pipeline Metrics --- */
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
      document.getElementById('ticket-kpis').innerHTML = kpis.map((k) => `
        <div class="ticket-kpi ${k.cls}">
          <div class="lbl">${esc(k.label)}</div>
          <div class="val">${esc(data[k.key] ?? 0)}</div>
        </div>
      `).join('');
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
        <span class="varlink-pill ${e.status === 'active' ? 'active' : ''}">
          <span class="dot"></span>
          ${esc(e.name)}
        </span>
      `).join('');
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
    await api('/api/onboarding-complete', { method: 'POST' });
    document.getElementById('onboarding-backdrop').classList.add('hidden');
    toast('Welcome to Mission Control!');
  });

  document.getElementById('btn-onboarding-skip').addEventListener('click', async () => {
    await api('/api/onboarding-complete', { method: 'POST' });
    document.getElementById('onboarding-backdrop').classList.add('hidden');
    toast('Onboarding skipped. You can reopen via Ctrl+K â†’ guide.');
  });

  document.getElementById('profile-select').addEventListener('change', (ev) => {
    activeProfile = ev.target.value;
    toast(`Switched to OS profile: ${activeProfile}`);
    loadLayers();
    if (currentStep === 3) {
      loadKnowledge();
      loadResearch();
    }
  });

  document.getElementById('btn-new-profile').addEventListener('click', async () => {
    const name = prompt('Name your new AI-OS (lowercase letters, numbers, - or _):');
    if (!name) return;
    const res = await api('/api/profiles', { name, base_profile: activeProfile });
    if (res.ok) {
      activeProfile = res.profile;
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
      if (statusEl) statusEl.textContent = `${gpuTxt} â€¢ ${cpuTxt}`;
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
              <span class="layer-cat">${esc(cat)}${labWarn ? ' â€¢ Experimental' : ''}</span>
            </div>
            <label class="layer-toggle">
              <input type="checkbox" data-toggle-id="${esc(l.id)}" ${l.enabled ? 'checked' : ''} />
              <span class="track"></span>
              <span>${l.enabled ? 'ON' : 'OFF'}</span>
            </label>
          </div>
          <p class="layer-desc">${esc(l.compatibility_notes || 'Custom Git repository layer.')}</p>
          ${proMode ? `<input data-ref-id="${esc(l.id)}" value="${esc(l.ref)}" placeholder="branch/tag/sha" />` : ''}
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
          <span>â€¢</span>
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
          <span>â€¢</span>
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
        fitText = 'FITS â€¢ Ext. 4.8 GB';
      } else if (r.fit === 'FITS_CPU_ONLY') {
        fitText = 'FITS â€¢ CPU Only';
      } else {
        fitText = 'FITS â€¢ Internal';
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
            <span>â€¢</span>
            <span>RAM: <strong>${Number(r.est_ram_mb || 0).toLocaleString()} MB</strong></span>
            <span>â€¢</span>
            ${shaHtml}
          </div>
          <p class="layer-desc">${esc(r.fit_reason || '')}</p>
          <div class="rec-cmd" title="Manual CLI command">${esc(r.download_command || '')}</div>
          <div class="model-foot">
            <span class="hint">${r.installed ? 'Installed locally âœ“' : esc(r.hf_repo || '')}</span>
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

  document.getElementById('model-ext-toggle').addEventListener('change', loadModels);
  document.getElementById('models-grid').addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button[data-verify]');
    if (!btn) return;
    const res = await api('/api/models/verify', { filename: btn.dataset.verify, sha256: btn.dataset.sha });
    document.getElementById('model-console').textContent = JSON.stringify(res, null, 2);
    const verifyLabels = {
      VERIFIED: 'Verified âœ“',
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
    document.getElementById('model-console').textContent = 'Downloading locallyâ€¦';
    const res = await api('/api/models/download', { filename: f.get('filename'), url: f.get('url'), sha256: f.get('sha256') });
    document.getElementById('model-console').textContent = JSON.stringify(res, null, 2);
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
          sub: `${CATEGORY_LABELS[l.category] || l.category} â€¢ ref: ${l.ref}${l.upstream_repo ? ' â€¢ ' + l.upstream_repo : ''}`,
          badge: ['Installed âœ“', 'ok'],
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
          sub: `${CATEGORY_LABELS[l.category] || l.category} â€¢ ref: ${l.ref}${l.risk_level === 'lab_warning' ? ' â€¢ Experimental' : ''}`,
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
              <div class="radar-sub">${esc(it.sub)}${it.body ? ' â€” ' + esc(it.body) : ''}</div>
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
    document.querySelectorAll('#kb-filters .filter-pill').forEach((p) => p.classList.toggle('active', p === btn));
    renderKnowledgeList();
  });
  document.getElementById('kb-search').addEventListener('input', renderKnowledgeList);
  document.getElementById('kb-list').addEventListener('click', async (ev) => {
    const emp = ev.target.closest('button[data-empty-act]');
    if (emp) {
      if (emp.dataset.emptyAct === 'clear') {
        kbFilter = 'all';
        document.getElementById('kb-search').value = '';
        document.querySelectorAll('#kb-filters .filter-pill').forEach((p) => p.classList.toggle('active', p.dataset.kbFilter === 'all'));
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
    document.getElementById('radar-meta').textContent = `Last checked: ${last} â€¢ ${data.meta.scan_due ? 'Check recommended' : 'Up to date'}`;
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
            <div class="radar-sub">${esc(l.upstream_repo)} â€¢ pinned: ${esc(l.ref)}${s.latest_ref ? ` â†’ latest: ${esc(s.latest_ref)}` : ''}</div>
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
      toast('Scanning repos & summarizing updates locallyâ€¦');
      const res = await api('/api/research/smart-refresh', { profile: activeProfile });
      await loadResearch();
      await loadKnowledge();
      toast(`Scanned ${res.scanned} repos â€¢ ${(res.distilled || []).length} summarized`);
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
        toast(res.ok ? `Updated ${up.dataset.upgradePin} â†’ ${res.new_ref}` : `Rolled back: ${res.error || 'failed'}`);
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
    out.innerHTML = '<div class="hint">Searching onlineâ€¦</div>';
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
            <span class="layer-cat">${esc(it.language)} â€¢ ${it.source === 'crates' ? 'downloads' : 'â˜…'} ${Number(it.stars).toLocaleString()}</span>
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
      repo_url: btn.dataset.url,
      ref: btn.dataset.ref || 'main',
      compatibility_notes: btn.dataset.desc,
      risk_level: btn.dataset.risk || 'production',
    });
    if (res.ok) {
      btn.textContent = 'Installed âœ“';
      await loadKnowledge();
      toast(`Installed ${btn.dataset.name}`);
    } else {
      btn.disabled = false;
      toast(res.error || 'Could not install layer');
    }
  });

  document.getElementById('btn-check-upgrade').addEventListener('click', async () => {
    const res = await api('/api/self-upgrade/status');
    document.getElementById('self-upgrade-status').textContent = `HEAD: ${res.head} â€¢ ${res.message}`;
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
    const res = await api('/api/research/scheduler');
    document.getElementById('scheduler-box').textContent = res.windows + '\n---\n' + res.linux;
  });

  /* --- Step 4: Live Cloud bootc CI Monitor --- */
  function ciPillInfo(status, conclusion) {
    if (status === 'completed') {
      if (conclusion === 'success') return ['Passed âœ“', 'ok'];
      if (conclusion === 'failure') return ['Failed âœ—', 'bad'];
      return [conclusion || 'Completed', 'warn'];
    }
    if (status === 'in_progress') return ['Buildingâ€¦', 'warn'];
    if (status === 'queued' || status === 'waiting') return ['Queued', 'info'];
    return [status || 'Idle', ''];
  }

  async function loadCiStatus() {
    const badge = document.getElementById('ci-status-badge');
    const topPill = document.getElementById('top-ci-pill');
    const meta = document.getElementById('ci-meta');
    const list = document.getElementById('ci-jobs-list');
    try {
      const data = await api('/api/ci-status');
      if (!data.ok) {
        badge.textContent = 'Offline';
        badge.className = 'pill bad';
        topPill.textContent = 'Cloud Build: Offline';
        topPill.className = 'pill bad';
        meta.textContent = data.error || 'Could not reach GitHub Actions.';
        return;
      }
      if (data.repo) {
        document.getElementById('cmd-switch').textContent =
          `sudo bootc switch ghcr.io/${data.repo.toLowerCase()}:canary`;
      }
      const runs = data.runs || [];
      if (!runs.length) {
        badge.textContent = 'No Runs';
        badge.className = 'pill';
        topPill.textContent = 'Cloud Build: Idle';
        topPill.className = 'pill';
        meta.textContent = `${data.repo} â€¢ No workflow runs yet.`;
        list.textContent = '';
        return;
      }
      const latest = runs[0];
      const [label, cls] = ciPillInfo(latest.status, latest.conclusion);
      badge.textContent = label;
      badge.className = 'pill ' + cls;
      topPill.textContent = `Cloud Build: ${label}`;
      topPill.className = 'pill ' + cls;
      const updated = latest.updated_at ? new Date(latest.updated_at).toLocaleTimeString() : '';
      const warnNote = data.warning ? ` â€¢ ${data.warning}` : '';
      meta.textContent = `${data.repo} â€¢ Run #${latest.id} (${latest.head_branch}@${latest.head_sha}) â€¢ ${latest.display_title || latest.name}${updated ? ' â€¢ Updated ' + updated : ''}${warnNote}`;

      const jobs = data.jobs || [];
      list.innerHTML = jobs.map((j) => {
        const icon = j.status === 'completed' ? (CI_ICON[j.conclusion] || 'â€¢') : (CI_ICON[j.status] || 'â—‹');
        const [, jcls] = ciPillInfo(j.status, j.conclusion);
        const jdur = fmtDur(j.duration_s);
        const activeBanner = j.active_step
          ? `<div class="ci-active-banner"><strong>Currently Working On:</strong> ${esc(j.active_step)}${CI_STEP_INFO[j.active_step] ? '<br />' + esc(CI_STEP_INFO[j.active_step]) : ''}</div>`
          : '';
        const stepsHtml = (j.steps || []).map((s) => {
          const sicon = s.status === 'completed' ? (CI_ICON[s.conclusion] || 'â€¢') : (CI_ICON[s.status] || 'â—‹');
          const sdur = fmtDur(s.duration_s);
          const isActive = s.status === 'in_progress';
          return `<div class="ci-step-row ${isActive ? 'active' : ''}"><span>${esc(sicon)} ${esc(s.name)}</span><span class="tnum">${esc(sdur)}</span></div>`;
        }).join('');
        return `
          <div class="ci-job-card mb">
            <div class="row-between">
              <strong>${esc(icon)} ${esc(j.name)}${jdur ? ' <span class="hint tnum" style="font-weight:400">(' + esc(jdur) + ')</span>' : ''}</strong>
              <div class="inline-group">
                <button type="button" class="btn-soft" data-ci-logs="${esc(j.id)}">View Logs</button>
                <button type="button" class="btn-soft" data-ci-diag="${esc(j.id)}">Diagnose (Local AI)</button>
                <span class="pill ${esc(jcls)}">${esc(j.conclusion || j.status)}</span>
              </div>
            </div>
            ${activeBanner}
            <div class="mt">${stepsHtml}</div>
            <div class="ci-err-pin mt hidden" id="ci-err-${esc(j.id)}"></div>
            <pre class="code-box mt hidden" id="ci-log-${esc(j.id)}"></pre>
          </div>`;
      }).join('');
    } catch (err) {
      badge.textContent = 'Error';
      badge.className = 'pill bad';
      topPill.textContent = 'Cloud Build: Error';
      topPill.className = 'pill bad';
      meta.textContent = String(err);
    }
  }

  function extractCiErrors(lines) {
    const rx = /(ERROR:|No match for argument|exit code:\s*[1-9]|FAILED|fatal:)/i;
    return (lines || []).filter((ln) => rx.test(ln)).slice(-6);
  }

  document.getElementById('ci-jobs-list').addEventListener('click', async (ev) => {
    const logBtn = ev.target.closest('button[data-ci-logs]');
    if (logBtn) {
      const box = document.getElementById(`ci-log-${logBtn.dataset.ciLogs}`);
      const errPin = document.getElementById(`ci-err-${logBtn.dataset.ciLogs}`);
      if (!box) return;
      box.classList.remove('hidden');
      if (errPin) errPin.classList.add('hidden');
      box.textContent = 'Loading job logsâ€¦';
      const res = await api(`/api/ci-logs?job_id=${encodeURIComponent(logBtn.dataset.ciLogs)}`);
      if (res.ok) {
        const lines = res.lines || [];
        const errs = extractCiErrors(lines);
        if (errPin && errs.length) {
          errPin.textContent = `Key Error Lines:\n${errs.join('\n')}`;
          errPin.classList.remove('hidden');
        }
        box.textContent = lines.join('\n');
      } else {
        box.textContent = res.error || 'Logs unavailable.';
      }
      return;
    }
    const diagBtn = ev.target.closest('button[data-ci-diag]');
    if (diagBtn) {
      const box = document.getElementById(`ci-log-${diagBtn.dataset.ciDiag}`);
      if (!box) return;
      diagBtn.disabled = true;
      box.classList.remove('hidden');
      box.textContent = 'Asking Local AI to diagnose log tail (0 cloud tokens)â€¦';
      try {
        const res = await api('/api/ci-diagnose', { job_id: diagBtn.dataset.ciDiag });
        box.textContent = res.ok ? `Local AI (${res.model}):\n${res.diagnosis}` : (res.error || 'Diagnosis unavailable.');
      } finally {
        diagBtn.disabled = false;
      }
    }
  });

  document.getElementById('btn-trigger-ci').addEventListener('click', async (ev) => {
    ev.target.disabled = true;
    try {
      const res = await api('/api/ci-trigger', {});
      toast(res.ok ? 'Triggered new cloud bootc build!' : (res.error || 'Failed to trigger build'));
      if (res.ok) setTimeout(loadCiStatus, 3500);
    } finally {
      ev.target.disabled = false;
    }
  });

  function startCiPolling() {
    clearInterval(ciPollTimer);
    if (ciPollEnabled) {
      ciPollTimer = setInterval(() => {
        if (!document.hidden) loadCiStatus();
      }, 60000);
    }
  }

  document.getElementById('btn-refresh-ci').addEventListener('click', loadCiStatus);
  document.getElementById('btn-toggle-ci-poll').addEventListener('click', (ev) => {
    ciPollEnabled = !ciPollEnabled;
    ev.currentTarget.textContent = ciPollEnabled ? 'Auto: ON (60s)' : 'Auto: OFF';
    ev.currentTarget.setAttribute('aria-pressed', String(ciPollEnabled));
    startCiPolling();
  });

  /* --- GitHub Actions Trigger - Push Ready Tickets to CI --- */
  async function loadGitHubReady() {
    try {
      const data = await api('/api/github/ready');
      const count = data.ready_count || 0;
      const readyCount = data.ready_for_github_count || 0;
      document.getElementById('github-ready-count').textContent = readyCount;

      const list = document.getElementById('github-ready-list');
      if (!ready.length) {
        list.innerHTML = '<div class="empty-state"><div>No tickets ready for GitHub Actions.</div></div>';
        return;
      }
      list.innerHTML = data.ready.map(t => `
        <div class="radar-row">
          <div class="radar-main">
            <div class="radar-title">${esc(t.id)}: ${esc(t.title)}</div>
            <div class="radar-sub">${esc(t.tier)} â€¢ ${esc(t.target_file)}</div>
          </div>
          <span class="pill ${t.status === 'ready_for_github' ? 'ok' : t.status === 'needs_cloud_ci' ? 'warn' : 'bad'}">${esc(t.status.replace(/_/g, ' ').toUpperCase())}</span>
        </div>
      `).join('');
    } catch (_) {
      // ignore transient errors
    }
  }

  async function loadGitHubRuns() {
    try {
      const data = await api('/api/github/runs');
      const list = document.getElementById('github-runs-content');
      if (!data.ok || !data.runs || !data.runs.length) {
        list.textContent = 'No recent workflow runs.';
        return;
      }
      list.innerHTML = data.runs.map(r => {
        const statusCls = r.status === 'completed' ? (r.conclusion === 'success' ? 'ok' : r.conclusion === 'failure' ? 'bad' : 'warn') : 'info';
        return `
          <div class="radar-row">
            <div class="radar-main">
              <div class="radar-title">${esc(r.workflow_name || 'workflow')}</div>
              <div class="radar-sub">${esc(r.head_branch || '')} â€¢ ${esc(r.head_sha || '').substring(0, 7)}</div>
            </div>
            <span class="pill ${statusCls}">${esc(r.status || '')} ${r.conclusion ? '(' + esc(r.conclusion) + ')' : ''}</span>
          </div>
        `;
      }).join('');
    } catch (_) {
      // ignore transient errors
    }
  }

  document.getElementById('btn-github-trigger').addEventListener('click', async (ev) => {
    ev.target.disabled = true;
    try {
      const res = await api('/api/github/trigger', {
        workflow_id: 'ci-candidate.yml',
        ref: 'sprint/20261224-030012',
        inputs: {},
      });
      toast(res.ok ? 'Triggered GitHub Actions workflow!' : (res.error || 'Failed to trigger'));
      if (res.ok) {
        setTimeout(loadGitHubRuns, 2000);
        setTimeout(loadCiStatus, 3500);
      }
    } finally {
      ev.target.disabled = false;
    }
  });

  document.getElementById('btn-github-refresh').addEventListener('click', async () => {
    await loadGitHubReady();
    await loadGitHubRuns();
  });

  /* --- Step 4: Local SSE Jobs & Auto-Pilot --- */
  function runJobPromise(recipe) {
    return new Promise((resolve) => {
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
          pill.textContent = ok ? 'Done âœ“' : (summary.status === 'needs_linux_toolchain' ? 'Needs Linux / WSL2' : 'Failed');
          pill.className = 'pill ' + (ok ? 'ok' : (summary.status === 'needs_linux_toolchain' ? 'warn' : 'bad'));
          btnCancel.disabled = true;
          btnDiag.disabled = ok;
          pollState();
          resolve(ok);
        });
      }).catch(() => resolve(false));
    });
  }

  async function startJob(recipe) {
    document.getElementById('build-console').textContent = '';
    const ok = await runJobPromise(recipe);
    toast(ok ? `${recipe} completed!` : `${recipe} stopped or failed`);
  }

  document.getElementById('btn-autopilot').addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    const term = document.getElementById('build-console');
    term.textContent = 'Starting Auto-Pilot pipeline: Safety Check â†’ Export OS Package â†’ Cloud bootc Build\n';
    try {
      const ciOk = await runJobPromise('local-ci');
      if (!ciOk) {
        toast('Auto-Pilot stopped: Safety Check failed');
        return;
      }
      const expOk = await runJobPromise('export-bundle');
      if (!expOk) {
        toast('Auto-Pilot stopped: Export failed');
        return;
      }
      term.textContent += '\n=== trigger cloud bootc build ===\n';
      const trig = await api('/api/ci-trigger', {});
      term.textContent += (trig.ok ? trig.message : (trig.error || 'Cloud trigger skipped')) + '\n';
      term.scrollTop = term.scrollHeight;
      toast(trig.ok ? 'Auto-Pilot complete â€” Cloud build triggered!' : 'Local checks & export passed!');
      if (trig.ok) setTimeout(loadCiStatus, 3500);
    } finally {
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
        ['Passed âœ“', passed],
        ['Failed âœ—', failed],
        ['Escalated âš ', escalated],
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
      const cards = [
        [
          'Wasted Local Tokens',
          fmtInt(eff.wasted_local_tokens),
          `${Number(eff.local_token_waste_pct || 0).toFixed(1)}% of local execution tokens`,
        ],
        [
          'Productive Local Tokens',
          fmtInt(eff.productive_local_tokens),
          `Net saved estimate: ${fmtInt(eff.net_saved_tokens_estimate)} tokens`,
        ],
      ];
      const routeOrder = Array.from(new Set([...Object.keys(routeLabels), ...Object.keys(recent)]));
      routeOrder.forEach((route) => {
        const r = recent[route];
        if (!r || !Number(r.runs || 0)) {
          if (route === 'gpu_gateway' || route === 'cpu_router') {
            cards.push([routeLabels[route] || route, 'â€”', 'No recent runs in last 20 signals']);
          }
          return;
        }
        const runs = Number(r.runs || 0);
        const tokens = Number(r.avg_local_tokens || 0);
        const meta = `${runs} run${runs === 1 ? '' : 's'} â€¢ ${tokens ? `${fmtInt(tokens)} avg tok â€¢ ` : ''}${fmtSec(r.avg_duration_ms)} avg â€¢ ${Number(r.avg_reward || 0).toFixed(2)} reward`;
        cards.push([
          routeLabels[route] || route,
          `${fmtPct(r.pass_rate)} pass`,
          meta,
        ]);
      });
      efficiencyEl.innerHTML = cards
        .map(([l, v, sub]) => `<div class="formula-card"><div class="lbl">${esc(l)}</div><div class="val">${esc(v)}</div><div class="hint">${esc(sub)}</div></div>`)
        .join('');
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
        : '<li>No adaptation warnings â€” pipeline nominal.</li>';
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
                <div><code>${esc(ep.ticket_id)}</code> â€¢ <strong>${esc(ep.route_chosen)}</strong></div>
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

  let currentTaskFilter = 'all';
  let lastTasksSnapshot = null;
  let sprintLiveTimer = null;
  let activeTicketId = '';

  function friendlyStatus(status, tid, ticket) {
    if (tid && tid === activeTicketId) return { label: 'Runningâ€¦', cls: 'info' };
    if (status === 'passed') return { label: 'Done âœ“', cls: 'ok' };
    if (status === 'pending') return { label: 'Waiting', cls: 'info' };
    if (status === 'escalated' || status === 'failed') {
      if (ticket && ticket.tier === 'tier3_cloud') return { label: 'Blocked External', cls: 'warn' };
      return { label: 'Needs Review', cls: 'warn' };
    }
    return { label: status || 'unknown', cls: '' };
  }

  function taskSortRank(t) {
    if (t.id === activeTicketId) return 0;
    if (t.status === 'pending') return 1;
    if (t.status === 'escalated' || t.status === 'failed') return 2;
    return 3;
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
        ['Done âœ“', doneCount],
        ['Needs Review', reviewCount],
        ['Cloud Tokens Saved', Number(s.ledger?.total_cloud_tokens_saved || 0).toLocaleString()],
      ].map(([l, v]) => `<div class="kpi"><div class="lbl">${esc(l)}</div><div class="val">${esc(v)}</div></div>`).join('');
    }

    const runBtn = document.getElementById('btn-run-sprint');
    if (runBtn && !sprintLiveTimer) {
      runBtn.textContent = pendingCount > 0 ? `â–¶ Run Waiting Tasks (${pendingCount})` : 'All Caught Up âœ“';
      runBtn.classList.toggle('btn-primary', pendingCount > 0);
      runBtn.classList.toggle('btn-soft', pendingCount === 0);
    }
    const retryBtn = document.getElementById('btn-retry-failed');
    if (retryBtn) {
      retryBtn.textContent = `â†» Retry Needs Review (${reviewCount})`;
      retryBtn.disabled = reviewCount === 0;
    }

    const filtered = tickets
      .filter((t) => {
        if (currentTaskFilter === 'all') return true;
        if (currentTaskFilter === 'escalated') return t.status === 'escalated' || t.status === 'failed';
        return t.status === currentTaskFilter;
      })
      .slice()
      .sort((a, b) => {
        const ra = taskSortRank(a);
        const rb = taskSortRank(b);
        if (ra !== rb) return ra - rb;
        return ticketNumericId(b.id) - ticketNumericId(a.id);
      });

    const rowsEl = document.getElementById('ticket-rows');
    if (rowsEl) {
      rowsEl.innerHTML = filtered.length
        ? filtered.map((t) => {
          const st = friendlyStatus(t.status, t.id, t);
          const isRunning = t.id === activeTicketId;
          const fileShort = (t.target_files || [])[0] || '-';
          return `
        <tr class="${isRunning ? 'row-running' : ''}">
          <td><code>${esc(t.id)}</code></td>
          <td><span class="pill ${st.cls}">${esc(st.label)}</span></td>
          <td class="tnum">${t.attempts}/${t.max_attempts}</td>
          <td><code>${esc(fileShort)}</code></td>
          <td>
            ${esc(t.title)}
            <div class="hint mt-xs" style="font-size:10px;color:var(--muted,#94a3b8);">
              ${t.complexity ? `<span class="pill info hint-xs">${esc(t.complexity)}</span>` : ''}
              ${t.route_hint ? `<span class="pill info hint-xs">${esc(t.route_hint)}</span>` : ''}
              ${t.model_preference ? `<span class="pill info hint-xs">${esc(t.model_preference)}</span>` : ''}
            </div>
          </td>
          <td class="inline-group">
            <button type="button" class="btn-primary" data-tact="run-local" data-tid="${esc(t.id)}" title="Run this ticket through the local AI pipeline with verification">Run Ticket</button>
            <button type="button" class="btn-soft" data-tact="plan" data-tid="${esc(t.id)}" title="Show execution plan without running">Plan Steps</button>
            <button type="button" class="btn-soft" data-tact="reset" data-tid="${esc(t.id)}" title="Reset this ticket to pending status">Reset Ticket</button>
            <button type="button" class="btn-soft translate-json-btn" data-tid="${esc(t.id)}" title="Translate last JSON result to plain English">ðŸ”¤ Translate</button>
          </td>
        </tr>`;
        }).join('')
        : '<tr><td colspan="6" class="hint">No tasks match the selected filter.</td></tr>';
    }
  }

  function renderSprintLive(live) {
    if (!live) return;
    activeTicketId = live.running ? (live.current_ticket_id || '') : '';
    const dot = document.getElementById('sprint-live-dot');
    const summaryEl = document.getElementById('sprint-live-summary');
    const counterEl = document.getElementById('sprint-live-counter');
    const timerEl = document.getElementById('sprint-live-timer');
    const fillEl = document.getElementById('sprint-progress-fill');
    const feedEl = document.getElementById('sprint-event-feed');

    if (dot) {
      dot.className = 'live-dot ' + (live.running ? 'running' : (live.stage === 'escalation' ? 'warn' : (live.stage === 'done' ? 'ok' : 'idle')));
    }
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

    const order = ['scout', 'builder', 'supervisor', 'pr', 'escalation'];
    const curIdx = order.indexOf(live.stage);
    document.querySelectorAll('#agent-pipeline-strip .pipeline-node').forEach((node) => {
      const st = node.dataset.stage;
      const idx = order.indexOf(st);
      node.classList.toggle('stage-active', Boolean(live.running && st === live.stage));
      node.classList.toggle(
        'stage-done',
        (live.stage === 'done') || (live.running && curIdx > idx)
      );
      node.classList.toggle('stage-warn', !live.running && live.stage === 'escalation' && st === 'escalation');
    });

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

  async function pollSprintLive() {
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
    }
  }

  function startSprintLivePolling() {
    stopSprintLivePolling();
    const runBtn = document.getElementById('btn-run-sprint');
    if (runBtn) {
      runBtn.disabled = true;
      runBtn.textContent = 'Runningâ€¦';
    }
    sprintLiveTimer = setInterval(pollSprintLive, 750);
  }

  async function loadGitStatus() {
    const pill = document.getElementById('git-status-pill');
    if (!pill) return;
    try {
      const gs = await api('/api/git/status');
      const ahead = Number(gs.ahead || 0);
      const dirty = Number(gs.dirty_count || 0);
      const aheadTxt = ahead ? `${ahead} update${ahead === 1 ? '' : 's'} ready` : 'up to date';
      const dirtyTxt = dirty ? ` â€¢ ${dirty} unsaved` : '';
      pill.textContent = `Git: ${gs.branch || 'unknown'} â€¢ ${aheadTxt}${dirtyTxt}`;
      pill.className = `pill ${dirty ? 'warn' : 'ok'}`;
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
    filterPillsEl.addEventListener('click', (ev) => {
      const btn = ev.target.closest('button[data-tfilter]');
      if (!btn) return;
      currentTaskFilter = btn.dataset.tfilter || 'all';
      filterPillsEl.querySelectorAll('button[data-tfilter]').forEach((b) => b.classList.toggle('active', b === btn));
      if (lastTasksSnapshot) renderTasksFromState(lastTasksSnapshot);
    });
  }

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
        const msg = res.detail || 'All built-in tasks are already complete âœ“';
        const sumEl = document.getElementById('sprint-live-summary');
        if (sumEl) sumEl.textContent = msg;
        toast(msg);
      } else if (autoRun && totalReady > 0) {
        toast(`Running ${totalReady} task${totalReady === 1 ? '' : 's'} liveâ€¦`);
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
      toast('Running local check (0 tokens)â€¦');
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
      btnAutopilotSprint.disabled = true;
      const routeSel = document.getElementById('run-backend-select');
      const chkPr = document.getElementById('chk-autopilot-pr');
      const backend = routeSel ? routeSel.value : 'auto';
      const autoPr = Boolean(chkPr?.checked);
      toast(`Auto-Pilot started (${backend}, ${autoPr ? 'Draft PR ON' : 'PR Preview'})â€¦`);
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
  if (chkScheduleEl) chkScheduleEl.addEventListener('change', saveSprintSchedule);
  if (selScheduleEl) selScheduleEl.addEventListener('change', saveSprintSchedule);
  if (chkAutopilotPrEl) chkAutopilotPrEl.addEventListener('change', saveSprintSchedule);

  loadGitStatus();
  loadSprintSchedule();
  pollSprintLive();
  document.getElementById('ticket-rows').addEventListener('click', async (ev) => {
    const btn = ev.target.closest('button[data-tact]');
    if (!btn) return;
    btn.disabled = true;
    const id = btn.dataset.tid;
    try {
      let res;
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
        statusMsg = 'âœ… <strong>Success:</strong> The ticket completed successfully.';
        statusCls = 'ok';
        break;
      case 'failed':
        statusMsg = 'âŒ <strong>Failed:</strong> The ticket did not pass verification.';
        statusCls = 'bad';
        break;
      case 'running':
        statusMsg = 'â³ <strong>Running:</strong> The ticket is currently executing.';
        statusCls = 'warn';
        break;
      case 'pending':
        statusMsg = 'â¸ï¸ <strong>Pending:</strong> The ticket is waiting to run.';
        statusCls = 'info';
        break;
      case 'escalated':
        statusMsg = 'ðŸ”’ <strong>Escalated:</strong> The ticket requires human review before it can run.';
        statusCls = 'bad';
        break;
      case 'rolled_back':
        statusMsg = 'ðŸ”„ <strong>Rolled Back:</strong> Changes were undone after a failure.';
        statusCls = 'warn';
        break;
      case 'backend_offline':
        statusMsg = 'ðŸš« <strong>Backend Offline:</strong> The AI model server is not available.';
        statusCls = 'bad';
        break;
      default:
        statusMsg = `â„¹ï¸ <strong>Status:</strong> ${esc(status)}`;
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
    btn.disabled = true;
    const tid = btn.dataset.tid;
    try {
      const res = await api('/api/task-summary/' + tid);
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
      { label: 'Go to Step 1 â€” Setup & Features', hint: '1', run: () => gotoStep(1) },
      { label: 'Go to Step 2 â€” Local AI Models', hint: '2', run: () => gotoStep(2) },
      { label: 'Go to Step 3 â€” Updates & Library', hint: '3', run: () => gotoStep(3) },
      { label: 'Go to Step 4 â€” Build & Install', hint: '4', run: () => gotoStep(4) },
      { label: 'Run One-Click Build (Check â†’ Package â†’ Cloud)', hint: 'CI', run: () => { gotoStep(4); document.getElementById('btn-autopilot').click(); } },
      { label: 'Start Cloud Build', hint: 'GH', run: () => { gotoStep(4); document.getElementById('btn-trigger-ci').click(); } },
      { label: 'Refresh Cloud Build Status', hint: 'GH', run: () => loadCiStatus() },
      { label: 'Run All Tests (0 Tokens)', hint: 'CI', run: () => { gotoStep(4); startJob('local-ci'); } },
      { label: 'Save USB Package', hint: 'OS', run: () => { gotoStep(4); startJob('export-bundle'); } },
      { label: 'Check Software Updates (Free)', hint: 'KB', run: () => { gotoStep(3); document.getElementById('btn-scan-radar').click(); } },
      { label: 'Check & Summarize Updates (Local AI)', hint: 'AI', run: () => { gotoStep(3); document.getElementById('btn-smart-refresh').click(); } },
      { label: 'Toggle Pro Mode', hint: 'UI', run: () => { const el = document.getElementById('pro-toggle'); el.checked = !el.checked; el.dispatchEvent(new Event('change')); } },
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
  document.getElementById('foot-cmdk-btn').addEventListener('click', openCmdk);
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
    if (!cmdkBackdrop.classList.contains('hidden')) {
      if (ev.key === 'Escape') { closeCmdk(); return; }
      if (ev.key === 'ArrowDown') { ev.preventDefault(); cmdkIndex = Math.min(cmdkActions.length - 1, cmdkIndex + 1); renderCmdk(); return; }
      if (ev.key === 'ArrowUp') { ev.preventDefault(); cmdkIndex = Math.max(0, cmdkIndex - 1); renderCmdk(); return; }
      if (ev.key === 'Enter' && cmdkActions[cmdkIndex]) { ev.preventDefault(); const act = cmdkActions[cmdkIndex]; closeCmdk(); act.run(); return; }
      return;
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
    if (status === 'active') return '#38bdf8';
    if (status === 'ok') return '#34d399';
    if (status === 'warn') return '#fbbf24';
    if (status === 'escalated' || status === 'bad' || status === 'error') return '#fb7185';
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

  function getTelemetryOrDefault() {
    if (latestState && latestState.telemetry) return latestState.telemetry;
    return {
      mode: 'ambient',
      activity_level: 0.15,
      nodes: [
        { id: 'sensor-hw', label: 'Host Hardware', layer: 0, status: 'ok', activation: 0.55, metrics: {} },
        { id: 'sensor-queue', label: 'Task Queue', layer: 0, status: 'ok', activation: 0.35, metrics: {} },
        { id: 'sensor-radar', label: 'Research Radar', layer: 0, status: 'ok', activation: 0.4, metrics: {} },
        { id: 'sensor-jobs', label: 'Build & CI State', layer: 0, status: 'ok', activation: 0.3, metrics: {} },
        { id: 'plan-graph', label: 'Planning Graph', layer: 1, status: 'standby', activation: 0.3, metrics: {} },
        { id: 'policy-gate', label: 'Policy & Taint Gate', layer: 1, status: 'ok', activation: 0.5, metrics: {} },
        { id: 'learn-adapter', label: 'Adaptive Learner', layer: 1, status: 'standby', activation: 0.3, metrics: {} },
        { id: 'ledger-mem', label: 'SQLite Ledger', layer: 1, status: 'standby', activation: 0.25, metrics: {} },
        { id: 'gw-gpu', label: 'GPU Gateway :12349', layer: 2, status: 'standby', activation: 0.25, metrics: {} },
        { id: 'gw-cpu', label: 'CPU Router :8081', layer: 2, status: 'standby', activation: 0.25, metrics: {} },
        { id: 'tier3-esc', label: 'Cloud Escalation', layer: 2, status: 'standby', activation: 0.15, metrics: {} },
        { id: 'exec-forge', label: 'Forge Execution', layer: 3, status: 'standby', activation: 0.35, metrics: {} },
        { id: 'verify-t0', label: 'Tier 0 Verifier', layer: 3, status: 'standby', activation: 0.4, metrics: {} },
        { id: 'model-rec', label: 'Hardware-Fit Recommender', layer: 3, status: 'ok', activation: 0.6, metrics: {} },
      ],
      edges: [
        { source: 'sensor-hw', target: 'policy-gate', weight: 0.7, active: false, flow: 0.2 },
        { source: 'sensor-queue', target: 'plan-graph', weight: 0.85, active: false, flow: 0.2 },
        { source: 'plan-graph', target: 'policy-gate', weight: 0.85, active: false, flow: 0.2 },
        { source: 'policy-gate', target: 'learn-adapter', weight: 0.85, active: false, flow: 0.2 },
        { source: 'learn-adapter', target: 'gw-gpu', weight: 0.85, active: false, flow: 0.2 },
        { source: 'learn-adapter', target: 'gw-cpu', weight: 0.8, active: false, flow: 0.2 },
        { source: 'gw-gpu', target: 'exec-forge', weight: 0.9, active: false, flow: 0.2 },
        { source: 'gw-cpu', target: 'exec-forge', weight: 0.85, active: false, flow: 0.2 },
        { source: 'exec-forge', target: 'verify-t0', weight: 0.9, active: false, flow: 0.2 },
        { source: 'verify-t0', target: 'ledger-mem', weight: 0.85, active: false, flow: 0.2 },
      ],
    };
  }

  function drawNeuralMesh() {
    const geom = resizeNeuralCanvas();
    if (!geom) return;
    const { canvas, width: w, height: h, dpr } = geom;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const tel = getTelemetryOrDefault();
    const isLive = tel.mode === 'active';
    const actLevel = Number(tel.activity_level || 0.15);
    const nodes = tel.nodes || [];
    const edges = tel.edges || [];

    // Subtle column guides & headers
    const padX = Math.max(72, w * 0.11);
    const usableW = Math.max(120, w - padX * 2);
    const colTitles = ['L0 Sensors', 'L1 Learn & Plan', 'L2 GPU / CPU', 'L3 Exec & Verify'];
    ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.textAlign = 'center';
    for (let c = 0; c < 4; c += 1) {
      const cx = padX + (c / 3) * usableW;
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cx, 28);
      ctx.lineTo(cx, h - 14);
      ctx.stroke();

      ctx.fillStyle = 'rgba(148, 163, 184, 0.72)';
      ctx.fillText(colTitles[c], cx, 16);
    }

    // Group nodes by layer 0..3
    const byLayer = [[], [], [], []];
    nodes.forEach((n) => {
      const l = Math.max(0, Math.min(3, Number(n.layer || 0)));
      byLayer[l].push(n);
    });

    const nodeMap = {};
    const boxes = [];
    const yTop = 44;
    const yBot = h - 26;
    const spanY = Math.max(40, yBot - yTop);

    for (let l = 0; l < 4; l += 1) {
      const group = byLayer[l];
      const cx = padX + (l / 3) * usableW;
      const count = group.length;
      group.forEach((n, idx) => {
        const ny = count === 1 ? yTop + spanY / 2 : yTop + ((idx + 0.5) / count) * spanY;
        const act = Math.max(0, Math.min(1, Number(n.activation || 0.2)));
        const r = 10.5 + act * 4.2;
        const pos = { id: n.id, x: cx, y: ny, r, node: n };
        nodeMap[n.id] = pos;
        boxes.push(pos);
      });
    }
    nodeHitBoxes = boxes;

    const reduceMotion = !!(reducedMotionQuery && reducedMotionQuery.matches);

    // Draw edges + pulses
    edges.forEach((e, idx) => {
      const s = nodeMap[e.source];
      const d = nodeMap[e.target];
      if (!s || !d) return;
      const focused = isNodeFocused(s.id) && isNodeFocused(d.id);
      const alphaScale = focused ? 1.0 : 0.16;
      const dx = d.x - s.x;
      const p0 = { x: s.x, y: s.y };
      const p1 = { x: s.x + dx * 0.45, y: s.y };
      const p2 = { x: d.x - dx * 0.45, y: d.y };
      const p3 = { x: d.x, y: d.y };

      const weight = Number(e.weight || 0.5);
      const flow = Number(e.flow || 0.2);
      const activeEdge = isLive && !!e.active;
      const wave = 0.5 + 0.5 * Math.sin(animPhase * 1.4 + idx * 0.65);

      let strokeColor;
      let lineWidth = 1.0 + weight * 0.8;
      if (activeEdge) {
        const isEsc = d.id === 'tier3-esc';
        strokeColor = isEsc
          ? `rgba(251, 113, 133, ${(0.55 + 0.3 * wave) * alphaScale})`
          : `rgba(56, 189, 248, ${(0.5 + 0.35 * wave) * alphaScale})`;
        lineWidth = 1.8 + weight * 1.4;
      } else if (isLive) {
        strokeColor = `rgba(52, 211, 153, ${(0.18 + 0.16 * flow) * alphaScale})`;
      } else {
        strokeColor = idx % 2 === 0
          ? `rgba(56, 189, 248, ${(0.14 + 0.12 * wave) * alphaScale})`
          : `rgba(52, 211, 153, ${(0.14 + 0.12 * wave) * alphaScale})`;
      }

      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = lineWidth;
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.bezierCurveTo(p1.x, p1.y, p2.x, p2.y, p3.x, p3.y);
      ctx.stroke();

      // Pulse particles
      if (!reduceMotion && focused) {
        const particleCount = activeEdge ? 2 : 1;
        const speed = activeEdge ? (0.35 + actLevel * 0.75) : (0.14 + flow * 0.15);
        for (let k = 0; k < particleCount; k += 1) {
          const t = (animPhase * speed + idx * 0.17 + k * 0.5) % 1;
          const pt = bezierPoint(p0, p1, p2, p3, t);
          ctx.fillStyle = activeEdge
            ? (d.id === 'tier3-esc' ? 'rgba(251, 113, 133, 0.95)' : 'rgba(125, 211, 252, 0.95)')
            : 'rgba(52, 211, 153, 0.65)';
          ctx.beginPath();
          ctx.arc(pt.x, pt.y, activeEdge ? 3.1 : 2.1, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    });

    // Draw nodes
    const activeInspectId = selectedNodeId || hoveredNodeId;
    boxes.forEach((b, idx) => {
      const n = b.node;
      const focused = isNodeFocused(n.id);
      const alpha = focused ? 1.0 : 0.22;
      const baseHex = nodeColorForStatus(n.status);
      const act = Math.max(0, Math.min(1, Number(n.activation || 0.2)));
      const breath = reduceMotion ? 0.5 : (0.5 + 0.5 * Math.sin(animPhase * (isLive ? 3.0 : 1.5) + idx * 0.8));

      ctx.save();
      ctx.globalAlpha = alpha;

      // Ambient/active outer halo
      const haloR = b.r + (n.status === 'active' || isLive ? 6 + breath * 4 : 3 + breath * 2.5);
      ctx.fillStyle = n.status === 'warn'
        ? 'rgba(251, 191, 36, 0.15)'
        : (n.status === 'escalated' ? 'rgba(251, 113, 133, 0.18)' : (n.status === 'ok' ? 'rgba(52, 211, 153, 0.14)' : 'rgba(56, 189, 248, 0.16)'));
      ctx.beginPath();
      ctx.arc(b.x, b.y, haloR, 0, Math.PI * 2);
      ctx.fill();

      // Core node circle
      ctx.fillStyle = '#070d1b';
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.r, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = 'rgba(148, 163, 184, 0.3)';
      ctx.lineWidth = 1.6;
      ctx.stroke();

      // Activation progress arc
      ctx.strokeStyle = baseHex;
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.arc(b.x, b.y, b.r, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.max(0.08, act));
      ctx.stroke();

      // Inner center dot
      ctx.fillStyle = baseHex;
      ctx.beginPath();
      ctx.arc(b.x, b.y, Math.max(3.2, b.r * 0.34), 0, Math.PI * 2);
      ctx.fill();

      // Selection / hover highlight ring
      if (activeInspectId === n.id) {
        ctx.strokeStyle = '#eef2ff';
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.arc(b.x, b.y, b.r + 5, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Label pill below neuron
      const label = n.label || n.id;
      ctx.font = '600 10.5px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.textAlign = 'center';
      const tw = ctx.measureText(label).width;
      const ly = b.y + b.r + 12;
      ctx.fillStyle = 'rgba(4, 8, 18, 0.78)';
      ctx.fillRect(b.x - tw / 2 - 4, ly - 9, tw + 8, 13);
      ctx.fillStyle = activeInspectId === n.id ? '#ffffff' : '#dbeafe';
      ctx.fillText(label, b.x, ly);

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
    const tel = getTelemetryOrDefault();
    const isActive = tel && tel.mode === 'active';
    const minInterval = isActive ? NEURAL_ACTIVE_INTERVAL_MS : NEURAL_IDLE_INTERVAL_MS;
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
    const tel = getTelemetryOrDefault();
    const nodes = tel.nodes || [];
    if (!nodes.length) return;
    const targetId = selectedNodeId || hoveredNodeId;
    let node = nodes.find((n) => n.id === targetId);
    if (!node) {
      node = [...nodes].sort((a, b) => Number(b.activation || 0) - Number(a.activation || 0))[0];
    }
    if (!node) return;

    const actPct = Math.round(Number(node.activation || 0) * 100);
    const stCls = node.status === 'ok' || node.status === 'active'
      ? 'ok'
      : (node.status === 'warn' ? 'warn' : (node.status === 'escalated' ? 'bad' : ''));
    const layerName = LAYER_TITLES[Number(node.layer || 0)] || `Layer ${node.layer}`;
    const kvRows = Object.entries(node.metrics || {}).map(([k, v]) => {
      const valStr = v === null || v === undefined ? 'none' : (typeof v === 'object' ? JSON.stringify(v) : String(v));
      return `<div class="inspector-k">${esc(k)}</div><div class="inspector-v">${esc(valStr)}</div>`;
    }).join('') || '<div class="inspector-k">metrics</div><div class="inspector-v">nominal</div>';

    el.innerHTML = `
      <div class="sub-label">${selectedNodeId ? 'Pinned Neuron' : (hoveredNodeId ? 'Hovered Neuron' : 'Highest Activation')}</div>
      <div class="inspector-head">
        <div>
          <div class="inspector-title">${esc(node.label)}</div>
          <div class="inspector-layer">${esc(layerName)} â€¢ <code>${esc(node.id)}</code></div>
        </div>
        <span class="pill ${stCls}">${esc(node.status || 'ok')}</span>
      </div>
      <div>
        <div class="row-between">
          <span class="hint">Activation</span>
          <span class="mono">${Number(node.activation || 0).toFixed(2)} (${actPct}%)</span>
        </div>
        <div class="mini-meter"><div class="vram-bar-fill ${node.status === 'warn' ? 'warn' : (node.status === 'escalated' ? 'bad' : '')}" style="width:${actPct}%"></div></div>
      </div>
      <div class="inspector-kv">${kvRows}</div>`;
  }

  function renderNodePills() {
    const wrap = document.getElementById('neural-node-pills');
    if (!wrap) return;
    const tel = getTelemetryOrDefault();
    const activeId = selectedNodeId || hoveredNodeId;
    wrap.innerHTML = (tel.nodes || []).map((n) => {
      const sel = activeId === n.id;
      const dim = !isNodeFocused(n.id);
      return `<button type="button" class="neural-node-pill ${sel ? 'selected' : ''} ${dim ? 'dim' : ''}" data-nid="${esc(n.id)}" aria-pressed="${sel ? 'true' : 'false'}">${esc(n.label)}</button>`;
    }).join('');
  }

  function renderTelemetryUI(s) {
    if (!s) return;
    const tel = s.telemetry || {};
    const modePill = document.getElementById('neural-mode-pill');
    const actPill = document.getElementById('neural-activity-pill');
    const isLive = tel.mode === 'active';
    if (modePill) {
      modePill.textContent = isLive ? 'Status: Active' : 'Status: Ready (Idle)';
      modePill.className = 'pill ' + (isLive ? 'ok' : 'info');
    }
    if (actPill) {
      const pct = Math.round(Number(tel.activity_level || 0.15) * 100);
      actPill.textContent = `Activity: ${pct}%`;
      actPill.className = 'pill ' + (isLive ? 'info' : '');
    }

    const rt = s.models_runtime || {};
    const gpu = rt.gpu || {};
    const cpu = rt.cpu || {};
    const gpuPill = document.getElementById('rt-gpu-pill');
    const cpuPill = document.getElementById('rt-cpu-pill');
    const learnPill = document.getElementById('rt-learn-pill');
    const jobsPill = document.getElementById('rt-jobs-pill');

    if (gpuPill) {
      const busyTxt = gpu.busy ? ' â€¢ BUSY' : '';
      gpuPill.textContent = `Fast AI (GPU): ${gpu.healthy ? 'Ready' : 'Standby'}${busyTxt}`;
      gpuPill.className = 'pill ' + (gpu.busy ? 'warn' : (gpu.healthy ? 'ok' : ''));
    }
    if (cpuPill) {
      cpuPill.textContent = `Battery AI (CPU): ${cpu.healthy ? 'Ready' : 'Standby'}`;
      cpuPill.className = 'pill ' + (cpu.healthy ? 'ok' : '');
    }
    if (learnPill && s.learning) {
      const fpr = Math.round(Number(s.learning.first_pass_rate || 0) * 100);
      learnPill.textContent = `Success Rate: ${fpr}%`;
      learnPill.className = 'pill info';
    }
    if (jobsPill) {
      const pending = (s.tickets || []).filter((t) => t.status === 'pending').length;
      const activeJ = (s.active_jobs || []).length;
      jobsPill.textContent = activeJ > 0 ? `Tasks: ${pending} waiting â€¢ ${activeJ} running` : `Tasks: ${pending} waiting`;
      jobsPill.className = 'pill ' + (activeJ > 0 ? 'warn' : '');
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
      aiPill.className = 'pill ' + (s.health.healthy ? 'ok' : '');
      const footAi = document.getElementById('foot-ai');
      if (footAi) footAi.textContent = aiPill.textContent;
    }
    renderTelemetryUI(s);
    if (s.models_runtime) renderModelsRuntime(s.models_runtime);
    if (s.learning) renderLearningPanel(s.learning, s.ledger || {});
    renderTasksFromState(s);
  }

  // Fresh-state fetch with cache bypass for live tracking
  async function pollState(force = false) {
    try {
      const s = await api('/api/state' + (force ? '?_=' + Date.now() : ''));
      applyStateSnapshot(s);
      return s;
    } catch (_) {
      // ignore transient poll errors when shutting down
      return null;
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
      neuralFilterEl.querySelectorAll('.filter-pill').forEach((p) => p.classList.toggle('active', p === btn));
      renderNodePills();
      drawNeuralMesh();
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
  }

  function findHitNode(canvas, clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    let best = null;
    let bestDist = 26;
    for (const b of nodeHitBoxes) {
      const dist = Math.hypot(x - b.x, y - b.y);
      if (dist <= bestDist) {
        best = b;
        bestDist = dist;
      }
    }
    return best;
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

  let expertMode = false; const expertToggle = document.getElementById('expert-toggle'); const goalModePill = document.getElementById('goal-mode-pill'); const smartDrawer = document.getElementById('smart-drawer'); const drawerCollapseBtn = document.getElementById('btn-drawer-collapse'); function setExpertMode(enabled) { expertMode = enabled; document.body.classList.toggle('expert-mode', enabled); if (expertToggle) expertToggle.checked = enabled; if (goalModePill) goalModePill.textContent = enabled ? 'Expert Mode' : 'Guided Mode'; if (goalModePill) goalModePill.className = enabled ? 'pill warn' : 'pill info'; pollState(); } if (expertToggle) { expertToggle.addEventListener('change', () => setExpertMode(expertToggle.checked)); } if (drawerCollapseBtn && smartDrawer) { drawerCollapseBtn.addEventListener('click', () => { smartDrawer.classList.toggle('open'); }); } const GOAL_TEMPLATES = { 'new-repo': { title: 'Create a New Software Repo', prompt: 'Scaffold a new local Git repository with AGENTS.md, llms.txt, starter queue.json, and optional GitHub remote via POST /api/projects/create.' }, 'report-room': { title: 'Create a PDF / Business Deal Report Room', prompt: 'Set up Docling + Open WebUI report room. CPU-pinned aios-docling on :5001, Open WebUI on :3000 -> /var/lib/ai-os/reports. Run workstation/ai-os-workstation-ctl.sh --dry-run.' }, 'upgrade-engine': { title: 'Upgrade AI-OS v3.0 Engine', prompt: 'Phase-2 tickets: subagent.rs multi-CaMeL Blackboard, quantum_ising.rs dSB QUBO scheduler, reactive MorphogenicShell.qml v2, .frag.qsb shader CI check.' } }; const goalGrid = document.getElementById('goal-grid'); const goalHint = document.getElementById('goal-prompt-hint'); if (goalGrid) { goalGrid.addEventListener('click', (ev) => { const card = ev.target.closest('button[data-goal]'); if (!card) return; const goal = card.dataset.goal; const tpl = GOAL_TEMPLATES[goal]; if (!tpl) return; goalGrid.querySelectorAll('.goal-card').forEach((c) => c.classList.remove('selected')); card.classList.add('selected'); if (goalHint) { goalHint.classList.remove('hidden'); goalHint.innerHTML = '<strong>' + esc(tpl.title) + '</strong><br>' + esc(tpl.prompt); } updateSmartDrawer('Goal: ' + esc(tpl.title), tpl.prompt); const cmdkInput = document.getElementById('cmdk-input'); if (cmdkInput) cmdkInput.value = tpl.prompt; }); } function updateSmartDrawer(tabTitle, explanation, nextStep) { const tabExp = document.getElementById('guide-tab-explanation'); const plainEn = document.getElementById('guide-plain-english'); const nextBtn = document.getElementById('guide-next-button'); if (tabExp) tabExp.textContent = explanation || 'Select a goal card or step to see context-aware guidance.'; if (plainEn) plainEn.textContent = 'All actions run locally with zero cloud tokens. Your data never leaves this machine.'; if (nextBtn) nextBtn.innerHTML = nextStep || '<span class="badge ok">Start here</span> Click a goal card above → then Continue to Local AI Models'; } async function loadProjects() { try { const resp = await fetch('/api/projects', { credentials: 'same-origin' }); if (!resp.ok) return; const data = await resp.json(); const projectPill = document.getElementById('project-pill'); if (projectPill && data.default) { projectPill.textContent = 'Project: ' + data.default; } } catch (e) {} } async function loadDoctor() { try { const resp = await fetch('/api/doctor', { credentials: 'same-origin' }); if (!resp.ok) return; const data = await resp.json(); const healthPill = document.getElementById('health-pill'); if (healthPill) { healthPill.textContent = data.ok ? 'Health: Healthy' : 'Health: Needs Attention'; healthPill.className = data.ok ? 'pill ok' : 'pill warn'; } const drawerExp = document.getElementById('guide-tab-explanation'); if (drawerExp && data.plain_summary) { drawerExp.textContent = data.plain_summary; } } catch (e) {} } loadProjects(); loadDoctor(); 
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
})();

