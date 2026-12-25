import { Buffer } from 'node:buffer';
import {
  getRedirectUri,
  getSessionFromRequest,
  isAllowedRequestOrigin,
  isOAuthConfigured,
} from './github-oauth.js';

const DEFAULT_REPO = 'BusinessBrokerage/ai-os-next';
const SAFE_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const SAFE_TAG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const POSITIVE_INT_RE = /^[1-9]\d{0,15}$/;
const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;

export const WORKFLOW_CATALOG = [
  {
    id: 'ci-candidate.yml',
    name: 'AI-OS Isolated Candidate OCI Build',
    short_name: 'Candidate OCI',
    description: 'Linux baremetal cargo check/test, preboot fixture gates, and non-pushing candidate container build.',
    requires_sprint_branch: true,
    default_ref: 'sprint/',
    inputs: [],
  },
  {
    id: 'ci-bootc.yml',
    name: 'AI-OS Zero-Token CI & bootc Build',
    short_name: 'CI & bootc',
    description: 'Engine & benchmark gate tests, signed OCI build to GHCR, container smoke test, and ISO check.',
    requires_sprint_branch: false,
    default_ref: 'main',
    inputs: [],
  },
  {
    id: 'build-iso.yml',
    name: 'AI-OS Bootable ISO Builder',
    short_name: 'USB ISO Builder',
    description: 'Converts a GHCR AI-OS image tag into a direct-boot raw.xz USB image with SHA256 checksum.',
    requires_sprint_branch: false,
    default_ref: 'main',
    inputs: [
      {
        name: 'image_tag',
        label: 'GHCR Image Tag',
        default: 'canary',
        placeholder: 'canary',
      },
    ],
  },
  {
    id: 'code-quality.yml',
    name: 'Whole-Project Code Quality & Security',
    short_name: 'Quality & CodeQL',
    description: 'Clippy, Ruff, ShellCheck, and CodeQL semantic analysis (rust, python, javascript-typescript, actions).',
    requires_sprint_branch: false,
    default_ref: 'main',
    inputs: [],
  },
];

export const BOT_COMMANDS = {
  review: {
    label: 'Trigger Review',
    command: '@coderabbitai review',
    description: 'Ask CodeRabbit to run an incremental review on the latest commits.',
  },
  full_review: {
    label: 'Full Review',
    command: '@coderabbitai full review',
    description: 'Ask CodeRabbit to re-review the entire pull request from scratch.',
  },
  summary: {
    label: 'Refresh Summary',
    command: '@coderabbitai summary',
    description: 'Regenerate the PR walkthrough and change summary.',
  },
  pause: {
    label: 'Pause Auto-Review',
    command: '@coderabbitai pause',
    description: 'Temporarily pause automatic CodeRabbit reviews on this PR.',
  },
  resume: {
    label: 'Resume Auto-Review',
    command: '@coderabbitai resume',
    description: 'Resume automatic CodeRabbit reviews on this PR.',
  },
  resolve: {
    label: 'Resolve Comments',
    command: '@coderabbitai resolve',
    description: 'Mark addressed CodeRabbit review threads as resolved.',
  },
};

function getRepoSlug() {
  const configured = String(process.env.GITHUB_REPO || DEFAULT_REPO).trim();
  return SAFE_REPO_RE.test(configured) ? configured : DEFAULT_REPO;
}

function getToken() {
  const token = String(process.env.GITHUB_TOKEN || '').trim();
  return token || '';
}

function isValidRef(ref) {
  const s = String(ref || '').trim();
  if (!SAFE_REF_RE.test(s)) return false;
  if (s.includes('..') || s.includes('//') || s.endsWith('/') || s.endsWith('.lock') || s.endsWith('.')) {
    return false;
  }
  return true;
}

function parsePositiveInt(val) {
  const s = String(val ?? '').trim();
  if (!POSITIVE_INT_RE.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function safeGithubUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'https:') return '';
    const host = u.hostname.toLowerCase();
    if (host === 'github.com' || host.endsWith('.github.com')) return u.toString();
    return '';
  } catch {
    return '';
  }
}

function isAllowedLogRedirect(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return (
      host === 'github.com' ||
      host.endsWith('.githubusercontent.com') ||
      host.endsWith('.blob.core.windows.net') ||
      host.endsWith('.actions.githubusercontent.com')
    );
  } catch {
    return false;
  }
}

function resolveAuthContext(req) {
  const sess = req ? getSessionFromRequest(req) : null;
  if (sess && sess.accessToken) {
    return {
      token: sess.accessToken,
      mode: 'oauth',
      scope: `oauth:${sess.cacheKey}`,
      user: { login: sess.login, avatar_url: sess.avatarUrl },
      hasCookieAuth: true,
    };
  }
  const pat = getToken();
  if (pat) {
    return {
      token: pat,
      mode: 'pat',
      scope: 'pat',
      user: null,
      hasCookieAuth: false,
    };
  }
  return {
    token: '',
    mode: 'public',
    scope: 'public',
    user: null,
    hasCookieAuth: false,
  };
}

function checkMutationOrigin(req, res, next) {
  const auth = resolveAuthContext(req);
  if (auth.hasCookieAuth) {
    if (!isAllowedRequestOrigin(req.headers.origin)) {
      return res.status(403).json({
        ok: false,
        error: 'Forbidden origin for authenticated session request.',
      });
    }
    return next();
  }
  const origin = req.headers.origin;
  if (!origin) return next();
  try {
    const originHost = new URL(origin).host.toLowerCase();
    const fwdHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim().toLowerCase();
    const reqHost = String(req.headers.host || '').trim().toLowerCase();
    if ((fwdHost && originHost === fwdHost) || (reqHost && originHost === reqHost)) {
      return next();
    }
    return res.status(403).json({
      ok: false,
      error: 'Cross-origin write request blocked.',
    });
  } catch {
    return res.status(403).json({ ok: false, error: 'Invalid Origin header.' });
  }
}

