(() => {
  'use strict';

  const state = {
    overview: null,
    runs: [],
    expandedRunId: null,
    runJobs: new Map(),
    runArtifacts: new Map(),
    pulls: [],
    selectedPrNumber: null,
    prDetails: null,
    logState: {
      jobId: null,
      jobName: '',
      lines: [],
      errorCount: 0,
      warningCount: 0,
      truncated: false,
    },
    pollEnabled: true,
    pollTimer: null,
    confirmAction: null,
    workflowDraftInputs: new Map(),
    workflowDraftRefs: new Map(),
    authStatus: {
      configured: false,
      connected: false,
      auth_mode: 'public',
      callback_url: '',
      user: null,
    },
    popupRef: null,
    popupPollTimer: null,
    connecting: false,
  };

  function esc(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeUrl(raw) {
    try {
      const u = new URL(String(raw || ''));
      if (u.protocol !== 'https:') return '';
      const host = u.hostname.toLowerCase();
      if (host === 'github.com' || host.endsWith('.github.com')) return u.toString();
      return '';
    } catch {
      return '';
    }
  }

  function safeAvatarUrl(raw) {
    try {
      const u = new URL(String(raw || ''));
      if (u.protocol !== 'https:') return '';
      const host = u.hostname.toLowerCase();
      if (host.endsWith('githubusercontent.com')) return u.toString();
      return '';
    } catch {
      return '';
    }
  }

  function getCallbackUrl() {
    const serverUrl = state.authStatus?.callback_url || state.overview?.callback_url || '';
    if (serverUrl.startsWith('https://')) return serverUrl;
    return `${window.location.origin}/auth/callback`;
  }

  function fmtDur(sec) {
    if (sec === null || sec === undefined || Number.isNaN(Number(sec))) return '';
    const s = Math.max(0, Math.round(Number(sec)));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    return `${m}m ${s % 60}s`;
  }

  function fmtBytes(bytes) {
    const n = Number(bytes || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function fmtAgo(iso) {
    if (!iso) return '';
    const diff = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
    if (diff < 60) return `${diff}s ago`;
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    return `${Math.floor(diff / 86400)}d ago`;
  }

  function statusPill(status, conclusion) {
    if (status === 'completed') {
      if (conclusion === 'success') return ['Passed', 'ok'];
      if (conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'action_required') return ['Failed', 'bad'];
      if (conclusion === 'cancelled') return ['Cancelled', 'warn'];
      if (conclusion === 'skipped' || conclusion === 'neutral') return ['Skipped', ''];
      return [conclusion || 'Done', 'warn'];
    }
    if (status === 'in_progress') return ['RunningΓÇª', 'warn'];
    if (status === 'queued' || status === 'waiting') return ['Queued', 'info'];
    return [status || 'Idle', ''];
  }

  function sourcePill(label, summary) {
    const map = {
      success: 'ok',
      failure: 'bad',
      pending: 'warn',
      skipped: '',
      none: '',
    };
    const txt = summary === 'none' ? `${label}: ΓÇö` : `${label}: ${summary}`;
    return `<span class="pill ${map[summary] || ''}">${esc(txt)}</span>`;
  }

  function showToast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = String(msg || '');
    el.classList.remove('hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add('hidden'), 3600);
  }

  async function api(url, body) {
    const opts = {
      credentials: 'include',
      headers: { Accept: 'application/json' },
    };
    if (body !== undefined) {
      opts.method = 'POST';
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const resp = await fetch(url, opts);
    let data = null;
    try {
      data = await resp.json();
    } catch {
      data = { ok: false, error: `HTTP ${resp.status}` };
    }
    if (!resp.ok && data && data.ok === undefined) {
      data.ok = false;
      data.error = data.error || `HTTP ${resp.status}`;
    }
    return data;
  }

  function stopPopupPoll() {
    if (state.popupPollTimer) {
      clearInterval(state.popupPollTimer);
      state.popupPollTimer = null;
    }
  }

  function updateAuthControls() {
    const signInBtn = document.getElementById('btn-gh-signin');
    const signOutBtn = document.getElementById('btn-gh-signout');
    const userChip = document.getElementById('gh-user-chip');
    const avatarEl = document.getElementById('gh-user-avatar');
    const loginEl = document.getElementById('gh-user-login');

    const connected = Boolean(state.authStatus?.connected);
    const user = state.authStatus?.user || state.overview?.user || null;

    if (signInBtn) {
      signInBtn.classList.toggle('hidden', connected);
      signInBtn.disabled = state.connecting;
      signInBtn.textContent = state.connecting ? 'ConnectingΓÇª' : 'Sign in with GitHub';
    }
    if (signOutBtn) {
      signOutBtn.classList.toggle('hidden', !connected);
    }
    if (userChip) {
      if (connected && user && user.login) {
        userChip.classList.remove('hidden');
        if (loginEl) loginEl.textContent = `@${user.login}`;
        const safeSrc = safeAvatarUrl(user.avatar_url);
        if (avatarEl) {
          if (safeSrc) {
            avatarEl.src = safeSrc;
            avatarEl.classList.remove('hidden');
          } else {
            avatarEl.removeAttribute('src');
            avatarEl.classList.add('hidden');
          }
        }
      } else {
        userChip.classList.add('hidden');
        if (loginEl) loginEl.textContent = '';
        if (avatarEl) {
          avatarEl.removeAttribute('src');
          avatarEl.classList.add('hidden');
        }
      }
    }
  }

  async function refreshAuthStatus() {
    try {
      const st = await api('/api/auth/status');
      if (st && typeof st === 'object' && st.auth_mode) {
        state.authStatus = st;
        updateAuthControls();
      }
    } catch {
      // keep current state on transient failure
    }
  }

  async function copyCallbackUrl() {
    const cbUrl = getCallbackUrl();
    try {
      await navigator.clipboard.writeText(cbUrl);
      showToast('Copied GitHub callback URL.');
    } catch {
      showToast('Clipboard copy blocked ΓÇö copy the URL shown manually.');
    }
  }

  async function startGithubSignIn() {
    if (state.connecting) return;
    state.connecting = true;
    updateAuthControls();
    try {
      const res = await api('/api/auth/url');
      if (!res || !res.ok || !res.url) {
        state.connecting = false;
        updateAuthControls();
        showToast(res?.error || 'Add GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET in Settings ΓåÆ Secrets first.');
        const banner = document.getElementById('gh-setup-banner');
        if (banner) {
          banner.classList.remove('hidden');
          banner.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
        return;
      }

      const popup = window.open(res.url, 'oauth_popup', 'width=600,height=700');
      if (!popup) {
        state.connecting = false;
        updateAuthControls();
        showToast('Popup blocked ΓÇö please allow popups for this site and click Sign in with GitHub again.');
        return;
      }

      state.popupRef = popup;
      stopPopupPoll();
      state.popupPollTimer = setInterval(async () => {
        if (!state.popupRef || state.popupRef.closed) {
          stopPopupPoll();
          state.popupRef = null;
          state.connecting = false;
          updateAuthControls();
          await refreshAuthStatus();
          await refreshOverview();
        }
      }, 500);
    } catch (err) {
      state.connecting = false;
      updateAuthControls();
      showToast(String(err));
    }
  }

  async function signOutGithub() {
    try {
      const res = await api('/api/auth/logout', {});
      if (res?.ok) {
        state.authStatus = {
          ...state.authStatus,
          connected: false,
          auth_mode: state.authStatus?.has_pat_fallback ? 'pat' : 'public',
          user: null,
        };
        state.prDetails = null;
        state.selectedPrNumber = null;
        updateAuthControls();
        renderPrInspector();
        showToast('Signed out of GitHub.');
        await refreshAuthStatus();
        await refreshOverview();
      } else {
        showToast(res?.error || 'Could not sign out.');
      }
    } catch (err) {
      showToast(String(err));
    }
  }

  function openConfirm(title, message, onConfirm, confirmLabel = 'Confirm') {
    const modal = document.getElementById('gh-confirm-modal');
    if (!modal) return;
    document.getElementById('gh-confirm-title').textContent = title;
    document.getElementById('gh-confirm-msg').textContent = message;
    document.getElementById('btn-gh-confirm-ok').textContent = confirmLabel;
    state.confirmAction = onConfirm;
    modal.classList.remove('hidden');
  }

  function closeConfirm() {
    const modal = document.getElementById('gh-confirm-modal');
    if (modal) modal.classList.add('hidden');
    state.confirmAction = null;
  }

  function switchTab(tabName) {
    try { localStorage.setItem('ai-os-gh-tab', tabName); } catch (_) {}
    document.querySelectorAll('.gh-tab').forEach((btn) => {
      const active = btn.dataset.ghTab === tabName;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    document.querySelectorAll('.gh-tabpanel').forEach((pane) => {
      pane.classList.toggle('active', pane.id === `gh-pane-${tabName}`);
    });
    document.getElementById('gh-wf-filter-row')?.classList.toggle('hidden', tabName !== 'workflows');
  }

  function renderOutcomeStrip(runs) {
    const strip = document.getElementById('gh-outcome-strip');
    const rateEl = document.getElementById('gh-pass-rate');
    if (!strip) return;
    const list = (runs || []).slice(0, 14).reverse();
    if (!list.length) {
      strip.innerHTML = '<span class="hint">No runs yet</span>';
      if (rateEl) rateEl.textContent = 'ΓÇö';
      return;
    }
    const completed = list.filter((r) => r.status === 'completed');
    const passed = completed.filter((r) => r.conclusion === 'success').length;
    if (rateEl) {
      rateEl.textContent = completed.length ? `${Math.round((passed / completed.length) * 100)}% pass (${passed}/${completed.length})` : `${list.length} active`;
    }
    strip.innerHTML = list.map((r) => {
      const [lbl, cls] = statusPill(r.status, r.conclusion);
      return `<button type="button" class="outcome-bar ${cls}" data-gh-jump-run="${esc(r.id)}" title="${esc(r.name)} #${esc(r.run_number || r.id)} ΓÇö ${esc(lbl)} (${esc(r.head_branch)})" aria-label="${esc(r.name)} ${esc(lbl)}"></button>`;
    }).join('');
  }

  function renderHeaderAndKpis(ov) {
    const repoPill = document.getElementById('gh-repo-pill');
    const authPill = document.getElementById('gh-auth-pill');
    const ratePill = document.getElementById('gh-rate-pill');
    const meta = document.getElementById('ci-meta');
    const topPill = document.getElementById('top-ci-pill');
    const badge = document.getElementById('ci-status-badge');
    const banner = document.getElementById('gh-setup-banner');

    if (repoPill && ov.repo) repoPill.textContent = ov.repo;
    if (ov.repo) {
      const sw = document.getElementById('cmd-switch');
      if (sw) sw.textContent = `sudo bootc switch ghcr.io/${ov.repo.toLowerCase()}:canary`;
    }

    if (ov.auth_mode) {
      state.authStatus = {
        ...state.authStatus,
        configured: Boolean(ov.oauth_configured),
        connected: ov.auth_mode === 'oauth',
        auth_mode: ov.auth_mode,
        callback_url: ov.callback_url || state.authStatus.callback_url,
        user: ov.user || null,
      };
      updateAuthControls();
    }

    if (authPill) {
      if (ov.auth_mode === 'oauth') {
        const handle = ov.user?.login ? ` (@${ov.user.login})` : '';
        authPill.textContent = `Connected${handle}`;
        authPill.className = 'meta-item ok';
      } else if (ov.auth_mode === 'pat') {
        authPill.textContent = 'Connected via PAT';
        authPill.className = 'meta-item ok';
      } else {
        authPill.textContent = 'Public Read-Only';
        authPill.className = 'meta-item warn';
      }
    }

    if (ratePill) {
      const rl = ov.rate_limit || {};
      if (rl.remaining !== null && rl.limit !== null) {
        ratePill.classList.remove('hidden');
        ratePill.textContent = `Quota: ${rl.remaining}/${rl.limit}`;
        ratePill.className = rl.remaining < 20 ? 'meta-item tnum bad' : rl.remaining < 100 ? 'meta-item tnum warn' : 'meta-item tnum';
      } else {
        ratePill.classList.add('hidden');
        ratePill.textContent = '';
      }
    }

    if (banner) {
      const oauthReady = Boolean(ov.oauth_configured || state.authStatus?.configured);
      const notice = ov.runs_error || ov.pulls_error;
      if (!ov.has_token && !oauthReady) {
        const cbUrl = getCallbackUrl();
        banner.classList.remove('hidden');
        banner.innerHTML =
          '<div class="gh-setup-head"><strong>First-time GitHub Sign-In Setup</strong>' +
          '<span class="hint">One-time step (no token permissions to pick!)</span></div>' +
          '<ol class="gh-setup-steps">' +
          '<li>Open <a class="gh-link" href="https://github.com/settings/developers" target="_blank" rel="noopener noreferrer">GitHub Developer Settings Γåù</a> ΓåÆ <strong>OAuth Apps</strong> ΓåÆ <strong>New OAuth App</strong>.</li>' +
          '<li>Paste this Authorization callback URL:' +
          '<div class="gh-callback-row mt-xs"><code>' + esc(cbUrl) + '</code>' +
          '<button type="button" class="btn-soft" data-gh-copy-callback="1">Copy URL</button></div></li>' +
          '<li>Generate a client secret, then add <code>GITHUB_CLIENT_ID</code> and <code>GITHUB_CLIENT_SECRET</code> in <strong>Settings ΓåÆ Secrets</strong>.</li>' +
          '<li>Click <strong>Sign in with GitHub</strong> above to unlock workflow controls, job logs, CodeQL alerts, draft PRs, and CodeRabbit commands.</li>' +
          '</ol>' +
          (notice ? '<div class="hint mt-xs">Current status: ' + esc(notice) + '</div>' : '');
      } else if (!ov.has_token && oauthReady) {
        banner.classList.remove('hidden');
        banner.innerHTML =
          '<div class="row-between">' +
          '<div><strong>Read-only public mode:</strong> Sign in with GitHub to unlock workflow dispatch, cancel/rerun, real job logs, CodeQL alerts, draft PRs, and CodeRabbit commands.' +
          (notice ? ' <span class="hint">(' + esc(notice) + ')</span>' : '') +
          '</div>' +
          '<button type="button" class="btn-primary" data-gh-trigger-signin="1">Sign in with GitHub</button>' +
          '</div>';
      } else if (notice) {
        banner.classList.remove('hidden');
        banner.innerHTML = `<strong>GitHub notice:</strong> ${esc(notice)}`;
      } else {
        banner.classList.add('hidden');
        banner.innerHTML = '';
      }
    }

    const s = ov.summary || {};
    const setKpi = (id, v, cls) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.textContent = v === null || v === undefined ? 'ΓÇö' : String(v);
      el.style.color = cls || '';
    };
    setKpi('gh-kpi-active', s.active_runs ?? 0, (s.active_runs || 0) > 0 ? 'var(--warn)' : '');
    setKpi('gh-kpi-failed', s.failed_runs ?? 0, (s.failed_runs || 0) > 0 ? 'var(--bad)' : 'var(--ok)');
    setKpi('gh-kpi-prs', s.open_prs ?? 0, 'var(--accent)');
    setKpi(
      'gh-kpi-codeql',
      s.codeql_open_alerts === null ? 'ΓÇö' : s.codeql_open_alerts,
      s.codeql_open_alerts === null ? 'var(--muted)' : s.codeql_open_alerts > 0 ? 'var(--bad)' : 'var(--ok)'
    );
    setKpi('gh-kpi-sprints', s.sprint_branches ?? 0, 'var(--indigo)');
    renderOutcomeStrip(ov.recent_runs || []);

    const hasLiveData = Boolean(ov.has_token || (ov.recent_runs && ov.recent_runs.length > 0));
    document.getElementById('gh-metrics-bar')?.classList.toggle('hidden', !hasLiveData);
    document.getElementById('gh-auth-empty-bar')?.classList.toggle('hidden', hasLiveData);

    const latest = (ov.recent_runs || [])[0];
    if (latest) {
      const [label, cls] = statusPill(latest.status, latest.conclusion);
      if (topPill) {
        topPill.textContent = `Cloud Build: ${label}`;
        topPill.className = `meta-link ${cls}`;
      }
      if (badge) {
        badge.textContent = label;
        badge.className = `meta-item ${cls}`;
      }
      if (meta) {
        meta.textContent = `Latest: ${latest.name} (#${latest.run_number || latest.id}) on ${latest.head_branch}@${latest.head_sha} ┬╖ ${fmtAgo(latest.updated_at)}`;
      }
    } else if (ov.runs_error) {
      if (topPill) {
        topPill.textContent = 'Cloud Build: Offline';
        topPill.className = 'meta-link bad';
      }
      if (meta) meta.textContent = ov.runs_error;
    } else if (meta) {
      meta.textContent = `${ov.repo} ┬╖ No recent workflow runs found.`;
    }

    const dl = document.getElementById('gh-branch-datalist');
    if (dl) {
      dl.innerHTML = (ov.branches || []).map((b) => `<option value="${esc(b.name)}"></option>`).join('');
    }
  }

  function renderWorkflows(ov) {
    const grid = document.getElementById('gh-workflows-grid');
    if (!grid) return;
    const sprintBranches = ov.sprint_branches || [];
    const hasToken = Boolean(ov.has_token);

    grid.innerHTML = (ov.workflows || []).map((wf) => {
      const latest = wf.latest_run;
      const [stLabel, stCls] = latest ? statusPill(latest.status, latest.conclusion) : ['No runs', ''];
      const defaultRef =
        state.workflowDraftRefs.get(wf.id) ||
        (wf.requires_sprint_branch ? (sprintBranches[0] || '') : wf.default_ref || 'main');
      const isSprintValid = !wf.requires_sprint_branch || (defaultRef.startsWith('sprint/') && defaultRef.length > 7);
      const canDispatch = hasToken && isSprintValid;

      const inputsHtml = (wf.inputs || []).map((inp) => {
        const val = state.workflowDraftInputs.get(`${wf.id}:${inp.name}`) ?? inp.default ?? '';
        return `
          <label class="field-label mt-xs">
            <span>${esc(inp.label)}</span>
            <input type="text" data-wf-input="${esc(wf.id)}:${esc(inp.name)}" value="${esc(val)}" placeholder="${esc(inp.placeholder || '')}" />
          </label>`;
      }).join('');

      const guardHint = wf.requires_sprint_branch
        ? `<div class="gh-guard ${isSprintValid ? 'ok' : 'warn'}">${
            isSprintValid
              ? `Sprint guard satisfied: <code>${esc(defaultRef)}</code>`
              : 'Requires a <code>sprint/**</code> branch before dispatch'
          }</div>`
        : '';

      const latestUrl = latest ? safeUrl(latest.html_url) : '';
      const latestHtml = latest
        ? `<div class="hint mt-xs">Last: ${esc(latest.head_branch)}@${esc(latest.head_sha)} ΓÇó ${esc(fmtAgo(latest.updated_at))}${
            latestUrl ? ` ΓÇó <a class="gh-link" href="${esc(latestUrl)}" target="_blank" rel="noopener noreferrer">Open Γåù</a>` : ''
          }</div>`
        : '<div class="hint mt-xs">No runs recorded yet.</div>';

      return `
        <div class="gh-wf-card" data-wf-card="${esc(wf.id)}">
          <div class="row-between">
            <div>
              <strong>${esc(wf.short_name)}</strong>
              <div class="gh-mono-dim">${esc(wf.id)}</div>
            </div>
            <span class="pill ${stCls}">${esc(stLabel)}</span>
          </div>
          <p class="hint mt-xs">${esc(wf.description)}</p>
          <label class="field-label mt-xs">
            <span>Target Branch / Ref</span>
            <input type="text" data-wf-ref="${esc(wf.id)}" list="gh-branch-datalist" value="${esc(defaultRef)}" placeholder="${wf.requires_sprint_branch ? 'sprint/my-branch' : 'main'}" />
          </label>
          ${inputsHtml}
          ${guardHint}
          ${latestHtml}
          <div class="inline-group mt" style="margin-top:auto;padding-top:10px">
            <button type="button" class="btn-primary" data-wf-dispatch="${esc(wf.id)}" ${canDispatch ? '' : 'disabled'} title="${
              !hasToken ? 'Sign in with GitHub first' : !isSprintValid ? 'Enter a sprint/** branch first' : 'Dispatch workflow on GitHub Actions'
            }">Dispatch</button>
            <button type="button" class="btn-soft" data-wf-filter="${esc(wf.id)}">Filter Runs</button>
          </div>
        </div>`;
    }).join('');
  }

  function renderRuns() {
    const list = document.getElementById('gh-runs-list');
    const meta = document.getElementById('gh-runs-meta');
    if (!list) return;
    const hasToken = Boolean(state.overview?.has_token);

    if (meta) meta.textContent = `${state.runs.length} run(s) shown`;
    if (!state.runs.length) {
      if (!hasToken) {
        list.innerHTML = `<div class="empty-state">Sign in with GitHub to load live workflow runs.<div class="inline-group mt-xs" style="justify-content:center"><button type="button" class="btn-primary" data-gh-trigger-signin="1">Sign in with GitHub</button></div></div>`;
        list.querySelector('[data-gh-trigger-signin]')?.addEventListener('click', () => document.getElementById('btn-gh-signin')?.click());
      } else {
        list.innerHTML = `<div class="empty-state">No workflow runs match the current filter.<div class="inline-group mt-xs" style="justify-content:center"><button type="button" class="btn-soft" data-gh-trigger-refresh="1">Refresh</button></div></div>`;
        list.querySelector('[data-gh-trigger-refresh]')?.addEventListener('click', () => document.getElementById('btn-gh-refresh')?.click());
      }
      return;
    }

    list.innerHTML = state.runs.map((r) => {
      const [stLabel, stCls] = statusPill(r.status, r.conclusion);
      const isExpanded = state.expandedRunId === r.id;
      const isActive = r.status === 'in_progress' || r.status === 'queued' || r.status === 'waiting';
      const isFailed = r.status === 'completed' && (r.conclusion === 'failure' || r.conclusion === 'timed_out' || r.conclusion === 'cancelled');
      const runUrl = safeUrl(r.html_url);

      let detailHtml = '';
      if (isExpanded) {
        const jobs = state.runJobs.get(r.id);
        const artifacts = state.runArtifacts.get(r.id);
        const jobsBody = !jobs
          ? '<div class="hint">Loading jobsΓÇª</div>'
          : !jobs.length
            ? '<div class="hint">No jobs reported for this run.</div>'
            : jobs.map((j) => {
                const [jLabel, jCls] = statusPill(j.status, j.conclusion);
                const stepsHtml = (j.steps || []).map((s) => {
                  const [, sCls] = statusPill(s.status, s.conclusion);
                  const dot = s.conclusion === 'success' ? 'Γ£ô' : s.conclusion === 'failure' ? 'Γ£ò' : s.status === 'in_progress' ? 'ΓùÅ' : 'Γùï';
                  return `<div class="ci-step-row ${s.status === 'in_progress' ? 'active' : ''}"><span><span class="gh-step-dot ${sCls}">${dot}</span> ${esc(s.name)}</span><span class="tnum">${esc(fmtDur(s.duration_s))}</span></div>`;
                }).join('');
                return `
                  <div class="ci-job-card mt-xs">
                    <div class="row-between">
                      <strong>${esc(j.name)}${j.duration_s !== null ? ` <span class="hint tnum">(${esc(fmtDur(j.duration_s))})</span>` : ''}</strong>
                      <div class="inline-group">
                        <button type="button" class="btn-soft" data-gh-view-log="${esc(j.id)}" data-gh-job-name="${esc(j.name)}" ${hasToken ? '' : 'title="Sign in with GitHub to read logs"'}>View Logs</button>
                        <span class="pill ${jCls}">${esc(jLabel)}</span>
                      </div>
                    </div>
                    ${j.active_step ? `<div class="ci-active-banner"><strong>Active step:</strong> ${esc(j.active_step)}</div>` : ''}
                    <div class="mt-xs">${stepsHtml}</div>
                  </div>`;
              }).join('');

        const artBody = !artifacts
          ? ''
          : !artifacts.length
            ? '<div class="hint mt-xs">Artifacts: none uploaded.</div>'
            : `<div class="mt-xs"><div class="sub-label">Artifacts (${artifacts.length})</div><div class="inline-group">${artifacts
                .map((a) => {
                  const aUrl = safeUrl(a.download_url);
                  const lbl = `${a.name} (${fmtBytes(a.size_bytes)})${a.expired ? ' [expired]' : ''}`;
                  return aUrl && !a.expired
                    ? `<a class="pill info gh-link-pill" href="${esc(aUrl)}" target="_blank" rel="noopener noreferrer">${esc(lbl)} Γåù</a>`
                    : `<span class="pill">${esc(lbl)}</span>`;
                })
                .join('')}</div></div>`;

        detailHtml = `<div class="gh-run-detail mt">${jobsBody}${artBody}</div>`;
      }

      return `
        <div class="radar-row gh-run-row" style="flex-direction:column;align-items:stretch">
          <div class="row-between">
            <div class="radar-main">
              <div class="radar-title">
                ${esc(r.name || r.workflow_id || 'Workflow')}
                <span class="gh-mono-dim">#${esc(r.run_number || r.id)}</span>
              </div>
              <div class="radar-sub">
                <code>${esc(r.head_branch)}</code> @ <code>${esc(r.head_sha)}</code> ΓÇó ${esc(r.event || 'event')} ΓÇó ${esc(r.display_title || '')} ΓÇó ${esc(fmtAgo(r.updated_at))}
              </div>
            </div>
            <div class="inline-group">
              <span class="pill ${stCls}">${esc(stLabel)}</span>
              <button type="button" class="btn-soft" data-gh-toggle-run="${esc(r.id)}">${isExpanded ? 'Hide Jobs' : 'Jobs &amp; Artifacts'}</button>
              ${isActive ? `<button type="button" class="btn-danger" data-gh-cancel-run="${esc(r.id)}" ${hasToken ? '' : 'disabled'}>Cancel</button>` : ''}
              ${isFailed ? `<button type="button" class="btn-soft" data-gh-fail-log="${esc(r.id)}" ${hasToken ? '' : 'disabled'}>Failing Log</button>` : ''}
              ${isFailed ? `<button type="button" class="btn-soft" data-gh-rerun-failed="${esc(r.id)}" ${hasToken ? '' : 'disabled'}>Rerun Failed</button>` : ''}
              ${!isActive ? `<button type="button" class="btn-soft" data-gh-rerun="${esc(r.id)}" ${hasToken ? '' : 'disabled'}>Rerun</button>` : ''}
              ${runUrl ? `<a class="btn-soft gh-link-btn" href="${esc(runUrl)}" target="_blank" rel="noopener noreferrer">GitHub Γåù</a>` : ''}
            </div>
          </div>
          ${detailHtml}
        </div>`;
    }).join('');
  }

  function renderPulls() {
    const list = document.getElementById('gh-pulls-list');
    if (!list) return;
    if (!state.pulls.length) {
      const err = state.overview?.pulls_error;
      const hasToken = Boolean(state.overview?.has_token);
      if (!hasToken) {
        list.innerHTML = `<div class="empty-state">${esc(err || 'Sign in with GitHub to inspect open pull requests and bot reviews.')}<div class="inline-group mt-xs" style="justify-content:center"><button type="button" class="btn-primary" data-gh-trigger-signin="1">Sign in with GitHub</button></div></div>`;
        list.querySelector('[data-gh-trigger-signin]')?.addEventListener('click', () => document.getElementById('btn-gh-signin')?.click());
      } else {
        list.innerHTML = `<div class="empty-state">${esc(err || 'No open pull requests on this repository right now.')}</div>`;
      }
      return;
    }

    list.innerHTML = state.pulls.map((pr) => {
      const ss = pr.source_summaries || {};
      const selected = state.selectedPrNumber === pr.number;
      const prUrl = safeUrl(pr.html_url);
      return `
        <div class="radar-row gh-pr-row ${selected ? 'selected' : ''}" data-gh-pr-row="${esc(pr.number)}">
          <div class="radar-main">
            <div class="radar-title">
              #${esc(pr.number)} ${esc(pr.title)}
              ${pr.draft ? '<span class="pill indigo">Draft</span>' : '<span class="pill info">Ready</span>'}
            </div>
            <div class="radar-sub">
              <code>${esc(pr.head_ref)}</code> ΓåÆ <code>${esc(pr.base_ref)}</code> ΓÇó @${esc(pr.user)} ΓÇó updated ${esc(fmtAgo(pr.updated_at))}
            </div>
            <div class="inline-group mt-xs">
              ${sourcePill('CI', ss.ci || 'none')}
              ${sourcePill('CodeQL', ss.codeql || 'none')}
              ${sourcePill('CodeRabbit', ss.coderabbit || 'none')}
              ${sourcePill('DeepSource', ss.deepsource || 'none')}
            </div>
          </div>
          <div class="inline-group">
            <button type="button" class="btn-soft" data-gh-inspect-pr="${esc(pr.number)}">${selected ? 'RefreshingΓÇª' : 'Inspect &amp; Bots'}</button>
            ${prUrl ? `<a class="btn-soft gh-link-btn" href="${esc(prUrl)}" target="_blank" rel="noopener noreferrer">GitHub Γåù</a>` : ''}
          </div>
        </div>`;
    }).join('');
  }

  function renderPrInspector() {
    const box = document.getElementById('gh-pr-inspector');
    if (!box) return;
    const d = state.prDetails;
    if (!d || !d.pull) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    box.classList.remove('hidden');
    const pr = d.pull;
    const hasToken = Boolean(state.overview?.has_token);
    const grouped = d.checks?.grouped || {};

    const renderGroup = (title, items) => {
      if (!items || !items.length) {
        return `<div class="subpanel"><div class="sub-label">${esc(title)}</div><div class="hint">No checks reported.</div></div>`;
      }
      return `
        <div class="subpanel">
          <div class="sub-label">${esc(title)} (${items.length})</div>
          <div class="stack-list">
            ${items.map((it) => {
              const cls = it.state === 'success' ? 'ok' : it.state === 'failure' ? 'bad' : it.state === 'pending' ? 'warn' : '';
              const url = safeUrl(it.html_url);
              return `
                <div class="row-between" style="font-size:12px">
                  <span>${esc(it.name)}</span>
                  <span class="inline-group">
                    <span class="pill ${cls}">${esc(it.conclusion || it.status)}</span>
                    ${url ? `<a class="gh-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer">Γåù</a>` : ''}
                  </span>
                </div>`;
            }).join('')}
          </div>
        </div>`;
    };

    const botBtns = (d.bot_commands || []).map((cmd) => `
      <button type="button" class="btn-soft" data-gh-bot-cmd="${esc(cmd.key)}" data-gh-pr="${esc(pr.number)}" ${hasToken ? '' : 'disabled'} title="${esc(cmd.description)}">${esc(cmd.label)}</button>
    `).join('');

    const commentsHtml = !(d.comments || []).length && !(d.inline_comments || []).length
      ? '<div class="hint">No PR or review-bot comments yet.</div>'
      : [
          ...(d.comments || []).slice(0, 8).map((c) => `
            <div class="gh-comment ${c.is_coderabbit ? 'cr' : c.is_deepsource ? 'ds' : ''}">
              <div class="row-between">
                <strong>${esc(c.user)} ${c.is_coderabbit ? '<span class="pill info">CodeRabbit</span>' : c.is_deepsource ? '<span class="pill indigo">DeepSource</span>' : ''}</strong>
                <span class="hint">${esc(fmtAgo(c.updated_at || c.created_at))}</span>
              </div>
              <pre class="gh-comment-body mt-xs">${esc(c.body)}</pre>
            </div>`),
          ...(d.inline_comments || []).slice(0, 8).map((c) => `
            <div class="gh-comment ${c.is_coderabbit ? 'cr' : c.is_deepsource ? 'ds' : ''}">
              <div class="row-between">
                <strong>${esc(c.user)} ΓÇó <code>${esc(c.path)}${c.line ? ':' + esc(c.line) : ''}</code></strong>
                <span class="hint">${esc(fmtAgo(c.created_at))}</span>
              </div>
              <pre class="gh-comment-body mt-xs">${esc(c.body)}</pre>
            </div>`),
        ].join('');

    const botSummary = [
      ['CodeRabbit', grouped.coderabbit || []],
      ['DeepSource', grouped.deepsource || []],
      ['CodeQL', grouped.codeql || []],
    ].map(([label, items]) => {
      if (!items.length) return `<span class="meta-item">${esc(label)}: <strong>No checks</strong></span>`;
      const failed = items.filter((it) => ['failure', 'timed_out', 'action_required', 'error'].includes(String(it.conclusion || it.status || '').toLowerCase())).length;
      const passed = items.filter((it) => ['success', 'neutral', 'skipped'].includes(String(it.conclusion || '').toLowerCase())).length;
      const cls = failed > 0 ? 'bad' : passed === items.length ? 'ok' : 'info';
      const txt = failed > 0 ? `${failed} attention` : passed === items.length ? `${passed}/${items.length} pass` : `${passed}/${items.length} running`;
      return `<span class="pill ${cls}">${esc(label)}: ${esc(txt)}</span>`;
    }).join(' ');

    const prUrl = safeUrl(pr.html_url);
    box.innerHTML = `
      <div class="row-between">
        <div>
          <h3>PR #${esc(pr.number)}: ${esc(pr.title)}</h3>
          <div class="hint"><code>${esc(pr.head_ref)}</code>@${esc(pr.head_sha)} ΓåÆ <code>${esc(pr.base_ref)}</code> ΓÇó Mergeable: <strong>${esc(pr.mergeable_state)}</strong>${
            prUrl ? ` ΓÇó <a class="gh-link" href="${esc(prUrl)}" target="_blank" rel="noopener noreferrer">Open on GitHub Γåù</a>` : ''
          }</div>
        </div>
        <button type="button" class="btn-soft" id="btn-gh-close-pr-inspector">Close</button>
      </div>

      <div class="subpanel mt" id="gh-bot-summary-strip" aria-label="Bot review summary">
        <div class="sub-label">Bot Review Summary</div>
        <div class="inline-group">${botSummary}</div>
      </div>

      <div class="subpanel mt">
        <div class="sub-label">CodeRabbit Review Controls (Posts allowlisted PR comment)</div>
        <div class="inline-group">${botBtns}</div>
        ${!hasToken ? '<div class="hint mt-xs">Click <strong>Sign in with GitHub</strong> to post CodeRabbit commands.</div>' : ''}
      </div>

      <div class="gh-checks-grid mt">
        ${renderGroup('CI & Linters', grouped.ci)}
        ${renderGroup('CodeQL Security', grouped.codeql)}
        ${renderGroup('CodeRabbit', grouped.coderabbit)}
        ${renderGroup('DeepSource', grouped.deepsource)}
      </div>

      <div class="mt">
        <div class="sub-label">Recent Review &amp; Bot Comments</div>
        <div class="stack-list">${commentsHtml}</div>
      </div>`;
  }

  function renderCodeql(data) {
    const meta = document.getElementById('gh-codeql-meta');
    const chips = document.getElementById('gh-codeql-chips');
    const list = document.getElementById('gh-codeql-list');
    if (!list) return;

    if (!data || !data.ok) {
      if (meta) meta.textContent = data?.error || 'CodeQL alerts unavailable.';
      if (chips) chips.innerHTML = '';
      list.innerHTML = `<div class="empty-state">${esc(data?.error || 'Click Sign in with GitHub to inspect CodeQL alerts.')}</div>`;
      return;
    }

    const sc = data.severity_counts || {};
    if (meta) meta.textContent = `${data.total || 0} open CodeQL alert(s) on default branch.`;
    if (chips) {
      chips.innerHTML = [
        ['Critical', sc.critical || 0, 'bad'],
        ['High', sc.high || 0, 'bad'],
        ['Medium', sc.medium || 0, 'warn'],
        ['Low', sc.low || 0, 'info'],
      ].map(([lbl, n, cls]) => `<span class="pill ${n > 0 ? cls : ''}">${lbl}: ${n}</span>`).join('');
    }

    if (!(data.alerts || []).length) {
      list.innerHTML = '<div class="empty-state">Zero open CodeQL alerts reported.</div>';
      return;
    }

    list.innerHTML = data.alerts.map((a) => {
      const sevCls = a.severity === 'critical' || a.severity === 'high' ? 'bad' : a.severity === 'medium' ? 'warn' : 'info';
      const url = safeUrl(a.html_url);
      return `
        <div class="radar-row">
          <div class="radar-main">
            <div class="radar-title">#${esc(a.number)} ${esc(a.description || a.rule_id)}</div>
            <div class="radar-sub"><code>${esc(a.path)}${a.line ? ':' + esc(a.line) : ''}</code> ΓÇó ${esc(a.rule_id)} ΓÇó ${esc(a.tool)}</div>
          </div>
          <div class="inline-group">
            <span class="pill ${sevCls}">${esc(a.severity)}</span>
            ${url ? `<a class="btn-soft gh-link-btn" href="${esc(url)}" target="_blank" rel="noopener noreferrer">View Γåù</a>` : ''}
          </div>
        </div>`;
    }).join('');
  }

  function renderLogOutput() {
    const out = document.getElementById('gh-log-output');
    const meta = document.getElementById('gh-log-meta');
    const stats = document.getElementById('gh-log-stats');
    const searchVal = String(document.getElementById('gh-log-search')?.value || '').trim().toLowerCase();
    const filterVal = String(document.getElementById('gh-log-filter')?.value || 'all');
    if (!out) return;

    if (!state.logState.jobId) {
      out.textContent = 'No job log loaded yet.';
      return;
    }
    const logDet = document.getElementById('gh-log-disclosure');
    if (logDet) logDet.open = true;
    if (meta) {
      meta.textContent = `Job: ${state.logState.jobName || state.logState.jobId} (ID ${state.logState.jobId})${
        state.logState.truncated ? ' ΓÇó showing last 1,200 lines' : ''
      }`;
    }
    if (stats) {
      stats.innerHTML = `
        <span class="pill">${state.logState.lines.length} lines</span>
        <span class="pill ${state.logState.errorCount > 0 ? 'bad' : 'ok'}">Errors: ${state.logState.errorCount}</span>
        <span class="pill ${state.logState.warningCount > 0 ? 'warn' : ''}">Warnings: ${state.logState.warningCount}</span>`;
    }

    let lines = state.logState.lines;
    if (filterVal === 'errors') {
      lines = lines.filter((ln) => /\b(error|failed|fatal|panic)\b|##\[error\]/i.test(ln));
    } else if (filterVal === 'warnings') {
      lines = lines.filter((ln) => /\bwarn(ing)?\b|##\[warning\]/i.test(ln));
    }
    if (searchVal) {
      lines = lines.filter((ln) => ln.toLowerCase().includes(searchVal));
    }
    out.textContent = lines.length ? lines.join('\n') : '(No matching lines)';
  }

  async function loadReadyTickets() {
    const countEl = document.getElementById('github-ready-count');
    const list = document.getElementById('github-ready-list');
    if (!list) return;
    try {
      const data = await api('/api/github/ready');
      if (countEl) countEl.textContent = String(data.ready_for_github_count || 0);
      const ready = data.ready || [];
      if (!ready.length) {
        list.innerHTML = '<div class="hint">No local tickets ready for GitHub Actions.</div>';
        return;
      }
      list.innerHTML = ready.map((t) => `
        <div class="radar-row">
          <div class="radar-main">
            <div class="radar-title">${esc(t.id)}: ${esc(t.title)}</div>
            <div class="radar-sub">${esc(t.tier)} ΓÇó <code>${esc(t.target_file)}</code></div>
          </div>
          <span class="pill ${t.status === 'ready_for_github' ? 'ok' : t.status === 'needs_cloud_ci' ? 'warn' : 'bad'}">${esc(String(t.status || '').replace(/_/g, ' ').toUpperCase())}</span>
        </div>`).join('');
    } catch {
      // ignore transient errors
    }
  }

  async function refreshRuns() {
    const wf = String(document.getElementById('gh-filter-workflow')?.value || '');
    const branch = String(document.getElementById('gh-filter-branch')?.value || '').trim();
    const qs = new URLSearchParams({ per_page: '12' });
    if (wf) qs.set('workflow', wf);
    if (branch) qs.set('branch', branch);
    const data = await api(`/api/github/runs?${qs.toString()}`);
    if (data.ok) {
      state.runs = data.runs || [];
      renderRuns();
    } else {
      const list = document.getElementById('gh-runs-list');
      if (list) list.innerHTML = `<div class="empty-state">${esc(data.error || 'Could not load workflow runs.')}</div>`;
    }
  }

  async function refreshOverview() {
    try {
      const ov = await api('/api/github/overview');
      if (!ov.ok) {
        showToast(ov.error || 'GitHub overview unavailable.');
        return;
      }
      state.overview = ov;
      const wfFilter = document.getElementById('gh-filter-workflow')?.value || '';
      const brFilter = (document.getElementById('gh-filter-branch')?.value || '').trim();
      if (!wfFilter && !brFilter) {
        state.runs = ov.recent_runs || [];
      }
      state.pulls = ov.pulls || [];
      renderHeaderAndKpis(ov);
      renderWorkflows(ov);
      if (wfFilter || brFilter) await refreshRuns();
      else renderRuns();
      renderPulls();
      renderCodeql(ov.codeql);
    } catch (err) {
      showToast(String(err));
    }
  }

  async function loadRunDetails(runId) {
    const [jobsRes, artRes] = await Promise.all([
      api(`/api/github/runs/${runId}/jobs`),
      api(`/api/github/runs/${runId}/artifacts`),
    ]);
    state.runJobs.set(runId, jobsRes.ok ? jobsRes.jobs || [] : []);
    state.runArtifacts.set(runId, artRes.ok ? artRes.artifacts || [] : []);
    renderRuns();
  }

  async function viewJobLogs(jobId, jobName) {
    switchTab('security');
    state.logState = {
      jobId,
      jobName: jobName || '',
      lines: ['Loading real GitHub Actions job logsΓÇª'],
      errorCount: 0,
      warningCount: 0,
      truncated: false,
    };
    renderLogOutput();

    const res = await api(`/api/github/jobs/${encodeURIComponent(jobId)}/logs`);
    if (res.ok) {
      state.logState = {
        jobId,
        jobName: jobName || '',
        lines: res.lines || [],
        errorCount: res.error_count || 0,
        warningCount: res.warning_count || 0,
        truncated: Boolean(res.truncated),
      };
    } else {
      state.logState = {
        jobId,
        jobName: jobName || '',
        lines: [res.error || 'Job logs unavailable.'],
        errorCount: 0,
        warningCount: 0,
        truncated: false,
      };
      showToast(res.error || 'Could not load job logs.');
    }
    renderLogOutput();
  }

  async function inspectPull(pullNumber) {
    state.selectedPrNumber = pullNumber;
    renderPulls();
    const data = await api(`/api/github/pulls/${encodeURIComponent(pullNumber)}/details`);
    if (!data.ok) {
      showToast(data.error || 'Could not load PR details.');
      return;
    }
    state.prDetails = data;
    renderPrInspector();
    renderPulls();
  }

  function startPolling() {
    clearInterval(state.pollTimer);
    if (state.pollEnabled) {
      state.pollTimer = setInterval(() => {
        if (document.hidden) return;
        const rl = state.overview?.rate_limit;
        if (rl && Number(rl.remaining) === 0 && rl.reset && Number(rl.reset) * 1000 > Date.now()) {
          return;
        }
        refreshOverview();
      }, 60000);
    }
  }

  function bindEvents() {
    const deck = document.getElementById('github-control-deck');
    if (!deck) return;

    deck.addEventListener('click', async (ev) => {
      const jumpBar = ev.target.closest('button[data-gh-jump-run]');
      if (jumpBar) {
        switchTab('workflows');
        const runId = Number(jumpBar.dataset.ghJumpRun);
        state.expandedRunId = runId;
        renderRuns();
        await loadRunDetails(runId);
        return;
      }

      const failLogBtn = ev.target.closest('button[data-gh-fail-log]');
      if (failLogBtn) {
        const runId = Number(failLogBtn.dataset.ghFailLog);
        const jobsRes = await api(`/api/github/runs/${runId}/jobs`);
        const jobs = jobsRes.ok ? jobsRes.jobs || [] : [];
        const failedJob = jobs.find((j) => j.conclusion === 'failure' || j.conclusion === 'timed_out') || jobs[0];
        if (!failedJob) {
          showToast('No jobs found for this run.');
          return;
        }
        const filterEl = document.getElementById('gh-log-filter');
        if (filterEl) filterEl.value = 'errors';
        await viewJobLogs(failedJob.id, failedJob.name);
        return;
      }

      if (ev.target.closest('[data-gh-copy-callback]')) {
        await copyCallbackUrl();
        return;
      }

      if (ev.target.closest('[data-gh-trigger-signin]')) {
        await startGithubSignIn();
        return;
      }

      const tabBtn = ev.target.closest('.gh-tab');
      if (tabBtn) {
        switchTab(tabBtn.dataset.ghTab);
        return;
      }

      const dispatchBtn = ev.target.closest('button[data-wf-dispatch]');
      if (dispatchBtn) {
        const wfId = dispatchBtn.dataset.wfDispatch;
        const refInput = deck.querySelector(`input[data-wf-ref="${wfId}"]`);
        const ref = String(refInput?.value || '').trim();
        const inputs = {};
        deck.querySelectorAll(`input[data-wf-input^="${wfId}:"]`).forEach((inp) => {
          const [, name] = inp.dataset.wfInput.split(':');
          inputs[name] = inp.value.trim();
        });
        dispatchBtn.disabled = true;
        try {
          const res = await api('/api/github/workflows/dispatch', { workflow_id: wfId, ref, inputs });
          showToast(res.ok ? res.message || `Dispatched ${wfId}` : res.error || 'Dispatch failed.');
          if (res.ok) setTimeout(refreshOverview, 2200);
        } finally {
          dispatchBtn.disabled = false;
        }
        return;
      }

      const filterWfBtn = ev.target.closest('button[data-wf-filter]');
      if (filterWfBtn) {
        const sel = document.getElementById('gh-filter-workflow');
        if (sel) sel.value = filterWfBtn.dataset.wfFilter;
        refreshRuns();
        return;
      }

      const toggleRunBtn = ev.target.closest('button[data-gh-toggle-run]');
      if (toggleRunBtn) {
        const runId = Number(toggleRunBtn.dataset.ghToggleRun);
        if (state.expandedRunId === runId) {
          state.expandedRunId = null;
          renderRuns();
        } else {
          state.expandedRunId = runId;
          renderRuns();
          await loadRunDetails(runId);
        }
        return;
      }

      const logBtn = ev.target.closest('button[data-gh-view-log]');
      if (logBtn) {
        await viewJobLogs(logBtn.dataset.ghViewLog, logBtn.dataset.ghJobName);
        return;
      }

      const cancelBtn = ev.target.closest('button[data-gh-cancel-run]');
      if (cancelBtn) {
        const runId = Number(cancelBtn.dataset.ghCancelRun);
        openConfirm(
          'Cancel Workflow Run?',
          `Stop GitHub Actions run #${runId} immediately?`,
          async () => {
            const res = await api(`/api/github/runs/${runId}/cancel`, {});
            showToast(res.ok ? `Cancelled run #${runId}` : res.error || 'Cancel failed.');
            if (res.ok) setTimeout(refreshOverview, 1500);
          },
          'Cancel Run'
        );
        return;
      }

      const rerunFailedBtn = ev.target.closest('button[data-gh-rerun-failed]');
      if (rerunFailedBtn) {
        const runId = Number(rerunFailedBtn.dataset.ghRerunFailed);
        const res = await api(`/api/github/runs/${runId}/rerun-failed`, {});
        showToast(res.ok ? `Re-running failed jobs for #${runId}` : res.error || 'Rerun failed.');
        if (res.ok) setTimeout(refreshOverview, 1800);
        return;
      }

      const rerunBtn = ev.target.closest('button[data-gh-rerun]');
      if (rerunBtn) {
        const runId = Number(rerunBtn.dataset.ghRerun);
        const res = await api(`/api/github/runs/${runId}/rerun`, {});
        showToast(res.ok ? `Re-running workflow #${runId}` : res.error || 'Rerun failed.');
        if (res.ok) setTimeout(refreshOverview, 1800);
        return;
      }

      const inspectPrBtn = ev.target.closest('button[data-gh-inspect-pr]');
      if (inspectPrBtn) {
        await inspectPull(Number(inspectPrBtn.dataset.ghInspectPr));
        return;
      }

      const botBtn = ev.target.closest('button[data-gh-bot-cmd]');
      if (botBtn) {
        const key = botBtn.dataset.ghBotCmd;
        const prNum = Number(botBtn.dataset.ghPr);
        const cmdSpec = (state.overview?.bot_commands || []).find((c) => c.key === key);
        openConfirm(
          'Post CodeRabbit Command?',
          `Post "${cmdSpec?.command || key}" as a comment on PR #${prNum}?`,
          async () => {
            const res = await api(`/api/github/pulls/${prNum}/bot-command`, { command_key: key });
            showToast(res.ok ? `Posted ${res.command} on PR #${prNum}` : res.error || 'Command failed.');
            if (res.ok) setTimeout(() => inspectPull(prNum), 1500);
          },
          'Post Comment'
        );
        return;
      }

      if (ev.target.id === 'btn-gh-close-pr-inspector') {
        state.selectedPrNumber = null;
        state.prDetails = null;
        renderPrInspector();
        renderPulls();
      }
    });

    // Preserve user draft ref/input edits across refreshes & update sprint guard live
    deck.addEventListener('input', (ev) => {
      const refEl = ev.target.closest('input[data-wf-ref]');
      if (refEl) {
        const wfId = refEl.dataset.wfRef;
        state.workflowDraftRefs.set(wfId, refEl.value);
        if (state.overview) {
          const wf = (state.overview.workflows || []).find((w) => w.id === wfId);
          if (wf && wf.requires_sprint_branch) {
            const valid = refEl.value.trim().startsWith('sprint/') && refEl.value.trim().length > 7;
            const btn = deck.querySelector(`button[data-wf-dispatch="${wfId}"]`);
            if (btn) btn.disabled = !(state.overview.has_token && valid);
            const guard = refEl.closest('.gh-wf-card')?.querySelector('.gh-guard');
            if (guard) {
              guard.className = `gh-guard ${valid ? 'ok' : 'warn'}`;
              guard.innerHTML = valid
                ? `Sprint guard satisfied: <code>${esc(refEl.value.trim())}</code>`
                : 'Requires a <code>sprint/**</code> branch before dispatch';
            }
          }
        }
        return;
      }
      const inpEl = ev.target.closest('input[data-wf-input]');
      if (inpEl) {
        state.workflowDraftInputs.set(inpEl.dataset.wfInput, inpEl.value);
      }
    });

    document.getElementById('btn-gh-refresh')?.addEventListener('click', () => {
      refreshOverview();
      loadReadyTickets();
    });

    document.getElementById('btn-gh-poll')?.addEventListener('click', (ev) => {
      state.pollEnabled = !state.pollEnabled;
      ev.currentTarget.textContent = state.pollEnabled ? 'Auto: ON (60s)' : 'Auto: OFF';
      ev.currentTarget.setAttribute('aria-pressed', String(state.pollEnabled));
      startPolling();
    });

    document.getElementById('btn-gh-apply-filter')?.addEventListener('click', refreshRuns);
    document.getElementById('gh-filter-workflow')?.addEventListener('change', refreshRuns);
    let brDebounce = null;
    document.getElementById('gh-filter-branch')?.addEventListener('input', () => {
      clearTimeout(brDebounce);
      brDebounce = setTimeout(refreshRuns, 320);
    });

    document.getElementById('btn-gh-new-pr')?.addEventListener('click', () => {
      document.querySelector('[data-subtab-group="before"][data-subtab="ci"]')?.click();
      switchTab('prs');
      document.getElementById('gh-draft-pr-form')?.classList.remove('hidden');
      document.getElementById('gh-draft-pr-form')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
    document.getElementById('btn-gh-close-pr-form')?.addEventListener('click', () => {
      document.getElementById('gh-draft-pr-form')?.classList.add('hidden');
    });
    document.getElementById('btn-gh-autofill-pr')?.addEventListener('click', async () => {
      const titleEl = document.getElementById('gh-pr-title');
      const headEl = document.getElementById('gh-pr-head');
      const bodyEl = document.getElementById('gh-pr-body');
      const msg = document.getElementById('gh-pr-form-msg');
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      try {
        const [rd, tk] = await Promise.all([
          fetch('/api/os-readiness').then((r) => (r.ok ? r.json() : null)).catch(() => null),
          fetch('/api/state').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        ]);
        const tickets = Array.isArray(tk?.tickets) ? tk.tickets : [];
        const passed = tickets.filter((t) => t.status === 'passed').slice(-5);
        if (titleEl && !titleEl.value.trim()) {
          titleEl.value = `feat(ai-os): sprint update (${stamp})`;
        }
        if (headEl && !headEl.value.trim()) {
          headEl.value = `sprint/${stamp}-update`;
        }
        if (bodyEl) {
          const lines = [
            '## Summary',
            rd ? `- Readiness: **${rd.overall_pct}%** (Before Boot: ${rd.phases?.before_boot?.pct ?? 0}% ┬╖ After Boot: ${rd.phases?.after_boot?.pct ?? 0}%)` : '- Studio sprint update',
            rd?.separation?.clean ? '- Repo boundary: 0 Studio files in `os/Containerfile`' : '- Check `os/Containerfile` separation',
            ...(passed.length ? ['', '## Recent Passed Tickets', ...passed.map((t) => `- ${t.id}: ${t.title}`)] : []),
          ];
          bodyEl.value = lines.join('\n');
        }
        if (msg) msg.textContent = 'Pre-filled from queue & readiness scan.';
      } catch (_) {
        if (msg) msg.textContent = 'Could not load queue summary.';
      }
    });

    document.getElementById('gh-draft-pr-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const title = document.getElementById('gh-pr-title')?.value.trim() || '';
      const head = document.getElementById('gh-pr-head')?.value.trim() || '';
      const base = document.getElementById('gh-pr-base')?.value.trim() || 'main';
      const body = document.getElementById('gh-pr-body')?.value.trim() || '';
      const msg = document.getElementById('gh-pr-form-msg');
      const btn = document.getElementById('btn-gh-submit-pr');
      if (head === 'main' || head === 'master') {
        if (msg) msg.textContent = 'Head branch cannot be main or master.';
        return;
      }
      if (btn) btn.disabled = true;
      if (msg) msg.textContent = 'Creating draft PRΓÇª';
      try {
        const res = await api('/api/github/pulls', { title, head, base, body });
        if (res.ok) {
          showToast(`Created Draft PR #${res.number}`);
          ev.target.reset();
          ev.target.classList.add('hidden');
          if (msg) msg.textContent = '';
          await refreshOverview();
          await inspectPull(res.number);
        } else if (msg) {
          msg.textContent = res.error || 'Could not create PR.';
        }
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    document.getElementById('gh-log-search')?.addEventListener('input', renderLogOutput);
    document.getElementById('gh-log-filter')?.addEventListener('change', renderLogOutput);
    document.getElementById('btn-gh-log-copy')?.addEventListener('click', async () => {
      const txt = document.getElementById('gh-log-output')?.textContent || '';
      if (!txt) return;
      try {
        await navigator.clipboard.writeText(txt);
        showToast('Copied log output to clipboard.');
      } catch {
        showToast('Clipboard copy blocked by browser.');
      }
    });

    document.getElementById('btn-gh-signin')?.addEventListener('click', startGithubSignIn);
    document.getElementById('btn-gh-signout')?.addEventListener('click', signOutGithub);

    document.getElementById('btn-gh-confirm-cancel')?.addEventListener('click', closeConfirm);
    document.getElementById('btn-gh-confirm-ok')?.addEventListener('click', async () => {
      const fn = state.confirmAction;
      closeConfirm();
      if (typeof fn === 'function') await fn();
    });

    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && state.confirmAction) {
        closeConfirm();
      }
    });

    window.addEventListener('message', async (event) => {
      if (event.origin !== window.location.origin) return;
      if (!state.popupRef || event.source !== state.popupRef) return;
      const data = event.data;
      if (!data || typeof data !== 'object') return;

      if (data.type === 'OAUTH_AUTH_SUCCESS') {
        stopPopupPoll();
        state.popupRef = null;
        state.connecting = false;
        updateAuthControls();
        showToast('GitHub account connected.');
        await refreshAuthStatus();
        await refreshOverview();
      } else if (data.type === 'OAUTH_AUTH_ERROR') {
        stopPopupPoll();
        state.popupRef = null;
        state.connecting = false;
        updateAuthControls();
        showToast(data.error || 'GitHub sign-in failed.');
      }
    });
  }

  window.__aiOsGithubPanel = {
    refreshAuthStatus,
    refreshOverview,
    refreshRuns,
    loadReadyTickets,
    startPolling,
  };

  bindEvents();
  try {
    const savedTab = localStorage.getItem('ai-os-gh-tab');
    if (savedTab && ['workflows', 'prs', 'security'].includes(savedTab)) switchTab(savedTab);
  } catch (_) {}
  refreshAuthStatus();
  refreshOverview();
  loadReadyTickets();
  startPolling();
})();