function classifyCheckSource(item) {
  const hay = `${item.name || ''} ${item.app_slug || ''} ${item.context || ''} ${item.description || ''}`.toLowerCase();
  if (hay.includes('coderabbit') || hay.includes('code rabbit')) return 'coderabbit';
  if (hay.includes('deepsource')) return 'deepsource';
  if (hay.includes('codeql') || hay.includes('code scanning') || hay.includes('code-scanning')) return 'codeql';
  if (
    hay.includes('clippy') ||
    hay.includes('ruff') ||
    hay.includes('shellcheck') ||
    hay.includes('bootc') ||
    hay.includes('candidate') ||
    hay.includes('build') ||
    hay.includes('test') ||
    hay.includes('iso') ||
    hay.includes('github-actions') ||
    hay.includes('ci')
  ) {
    return 'ci';
  }
  return 'other';
}

function normalizeCheckState(status, conclusion) {
  const c = String(conclusion || '').toLowerCase();
  const s = String(status || '').toLowerCase();
  if (['success', 'neutral', 'skipped'].includes(c)) return c === 'skipped' ? 'skipped' : 'success';
  if (['failure', 'timed_out', 'action_required', 'startup_failure', 'cancelled'].includes(c)) return 'failure';
  if (s === 'in_progress' || s === 'queued' || s === 'waiting' || s === 'pending') return 'pending';
  if (s === 'error' || s === 'failure') return 'failure';
  if (s === 'success') return 'success';
  return 'pending';
}

function mapGithubError(status, fallbackMsg, scopeHint) {
  if (status === 401) {
    return 'GitHub rejected your session (401 Unauthorized). Click Sign in with GitHub to reconnect.';
  }
  if (status === 403) {
    if (String(fallbackMsg || '').toLowerCase().includes('rate limit')) {
      return 'GitHub API rate limit reached. Click Sign in with GitHub for 5,000 requests/hour.';
    }
    return `GitHub denied access (403 Forbidden). Ensure your signed-in account has ${scopeHint || 'the required repository permission'}.`;
  }
  if (status === 404) {
    return `Not found or inaccessible (404). Verify repository access and sign in with GitHub.`;
  }
  if (status === 422) {
    return `GitHub rejected the request (422): ${fallbackMsg || 'check branch name or workflow inputs.'}`;
  }
  return fallbackMsg || `GitHub API HTTP ${status}`;
}

export function createGithubControl() {
  const cache = new Map();
  let rateLimit = {
    remaining: null,
    limit: null,
    reset_at: null,
    updated_at: 0,
  };
  const capabilities = {
    actions_read: null,
    contents_read: null,
    pulls_read: null,
    checks_read: null,
    security_events_read: null,
    actions_write_hint: 'Requires Actions: Read & write',
    pulls_write_hint: 'Requires Pull requests: Read & write',
  };
  let lastSummary = {
    ok: false,
    repo: getRepoSlug(),
    auth_mode: getToken() ? 'pat' : 'public',
    latest_conclusion: 'unknown',
    latest_status: 'unknown',
    open_prs: 0,
    codeql_open_alerts: null,
    failed_runs: 0,
  };

  function getCached(key, ttlMs) {
    const entry = cache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.ts > ttlMs) {
      cache.delete(key);
      return null;
    }
    return entry.value;
  }

  function setCached(key, value) {
    cache.set(key, { ts: Date.now(), value });
    return value;
  }

  function invalidatePrefixes(...prefixes) {
    for (const key of [...cache.keys()]) {
      if (prefixes.some((p) => key.startsWith(p))) cache.delete(key);
    }
  }

  function recordRateLimit(headers) {
    const rem = headers.get('x-ratelimit-remaining');
    const lim = headers.get('x-ratelimit-limit');
    const reset = headers.get('x-ratelimit-reset');
    if (rem !== null && lim !== null) {
      rateLimit = {
        remaining: Number(rem),
        limit: Number(lim),
        reset_at: reset ? new Date(Number(reset) * 1000).toISOString() : null,
        updated_at: Date.now(),
      };
    }
  }

  async function ghRequest(apiPath, options = {}) {
    const auth = options.auth || resolveAuthContext(null);
    const token = auth.token;
    const repo = getRepoSlug();
    const url = new URL(`https://api.github.com/repos/${repo}${apiPath}`);
    if (url.hostname !== 'api.github.com' || url.protocol !== 'https:') {
      throw new Error('Blocked non-GitHub API URL');
    }

    const headers = {
      Accept: options.accept || 'application/vnd.github+json',
      'User-Agent': 'ai-os-studio/2.4',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';

    const resp = await fetch(url.toString(), {
      method: options.method || 'GET',
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      redirect: options.redirect || 'follow',
      signal: AbortSignal.timeout(options.timeoutMs || 10000),
    });

    recordRateLimit(resp.headers);

    if (options.rawResponse) {
      return resp;
    }

    const text = await resp.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }

    if (!resp.ok) {
      const apiMsg = json?.message || text.slice(0, 220) || `HTTP ${resp.status}`;
      const err = new Error(mapGithubError(resp.status, apiMsg, options.scopeHint));
      err.status = resp.status;
      err.rawMessage = apiMsg;
      throw err;
    }

    return { status: resp.status, data: json, headers: resp.headers };
  }

  function mapRun(r) {
    const workflowFile = String(r.path || '').split('/').pop() || '';
    return {
      id: r.id,
      run_number: r.run_number,
      name: r.name,
      workflow_id: workflowFile,
      display_title: r.display_title || r.name,
      head_branch: r.head_branch,
      head_sha: String(r.head_sha || '').slice(0, 7),
      full_sha: String(r.head_sha || ''),
      event: r.event,
      actor: r.actor?.login || '',
      status: r.status,
      conclusion: r.conclusion,
      created_at: r.created_at,
      updated_at: r.updated_at,
      run_started_at: r.run_started_at || r.created_at,
      html_url: safeGithubUrl(r.html_url),
    };
  }

  function mapJob(j) {
    const steps = (j.steps || []).map((s) => ({
      number: s.number,
      name: s.name,
      status: s.status,
      conclusion: s.conclusion,
      started_at: s.started_at,
      completed_at: s.completed_at,
      duration_s:
        s.started_at && s.completed_at
          ? Math.max(0, Math.round((new Date(s.completed_at) - new Date(s.started_at)) / 1000))
          : null,
    }));
    const activeStep = steps.find((s) => s.status === 'in_progress')?.name || null;
    return {
      id: j.id,
      run_id: j.run_id,
      name: j.name,
      status: j.status,
      conclusion: j.conclusion,
      started_at: j.started_at,
      completed_at: j.completed_at,
      duration_s:
        j.started_at && j.completed_at
          ? Math.max(0, Math.round((new Date(j.completed_at) - new Date(j.started_at)) / 1000))
          : null,
      active_step: activeStep,
      html_url: safeGithubUrl(j.html_url),
      steps,
    };
  }

  async function fetchRuns(auth, { workflow = '', branch = '', perPage = 12 } = {}) {
    const limit = Math.max(1, Math.min(30, Number(perPage) || 12));
    const safeWf = workflow && WORKFLOW_CATALOG.some((w) => w.id === workflow) ? workflow : '';
    const safeBranch = branch && isValidRef(branch) ? branch : '';
    const cacheKey = `${auth.scope}:runs:${safeWf}:${safeBranch}:${limit}`;
    const cached = getCached(cacheKey, 25000);
    if (cached) return cached;

    const params = new URLSearchParams({ per_page: String(limit) });
    if (safeBranch) params.set('branch', safeBranch);
    const apiPath = safeWf
      ? `/actions/workflows/${encodeURIComponent(safeWf)}/runs?${params.toString()}`
      : `/actions/runs?${params.toString()}`;

    const { data } = await ghRequest(apiPath, { auth, scopeHint: 'Actions: Read' });
    capabilities.actions_read = true;
    const runs = (data?.workflow_runs || []).map(mapRun);
    return setCached(cacheKey, { ok: true, repo: getRepoSlug(), runs, total_count: Number(data?.total_count || runs.length) });
  }

  async function fetchRunJobs(auth, runId) {
    const id = parsePositiveInt(runId);
    if (!id) throw Object.assign(new Error('Invalid run ID.'), { status: 400 });
    const cacheKey = `${auth.scope}:jobs:${id}`;
    const cached = getCached(cacheKey, 20000);
    if (cached) return cached;

    const { data } = await ghRequest(`/actions/runs/${id}/jobs?per_page=30`, { auth, scopeHint: 'Actions: Read' });
    capabilities.actions_read = true;
    const jobs = (data?.jobs || []).map(mapJob);
    return setCached(cacheKey, { ok: true, run_id: id, jobs });
  }

  async function fetchRunArtifacts(auth, runId) {
    const id = parsePositiveInt(runId);
    if (!id) throw Object.assign(new Error('Invalid run ID.'), { status: 400 });
    const cacheKey = `${auth.scope}:artifacts:${id}`;
    const cached = getCached(cacheKey, 45000);
    if (cached) return cached;

    const { data } = await ghRequest(`/actions/runs/${id}/artifacts?per_page=20`, { auth, scopeHint: 'Actions: Read' });
    const artifacts = (data?.artifacts || []).map((a) => ({
      id: a.id,
      name: a.name,
      size_bytes: Number(a.size_in_bytes || 0),
      expired: Boolean(a.expired),
      created_at: a.created_at,
      expires_at: a.expires_at,
      download_url: safeGithubUrl(
        `https://github.com/${getRepoSlug()}/actions/runs/${id}/artifacts/${a.id}`
      ),
    }));
    return setCached(cacheKey, { ok: true, run_id: id, artifacts });
  }

  async function fetchJobLogs(auth, jobId) {
    const id = parsePositiveInt(jobId);
    if (!id) {
      return { ok: false, status: 400, error: 'Invalid job ID.', lines: [] };
    }
    if (!auth.token) {
      return {
        ok: false,
        status: 401,
        requires_auth: true,
        error: 'Click Sign in with GitHub to read real Actions job logs.',
        lines: [],
      };
    }
    const cacheKey = `${auth.scope}:logs:${id}`;
    const cached = getCached(cacheKey, 45000);
    if (cached) return cached;

    try {
      const resp = await ghRequest(`/actions/jobs/${id}/logs`, {
        auth,
        rawResponse: true,
        redirect: 'manual',
        scopeHint: 'Actions: Read',
        timeoutMs: 12000,
      });

      let logText = '';
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get('location') || '';
        if (!isAllowedLogRedirect(loc)) {
          return { ok: false, status: 502, error: 'Blocked unexpected log redirect host.', lines: [] };
        }
        // Intentionally do NOT send GitHub Authorization header to signed storage redirect URL.
        const logResp = await fetch(loc, {
          signal: AbortSignal.timeout(15000),
          headers: { 'User-Agent': 'ai-os-studio/2.4' },
        });
        if (!logResp.ok) {
          return { ok: false, status: logResp.status, error: `Log storage returned HTTP ${logResp.status}.`, lines: [] };
        }
        const buf = await logResp.arrayBuffer();
        if (buf.byteLength > 2 * 1024 * 1024) {
          const slice = Buffer.from(buf, Math.max(0, buf.byteLength - 512 * 1024));
          logText = slice.toString('utf8');
        } else {
          logText = Buffer.from(buf).toString('utf8');
        }
      } else if (resp.ok) {
        logText = await resp.text();
      } else {
        const bodyTxt = (await resp.text()).slice(0, 220);
        return {
          ok: false,
          status: resp.status,
          error: mapGithubError(resp.status, bodyTxt, 'Actions: Read'),
          lines: [],
        };
      }

      const cleaned = logText.replace(ANSI_RE, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const allLines = cleaned.split('\n');
      const truncated = allLines.length > 1200;
      const lines = truncated ? allLines.slice(-1200) : allLines;
      const errorCount = lines.filter((ln) => /\b(error|failed|fatal|panic)\b|##\[error\]/i.test(ln)).length;
      const warningCount = lines.filter((ln) => /\bwarn(ing)?\b|##\[warning\]/i.test(ln)).length;

      return setCached(cacheKey, {
        ok: true,
        job_id: id,
        total_lines: allLines.length,
        truncated,
        error_count: errorCount,
        warning_count: warningCount,
        lines,
      });
    } catch (err) {
      return { ok: false, status: err.status || 502, error: String(err.message || err), lines: [] };
    }
  }

  async function fetchBranches(auth) {
    const cacheKey = `${auth.scope}:branches`;
    const cached = getCached(cacheKey, 60000);
    if (cached) return cached;

    const { data } = await ghRequest('/branches?per_page=100', { auth, scopeHint: 'Contents: Read' });
    capabilities.contents_read = true;
    const branches = (data || [])
      .map((b) => ({
        name: b.name,
        sha: String(b.commit?.sha || '').slice(0, 7),
        protected: Boolean(b.protected),
        is_sprint: String(b.name || '').startsWith('sprint/'),
      }))
      .sort((a, b) => {
        if (a.name === 'main') return -1;
        if (b.name === 'main') return 1;
        if (a.is_sprint !== b.is_sprint) return a.is_sprint ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    return setCached(cacheKey, { ok: true, repo: getRepoSlug(), branches });
  }

  async function fetchCommitChecks(auth, ref) {
    const safeRef = String(ref || '').trim();
    if (!safeRef || (!/^[0-9a-f]{7,40}$/i.test(safeRef) && !isValidRef(safeRef))) {
      return { grouped: emptyGroupedChecks(), items: [], error: 'Invalid commit ref.' };
    }
    const cacheKey = `${auth.scope}:checks:${safeRef}`;
    const cached = getCached(cacheKey, 30000);
    if (cached) return cached;

    const items = [];
    const errors = [];

    try {
      const { data } = await ghRequest(`/commits/${encodeURIComponent(safeRef)}/check-runs?per_page=50`, {
        auth,
        scopeHint: 'Checks: Read',
      });
      capabilities.checks_read = true;
      for (const cr of data?.check_runs || []) {
        const entry = {
          id: cr.id,
          kind: 'check_run',
          name: cr.name,
          app_slug: cr.app?.slug || '',
          status: cr.status,
          conclusion: cr.conclusion,
          state: normalizeCheckState(cr.status, cr.conclusion),
          summary: String(cr.output?.summary || cr.output?.title || '').slice(0, 320),
          completed_at: cr.completed_at,
          html_url: safeGithubUrl(cr.html_url || cr.details_url),
        };
        entry.source = classifyCheckSource(entry);
        items.push(entry);
      }
    } catch (err) {
      if (err.status === 403 || err.status === 404) capabilities.checks_read = false;
      errors.push(String(err.message || err));
    }

    try {
      const { data } = await ghRequest(`/commits/${encodeURIComponent(safeRef)}/status`, {
        auth,
        scopeHint: 'Commit statuses: Read',
      });
      for (const st of data?.statuses || []) {
        const entry = {
          id: st.id,
          kind: 'status',
          name: st.context,
          context: st.context,
          app_slug: '',
          status: st.state === 'pending' ? 'in_progress' : 'completed',
          conclusion: st.state === 'success' ? 'success' : st.state === 'pending' ? null : 'failure',
          state: normalizeCheckState(st.state, st.state === 'success' ? 'success' : st.state === 'pending' ? '' : 'failure'),
          summary: String(st.description || '').slice(0, 240),
          completed_at: st.updated_at,
          html_url: safeGithubUrl(st.target_url),
        };
        entry.source = classifyCheckSource(entry);
        items.push(entry);
      }
    } catch (err) {
      errors.push(String(err.message || err));
    }

    const grouped = emptyGroupedChecks();
    for (const item of items) {
      grouped[item.source].push(item);
    }

    const sourceSummaries = {};
    for (const [k, arr] of Object.entries(grouped)) {
      if (!arr.length) {
        sourceSummaries[k] = 'none';
      } else if (arr.some((x) => x.state === 'failure')) {
        sourceSummaries[k] = 'failure';
      } else if (arr.some((x) => x.state === 'pending')) {
        sourceSummaries[k] = 'pending';
      } else if (arr.every((x) => x.state === 'skipped')) {
        sourceSummaries[k] = 'skipped';
      } else {
        sourceSummaries[k] = 'success';
      }
    }

    return setCached(cacheKey, {
      grouped,
      source_summaries: sourceSummaries,
      items,
      error: errors.length && !items.length ? errors[0] : '',
    });
  }

  function emptyGroupedChecks() {
    return { ci: [], codeql: [], coderabbit: [], deepsource: [], other: [] };
  }

  async function fetchPulls(auth) {
    const cacheKey = `${auth.scope}:pulls:open`;
    const cached = getCached(cacheKey, 35000);
    if (cached) return cached;

    const { data } = await ghRequest('/pulls?state=open&per_page=15&sort=updated&direction=desc', {
      auth,
      scopeHint: 'Pull requests: Read',
    });
    capabilities.pulls_read = true;

    const pulls = await Promise.all(
      (data || []).map(async (pr) => {
        const checks = await fetchCommitChecks(auth, pr.head?.sha || '');
        return {
          number: pr.number,
          title: pr.title,
          draft: Boolean(pr.draft),
          state: pr.state,
          user: pr.user?.login || '',
          head_ref: pr.head?.ref || '',
          head_sha: String(pr.head?.sha || '').slice(0, 7),
          full_sha: pr.head?.sha || '',
          base_ref: pr.base?.ref || '',
          updated_at: pr.updated_at,
          created_at: pr.created_at,
          html_url: safeGithubUrl(pr.html_url),
          source_summaries: checks.source_summaries,
          checks_total: checks.items.length,
        };
      })
    );

    lastSummary.open_prs = pulls.length;
    return setCached(cacheKey, { ok: true, repo: getRepoSlug(), pulls });
  }

  async function fetchPullDetails(auth, pullNumber) {
    const num = parsePositiveInt(pullNumber);
    if (!num) throw Object.assign(new Error('Invalid pull request number.'), { status: 400 });
    const cacheKey = `${auth.scope}:pull:${num}`;
    const cached = getCached(cacheKey, 25000);
    if (cached) return cached;

    const { data: pr } = await ghRequest(`/pulls/${num}`, { auth, scopeHint: 'Pull requests: Read' });
    capabilities.pulls_read = true;

    const [checks, reviewsRes, issueCommentsRes, reviewCommentsRes] = await Promise.all([
      fetchCommitChecks(auth, pr.head?.sha || ''),
      ghRequest(`/pulls/${num}/reviews?per_page=20`, { auth, scopeHint: 'Pull requests: Read' }).catch(() => ({ data: [] })),
      ghRequest(`/issues/${num}/comments?per_page=30`, { auth, scopeHint: 'Pull requests: Read' }).catch(() => ({ data: [] })),
      ghRequest(`/pulls/${num}/comments?per_page=30`, { auth, scopeHint: 'Pull requests: Read' }).catch(() => ({ data: [] })),
    ]);

    const botComments = (issueCommentsRes.data || []).map((c) => {
      const login = String(c.user?.login || '').toLowerCase();
      return {
        id: c.id,
        user: c.user?.login || '',
        is_coderabbit: login.includes('coderabbit'),
        is_deepsource: login.includes('deepsource'),
        body: String(c.body || '').slice(0, 2000),
        created_at: c.created_at,
        updated_at: c.updated_at,
        html_url: safeGithubUrl(c.html_url),
      };
    });

    const inlineComments = (reviewCommentsRes.data || []).map((c) => {
      const login = String(c.user?.login || '').toLowerCase();
      return {
        id: c.id,
        user: c.user?.login || '',
        is_coderabbit: login.includes('coderabbit'),
        is_deepsource: login.includes('deepsource'),
        path: c.path || '',
        line: c.line || c.original_line || null,
        body: String(c.body || '').slice(0, 1200),
        created_at: c.created_at,
        html_url: safeGithubUrl(c.html_url),
      };
    });

    const reviews = (reviewsRes.data || []).map((r) => ({
      id: r.id,
      user: r.user?.login || '',
      state: r.state,
      body: String(r.body || '').slice(0, 1200),
      submitted_at: r.submitted_at,
      html_url: safeGithubUrl(r.html_url),
    }));

    return setCached(cacheKey, {
      ok: true,
      repo: getRepoSlug(),
      pull: {
        number: pr.number,
        title: pr.title,
        body: String(pr.body || '').slice(0, 2500),
        draft: Boolean(pr.draft),
        state: pr.state,
        mergeable_state: pr.mergeable_state || 'unknown',
        user: pr.user?.login || '',
        head_ref: pr.head?.ref || '',
        head_sha: String(pr.head?.sha || '').slice(0, 7),
        base_ref: pr.base?.ref || '',
        html_url: safeGithubUrl(pr.html_url),
        updated_at: pr.updated_at,
      },
      checks,
      reviews,
      comments: botComments.reverse(),
      inline_comments: inlineComments.reverse(),
      bot_commands: Object.entries(BOT_COMMANDS).map(([key, v]) => ({ key, ...v })),
    });
  }

  async function fetchCodeqlAlerts(auth) {
    const cacheKey = `${auth.scope}:codeql:open`;
    const cached = getCached(cacheKey, 60000);
    if (cached) return cached;

    if (!auth.token) {
      return {
        ok: false,
        requires_auth: true,
        error: 'Click Sign in with GitHub to inspect CodeQL alerts.',
        alerts: [],
        severity_counts: { critical: 0, high: 0, medium: 0, low: 0, other: 0 },
      };
    }

    try {
      const { data } = await ghRequest('/code-scanning/alerts?state=open&per_page=30', {
        auth,
        scopeHint: 'Code scanning alerts: Read',
      });
      capabilities.security_events_read = true;
      const counts = { critical: 0, high: 0, medium: 0, low: 0, other: 0 };
      const alerts = (data || []).map((a) => {
        const sev = String(a.rule?.security_severity_level || a.rule?.severity || 'other').toLowerCase();
        if (sev in counts) counts[sev] += 1;
        else counts.other += 1;
        return {
          number: a.number,
          state: a.state,
          rule_id: a.rule?.id || '',
          description: a.rule?.description || a.most_recent_instance?.message?.text || '',
          severity: sev,
          tool: a.tool?.name || 'CodeQL',
          path: a.most_recent_instance?.location?.path || '',
          line: a.most_recent_instance?.location?.start_line || null,
          created_at: a.created_at,
          html_url: safeGithubUrl(a.html_url),
        };
      });
      lastSummary.codeql_open_alerts = alerts.length;
      return setCached(cacheKey, { ok: true, alerts, total: alerts.length, severity_counts: counts });
    } catch (err) {
      if (err.status === 403 || err.status === 404) capabilities.security_events_read = false;
      return {
        ok: false,
        status: err.status || 500,
        error: String(err.message || err),
        alerts: [],
        severity_counts: { critical: 0, high: 0, medium: 0, low: 0, other: 0 },
      };
    }
  }

  async function dispatchWorkflow(auth, { workflowId, ref, inputs }) {
    if (!auth.token) {
      throw Object.assign(
        new Error('Click Sign in with GitHub to dispatch workflows.'),
        { status: 401 }
      );
    }
    const wf = WORKFLOW_CATALOG.find((w) => w.id === workflowId);
    if (!wf) {
      throw Object.assign(new Error(`Unsupported workflow: ${workflowId}`), { status: 400 });
    }
    const safeRef = String(ref || '').trim();
    if (!isValidRef(safeRef)) {
      throw Object.assign(new Error('Invalid branch or tag reference.'), { status: 400 });
    }
    if (wf.requires_sprint_branch && (!safeRef.startsWith('sprint/') || safeRef.length <= 'sprint/'.length)) {
      throw Object.assign(
        new Error('Candidate OCI builds require a sprint/** branch (for example: sprint/20261225-smoke).'),
        { status: 400 }
      );
    }

    const cleanInputs = {};
    if (wf.id === 'build-iso.yml') {
      const tag = String(inputs?.image_tag || 'canary').trim();
      if (!SAFE_TAG_RE.test(tag)) {
        throw Object.assign(new Error('Invalid image_tag (use letters, numbers, ., _, or -).'), { status: 400 });
      }
      cleanInputs.image_tag = tag;
    }

    await ghRequest(`/actions/workflows/${encodeURIComponent(wf.id)}/dispatches`, {
      auth,
      method: 'POST',
      body: { ref: safeRef, inputs: cleanInputs },
      scopeHint: 'Actions: Read and write',
    });

    invalidatePrefixes(`${auth.scope}:runs:`, `${auth.scope}:ci-status`, `${auth.scope}:overview`);
    return {
      ok: true,
      workflow_id: wf.id,
      workflow_name: wf.name,
      ref: safeRef,
      inputs: cleanInputs,
      message: `Dispatched ${wf.short_name} on ${safeRef}.`,
    };
  }

  async function mutateRun(auth, runId, action) {
    if (!auth.token) {
      throw Object.assign(
        new Error('Click Sign in with GitHub to control workflow runs.'),
        { status: 401 }
      );
    }
    const id = parsePositiveInt(runId);
    if (!id) throw Object.assign(new Error('Invalid run ID.'), { status: 400 });
    const suffix = action === 'cancel' ? 'cancel' : action === 'rerun-failed' ? 'rerun-failed-jobs' : 'rerun';
    await ghRequest(`/actions/runs/${id}/${suffix}`, {
      auth,
      method: 'POST',
      scopeHint: 'Actions: Read and write',
    });
    invalidatePrefixes(`${auth.scope}:runs:`, `${auth.scope}:jobs:${id}`, `${auth.scope}:ci-status`, `${auth.scope}:overview`);
    return { ok: true, run_id: id, action };
  }

  async function createDraftPull(auth, { title, head, base = 'main', body = '' }) {
    if (!auth.token) {
      throw Object.assign(
        new Error('Click Sign in with GitHub to create draft pull requests.'),
        { status: 401 }
      );
    }
    const cleanTitle = String(title || '').trim().slice(0, 140);
    const cleanHead = String(head || '').trim();
    const cleanBase = String(base || 'main').trim();
    if (!cleanTitle) {
      throw Object.assign(new Error('Pull request title is required.'), { status: 400 });
    }
    if (!isValidRef(cleanHead) || cleanHead === 'main' || cleanHead === 'master') {
      throw Object.assign(new Error('Head branch must be a valid non-main branch (e.g. sprint/my-change).'), { status: 400 });
    }
    if (cleanBase !== 'main' && cleanBase !== 'master') {
      throw Object.assign(new Error('Base branch must be main or master.'), { status: 400 });
    }

    const { data } = await ghRequest('/pulls', {
      auth,
      method: 'POST',
      body: {
        title: cleanTitle,
        head: cleanHead,
        base: cleanBase,
        body: String(body || '').trim().slice(0, 4000),
        draft: true, // Always draft-only to honor AGENTS.md review gate
      },
      scopeHint: 'Pull requests: Read and write',
    });
    invalidatePrefixes(`${auth.scope}:pulls:`, `${auth.scope}:overview`);
    return {
      ok: true,
      number: data.number,
      title: data.title,
      draft: Boolean(data.draft),
      html_url: safeGithubUrl(data.html_url),
    };
  }

  async function postBotCommand(auth, pullNumber, commandKey) {
    if (!auth.token) {
      throw Object.assign(
        new Error('Click Sign in with GitHub to post review-bot commands.'),
        { status: 401 }
      );
    }
    const num = parsePositiveInt(pullNumber);
    if (!num) throw Object.assign(new Error('Invalid pull request number.'), { status: 400 });
    const spec = BOT_COMMANDS[String(commandKey || '').trim()];
    if (!spec) throw Object.assign(new Error('Unsupported bot command.'), { status: 400 });

    const { data } = await ghRequest(`/issues/${num}/comments`, {
      auth,
      method: 'POST',
      body: { body: spec.command },
      scopeHint: 'Pull requests: Read and write',
    });
    invalidatePrefixes(`${auth.scope}:pull:${num}`);
    return {
      ok: true,
      pull_number: num,
      command: spec.command,
      comment_url: safeGithubUrl(data?.html_url),
    };
  }

  async function getCiStatusCompat(auth) {
    const cacheKey = `${auth.scope}:ci-status`;
    const cached = getCached(cacheKey, 25000);
    if (cached) return cached;

    try {
      const runsRes = await fetchRuns(auth, { perPage: 6 });
      const runs = runsRes.runs || [];
      let jobs = [];
      if (runs.length && runs[0].id) {
        try {
          const jobsRes = await fetchRunJobs(auth, runs[0].id);
          jobs = jobsRes.jobs || [];
        } catch {
          jobs = [];
        }
      }
      const failedRuns = runs.filter((r) => r.conclusion === 'failure' || r.conclusion === 'timed_out').length;
      lastSummary = {
        ok: true,
        repo: getRepoSlug(),
        auth_mode: auth.mode,
        latest_conclusion: runs[0]?.conclusion || 'none',
        latest_status: runs[0]?.status || 'idle',
        open_prs: lastSummary.open_prs,
        codeql_open_alerts: lastSummary.codeql_open_alerts,
        failed_runs: failedRuns,
      };
      return setCached(cacheKey, {
        ok: true,
        repo: getRepoSlug(),
        auth_mode: auth.mode,
        rate_limit: rateLimit,
        runs,
        jobs,
        codeql_open_alerts: lastSummary.codeql_open_alerts,
        open_prs: lastSummary.open_prs,
      });
    } catch (err) {
      lastSummary = {
        ...lastSummary,
        ok: false,
        repo: getRepoSlug(),
        auth_mode: auth.mode,
      };
      return setCached(cacheKey, {
        ok: false,
        repo: getRepoSlug(),
        auth_mode: auth.mode,
        rate_limit: rateLimit,
        error: String(err.message || err),
        runs: [],
        jobs: [],
      });
    }
  }

  async function getOverview(auth) {
    const cacheKey = `${auth.scope}:overview`;
    const cached = getCached(cacheKey, 20000);
    if (cached) return cached;

    const repo = getRepoSlug();
    const hasToken = Boolean(auth.token);
    const [runsRes, pullsRes, branchesRes, codeqlRes] = await Promise.all([
      fetchRuns(auth, { perPage: 20 }).catch((err) => ({ ok: false, error: String(err.message || err), runs: [] })),
      fetchPulls(auth).catch((err) => ({ ok: false, error: String(err.message || err), pulls: [] })),
      fetchBranches(auth).catch((err) => ({ ok: false, error: String(err.message || err), branches: [] })),
      hasToken
        ? fetchCodeqlAlerts(auth).catch((err) => ({ ok: false, error: String(err.message || err), alerts: [], severity_counts: { critical: 0, high: 0, medium: 0, low: 0, other: 0 } }))
        : Promise.resolve({
            ok: false,
            requires_auth: true,
            error: 'Click Sign in with GitHub to load CodeQL alerts.',
            alerts: [],
            severity_counts: { critical: 0, high: 0, medium: 0, low: 0, other: 0 },
          }),
    ]);

    const latestByWf = {};
    for (const r of runsRes.runs || []) {
      if (r.workflow_id && !latestByWf[r.workflow_id]) latestByWf[r.workflow_id] = r;
    }

    const workflows = WORKFLOW_CATALOG.map((w) => ({
      ...w,
      latest_run: latestByWf[w.id] || null,
    }));

    const sprintBranches = (branchesRes.branches || []).filter((b) => b.is_sprint).map((b) => b.name);
    const failedRuns = (runsRes.runs || []).filter((r) => r.conclusion === 'failure' || r.conclusion === 'timed_out').length;
    const activeRuns = (runsRes.runs || []).filter((r) => r.status === 'in_progress' || r.status === 'queued' || r.status === 'waiting').length;

    lastSummary = {
      ok: Boolean(runsRes.ok),
      repo,
      auth_mode: auth.mode,
      latest_conclusion: runsRes.runs?.[0]?.conclusion || 'none',
      latest_status: runsRes.runs?.[0]?.status || 'idle',
      open_prs: (pullsRes.pulls || []).length,
      codeql_open_alerts: codeqlRes.ok ? codeqlRes.total : null,
      failed_runs: failedRuns,
    };

    return setCached(cacheKey, {
      ok: true,
      repo,
      auth_mode: auth.mode,
      has_token: hasToken,
      oauth_configured: isOAuthConfigured(),
      callback_url: getRedirectUri(),
      user: auth.user,
      rate_limit: rateLimit,
      capabilities,
      summary: {
        active_runs: activeRuns,
        failed_runs: failedRuns,
        open_prs: (pullsRes.pulls || []).length,
        codeql_open_alerts: codeqlRes.ok ? codeqlRes.total : null,
        sprint_branches: sprintBranches.length,
      },
      workflows,
      bot_commands: Object.entries(BOT_COMMANDS).map(([key, v]) => ({ key, ...v })),
      recent_runs: (runsRes.runs || []).slice(0, 12),
      branches: branchesRes.branches || [],
      sprint_branches: sprintBranches,
      pulls: pullsRes.pulls || [],
      pulls_error: pullsRes.ok ? '' : pullsRes.error || '',
      codeql: codeqlRes,
      runs_error: runsRes.ok ? '' : runsRes.error || '',
    });
  }

  function getTelemetrySummary() {
    return { ...lastSummary };
  }

  function registerRoutes(app, { getReadyTickets }) {
    app.get('/api/github/overview', async (req, res) => {
      try {
        res.json(await getOverview(resolveAuthContext(req)));
      } catch (err) {
        res.status(err.status || 500).json({ ok: false, error: String(err.message || err) });
      }
    });

    app.get('/api/github/branches', async (req, res) => {
      try {
        res.json(await fetchBranches(resolveAuthContext(req)));
      } catch (err) {
        res.status(err.status || 500).json({ ok: false, error: String(err.message || err), branches: [] });
      }
    });

    app.get('/api/github/runs', async (req, res) => {
      try {
        const data = await fetchRuns(resolveAuthContext(req), {
          workflow: String(req.query.workflow || ''),
          branch: String(req.query.branch || ''),
          perPage: Number(req.query.per_page || 12),
        });
        res.json({
          ...data,
          runs: (data.runs || []).map((r) => ({
            ...r,
            workflow_name: r.name,
            url: r.html_url,
          })),
        });
      } catch (err) {
        res.status(err.status || 500).json({ ok: false, error: String(err.message || err), runs: [] });
      }
    });

    app.post('/api/github/runs', checkMutationOrigin, async (req, res) => {
      try {
        const data = await fetchRuns(resolveAuthContext(req), {
          workflow: String(req.body?.workflow || ''),
          branch: String(req.body?.branch || ''),
          perPage: Number(req.body?.per_page || 12),
        });
        res.json({
          ...data,
          runs: (data.runs || []).map((r) => ({
            ...r,
            workflow_name: r.name,
            url: r.html_url,
          })),
        });
      } catch (err) {
        res.status(err.status || 500).json({ ok: false, error: String(err.message || err), runs: [] });
      }
    });

    app.get('/api/github/runs/:runId/jobs', async (req, res) => {
      try {
        res.json(await fetchRunJobs(resolveAuthContext(req), req.params.runId));
      } catch (err) {
        res.status(err.status || 500).json({ ok: false, error: String(err.message || err), jobs: [] });
      }
    });

    app.get('/api/github/runs/:runId/artifacts', async (req, res) => {
      try {
        res.json(await fetchRunArtifacts(resolveAuthContext(req), req.params.runId));
      } catch (err) {
        res.status(err.status || 500).json({ ok: false, error: String(err.message || err), artifacts: [] });
      }
    });

    app.get('/api/github/jobs/:jobId/logs', async (req, res) => {
      const result = await fetchJobLogs(resolveAuthContext(req), req.params.jobId);
      res.status(result.ok ? 200 : result.status || 200).json(result);
    });

    app.post('/api/github/workflows/dispatch', checkMutationOrigin, async (req, res) => {
      try {
        const result = await dispatchWorkflow(resolveAuthContext(req), {
          workflowId: String(req.body?.workflow_id || ''),
          ref: String(req.body?.ref || ''),
          inputs: req.body?.inputs || {},
        });
        res.json(result);
      } catch (err) {
        res.status(err.status || 400).json({ ok: false, error: String(err.message || err) });
      }
    });

    app.post('/api/github/trigger', checkMutationOrigin, async (req, res) => {
      try {
        const result = await dispatchWorkflow(resolveAuthContext(req), {
          workflowId: String(req.body?.workflow_id || 'ci-candidate.yml'),
          ref: String(req.body?.ref || ''),
          inputs: req.body?.inputs || {},
        });
        res.json(result);
      } catch (err) {
        res.status(err.status || 400).json({ ok: false, error: String(err.message || err) });
      }
    });

    app.post('/api/github/runs/:runId/cancel', checkMutationOrigin, async (req, res) => {
      try {
        res.json(await mutateRun(resolveAuthContext(req), req.params.runId, 'cancel'));
      } catch (err) {
        res.status(err.status || 400).json({ ok: false, error: String(err.message || err) });
      }
    });

    app.post('/api/github/runs/:runId/rerun', checkMutationOrigin, async (req, res) => {
      try {
        res.json(await mutateRun(resolveAuthContext(req), req.params.runId, 'rerun'));
      } catch (err) {
        res.status(err.status || 400).json({ ok: false, error: String(err.message || err) });
      }
    });

    app.post('/api/github/runs/:runId/rerun-failed', checkMutationOrigin, async (req, res) => {
      try {
        res.json(await mutateRun(resolveAuthContext(req), req.params.runId, 'rerun-failed'));
      } catch (err) {
        res.status(err.status || 400).json({ ok: false, error: String(err.message || err) });
      }
    });

    app.get('/api/github/pulls', async (req, res) => {
      try {
        res.json(await fetchPulls(resolveAuthContext(req)));
      } catch (err) {
        res.status(err.status || 500).json({ ok: false, error: String(err.message || err), pulls: [] });
      }
    });

    app.get('/api/github/pulls/:pullNumber/details', async (req, res) => {
      try {
        res.json(await fetchPullDetails(resolveAuthContext(req), req.params.pullNumber));
      } catch (err) {
        res.status(err.status || 500).json({ ok: false, error: String(err.message || err) });
      }
    });

    app.post('/api/github/pulls', checkMutationOrigin, async (req, res) => {
      try {
        res.json(
          await createDraftPull(resolveAuthContext(req), {
            title: req.body?.title,
            head: req.body?.head,
            base: req.body?.base || 'main',
            body: req.body?.body || '',
          })
        );
      } catch (err) {
        res.status(err.status || 400).json({ ok: false, error: String(err.message || err) });
      }
    });

    app.post('/api/github/pulls/:pullNumber/bot-command', checkMutationOrigin, async (req, res) => {
      try {
        res.json(await postBotCommand(resolveAuthContext(req), req.params.pullNumber, req.body?.command_key));
      } catch (err) {
        res.status(err.status || 400).json({ ok: false, error: String(err.message || err) });
      }
    });

    app.get('/api/github/codeql/alerts', async (req, res) => {
      res.json(await fetchCodeqlAlerts(resolveAuthContext(req)));
    });

    app.get('/api/github/ready', (_req, res) => {
      res.json(getReadyTickets());
    });

    app.post('/api/github/ready', (_req, res) => {
      res.json(getReadyTickets());
    });

    // Compatibility endpoints used by legacy UI hooks & neural telemetry
    app.get('/api/ci-status', async (req, res) => {
      res.json(await getCiStatusCompat(resolveAuthContext(req)));
    });

    app.get('/api/ci-logs', async (req, res) => {
      const result = await fetchJobLogs(resolveAuthContext(req), req.query.job_id);
      res.json(result);
    });

    app.post('/api/ci-trigger', checkMutationOrigin, async (req, res) => {
      try {
        const result = await dispatchWorkflow(resolveAuthContext(req), {
          workflowId: String(req.body?.workflow_id || 'ci-bootc.yml'),
          ref: String(req.body?.ref || 'main'),
          inputs: req.body?.inputs || {},
        });
        res.json(result);
      } catch (err) {
        res.status(err.status || 400).json({ ok: false, error: String(err.message || err) });
      }
    });
  }

  return {
    registerRoutes,
    getTelemetrySummary,
    getCiStatusCompat,
    getRepoSlug,
  };
}
