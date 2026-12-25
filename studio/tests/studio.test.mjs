import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildOsReadiness } from '../os-readiness.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STUDIO_ROOT = path.resolve(ROOT, 'studio');

test('os-readiness returns clean Before/After Boot structure and repo separation', () => {
  const rd = buildOsReadiness(ROOT, {
    tickets: [],
    activeJobs: [],
    modelsRuntime: { gpu: { healthy: false }, cpu: { healthy: false } },
    githubSummary: null,
  });

  assert.equal(rd.separation.clean, true, 'Studio files must never leak into os/Containerfile');
  assert.deepEqual(rd.separation.leaked_refs, []);
  assert.ok(rd.phases.before_boot && rd.phases.after_boot, 'Both phases must exist');
  assert.equal(rd.pillars.filter((p) => p.phase === 'before_boot').length, 3);
  assert.equal(rd.pillars.filter((p) => p.phase === 'after_boot').length, 4);

  const svcPillar = rd.pillars.find((p) => p.id === 'services');
  assert.ok(svcPillar, 'services pillar must exist');
  assert.equal(svcPillar.pct, 100, 'All 7 core boot units must be enabled');

  assert.ok(rd.services_inventory.length >= 10, 'services inventory must track systemd units');
  assert.equal(rd.capabilities.filter((c) => c.phase === 'before_boot').length, 2);
  assert.equal(rd.capabilities.filter((c) => c.phase === 'after_boot').length, 7);
  assert.deepEqual(rd.graph.columns, ['Before Boot ┬╖ Build & ISO', 'Boot Hand-off', 'After Boot ┬╖ Running OS']);
});

test('os/Containerfile COPY lines exclude all Studio web files (S-07)', () => {
  const cf = fs.readFileSync(path.join(ROOT, 'os', 'Containerfile'), 'utf8');
  const copyLines = cf
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && l.startsWith('COPY '));
  const forbidden = ['server.js', 'os-readiness.js', 'github-oauth.js', 'github-control.js', 'public/', 'ai-os-studio.qml'];
  for (const token of forbidden) {
    for (const line of copyLines) {
      assert.equal(line.includes(token), false, `Forbidden Studio file "${token}" found in COPY line: ${line}`);
    }
  }
});

test('DOM contract: unique HTML IDs, zero missing JS getElementById targets, zero mojibake (S-42)', () => {
  const html = fs.readFileSync(path.join(STUDIO_ROOT, 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(STUDIO_ROOT, 'public', 'app.js'), 'utf8');
  const ghJs = fs.readFileSync(path.join(STUDIO_ROOT, 'public', 'github-panel.js'), 'utf8');
  const css = fs.readFileSync(path.join(STUDIO_ROOT, 'public', 'styles.css'), 'utf8');

  const idCounts = new Map();
  for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
    idCounts.set(m[1], (idCounts.get(m[1]) || 0) + 1);
  }
  const dupIds = [...idCounts.entries()].filter(([, c]) => c > 1);
  assert.deepEqual(dupIds, [], `Duplicate HTML IDs detected: ${JSON.stringify(dupIds)}`);

  const refIds = new Set([
    ...[...appJs.matchAll(/getElementById\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]),
    ...[...ghJs.matchAll(/getElementById\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]),
  ]);
  const missing = [...refIds].filter((id) => !idCounts.has(id));
  assert.deepEqual(missing, [], `Missing HTML IDs referenced by JS: ${JSON.stringify(missing)}`);

  const mojibakeRe = /├â.|├óΓé¼|├óΓÇá|├óΓÇô|├ó┼ô|├ó┼í|├é┬╖|├é /g;
  for (const [name, content] of [['index.html', html], ['app.js', appJs], ['github-panel.js', ghJs], ['styles.css', css]]) {
    const matches = content.match(mojibakeRe) || [];
    assert.equal(matches.length, 0, `Mojibake detected in ${name}: ${matches.slice(0, 5).join(', ')}`);
  }

  // Ensure cache-buster version strings match across styles & scripts
  const styleVer = html.match(/styles\.css\?v=(\d+)/)?.[1];
  const appVer = html.match(/app\.js\?v=(\d+)/)?.[1];
  const ghVer = html.match(/github-panel\.js\?v=(\d+)/)?.[1];
  assert.ok(styleVer && styleVer === appVer && appVer === ghVer, `Asset version mismatch: css=${styleVer} app=${appVer} gh=${ghVer}`);
});

test('tasks/queue.json has valid JSON, unique IDs, and allowed statuses (S-03)', () => {
  const raw = fs.readFileSync(path.join(STUDIO_ROOT, 'tasks', 'queue.json'), 'utf8');
  const parsed = JSON.parse(raw);
  const items = Array.isArray(parsed) ? parsed : (parsed.tickets || parsed.tasks || []);
  assert.ok(Array.isArray(items) && items.length > 0, 'queue.json must contain tickets');

  const allowed = new Set(['passed', 'pending', 'running', 'failed', 'escalated', 'skipped', 'blocked']);
  const seen = new Set();
  for (const t of items) {
    assert.ok(t.id && typeof t.id === 'string', 'Every ticket must have a string id');
    assert.equal(seen.has(t.id), false, `Duplicate ticket id: ${t.id}`);
    seen.add(t.id);
    assert.ok(allowed.has(t.status), `Unexpected ticket status "${t.status}" on ${t.id}`);
  }
});

test('server.js defines security headers, readiness export, cache, rate limiting, Origin check, and graceful shutdown', () => {
  const src = fs.readFileSync(path.join(STUDIO_ROOT, 'server.js'), 'utf8');
  assert.ok(src.includes("X-Content-Type-Options', 'nosniff'"));
  assert.ok(src.includes('Content-Security-Policy'));
  assert.ok(src.includes('/api/os-readiness/export'));
  assert.ok(src.includes('READINESS_TTL_MS'));
  assert.ok(src.includes('mutationRateLimiter'));
  assert.ok(src.includes('Cross-origin mutation blocked.'));
  assert.ok(src.includes("process.on('SIGTERM'"));
  assert.ok(src.includes("process.on('SIGINT'"));
});

test('.env.example documents every process.env var used by Studio modules (S-56)', () => {
  const envExample = fs.readFileSync(path.join(STUDIO_ROOT, '.env.example'), 'utf8');
  const files = ['server.js', 'github-oauth.js', 'github-control.js', 'os-readiness.js'];
  const vars = new Set();
  for (const f of files) {
    const content = fs.readFileSync(path.join(STUDIO_ROOT, f), 'utf8');
    for (const m of content.matchAll(/process\.env\.([A-Z0-9_]+)/g)) {
      vars.add(m[1]);
    }
  }
  for (const v of vars) {
    assert.ok(envExample.includes(`${v}=`), `Missing env var "${v}" in .env.example`);
  }
});

test('Wave 2 UX hooks: filter persistence, escalation pack, and GitHub rate-limit backoff', () => {
  const appJs = fs.readFileSync(path.join(STUDIO_ROOT, 'public', 'app.js'), 'utf8');
  const ghJs = fs.readFileSync(path.join(STUDIO_ROOT, 'public', 'github-panel.js'), 'utf8');
  assert.ok(appJs.includes('ai-os-kb-filter'));
  assert.ok(appJs.includes('ai-os-cap-filter'));
  assert.ok(appJs.includes('ai-os-task-filter'));
  assert.ok(appJs.includes('btn-copy-escalation'));
  assert.ok(!appJs.includes('.filter-pill'), 'Legacy .filter-pill selector should be gone');
  assert.ok(ghJs.includes('Number(rl.remaining) === 0'), 'GitHub poller must back off when rate limit is exhausted');
});

test('Wave 3 hardening & UX: recipe allowlist, URL safety, unified cancel, single-flight polls, git sync, and responsive CSS', () => {
  const serverSrc = fs.readFileSync(path.join(STUDIO_ROOT, 'server.js'), 'utf8');
  const appJs = fs.readFileSync(path.join(STUDIO_ROOT, 'public', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(STUDIO_ROOT, 'public', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(STUDIO_ROOT, 'public', 'styles.css'), 'utf8');

  assert.ok(serverSrc.includes('ALLOWED_RECIPES'), 'server.js must enforce ALLOWED_RECIPES');
  assert.ok(serverSrc.includes('function safeHttpUrl('), 'server.js must validate external URLs');
  assert.ok(serverSrc.includes('function readGitSyncStatus('), 'server.js must expose readGitSyncStatus');
  assert.ok(serverSrc.includes('Project already exists'), 'project creation must reject duplicates');

  assert.ok(appJs.includes('const safeHref ='), 'app.js must define safeHref');
  assert.ok(appJs.includes("replace(/\"/g, '&quot;')"), 'app.js esc() must escape double quotes');
  assert.ok(appJs.includes('settleActiveJob'), 'app.js must settle active job promises on cancel/error');
  assert.ok(appJs.includes('statePollInFlight') && appJs.includes('sprintLiveInFlight'), 'pollers must enforce single-flight');
  assert.ok(html.includes('id="btn-autopilot-cancel"'), 'index.html must include unified cancel button');
  assert.ok(css.includes('@media (max-width: 768px)') && css.includes('@media (max-width: 480px)'), 'CSS must cover tablet & mobile breakpoints');
  assert.ok(fs.existsSync(path.join(STUDIO_ROOT, 'projects', 'README.md')), 'projects/README.md must exist');
});

test('Wave 4 Studio polish: ticket scope drawer, bot summary strip, nightly preset, logger, and request helpers', () => {
  const serverSrc = fs.readFileSync(path.join(STUDIO_ROOT, 'server.js'), 'utf8');
  const appJs = fs.readFileSync(path.join(STUDIO_ROOT, 'public', 'app.js'), 'utf8');
  const ghJs = fs.readFileSync(path.join(STUDIO_ROOT, 'public', 'github-panel.js'), 'utf8');
  const html = fs.readFileSync(path.join(STUDIO_ROOT, 'public', 'index.html'), 'utf8');

  assert.ok(serverSrc.includes('function logStudioWarn('), 'server.js must define logStudioWarn');
  assert.ok(serverSrc.includes('function readJsonObject(') && serverSrc.includes('function readTrimmedStr('), 'server.js must define shared body helpers');
  assert.ok(appJs.includes('expandedTicketId') && appJs.includes('data-tact="scope"'), 'app.js must support expandable ticket scope drawer');
  assert.ok(appJs.includes('btn-preset-nightly'), 'app.js must wire Nightly Auto-Check preset');
  assert.ok(html.includes('id="btn-preset-nightly"') && html.includes('value="1440"'), 'index.html must include Nightly Auto-Check preset and Daily interval');
  assert.ok(ghJs.includes('id="gh-bot-summary-strip"'), 'github-panel.js must include Bot Review Summary strip');
});

test('Before Boot v6.0-v6.2 redesign: compact header, no-store cache headers, priority Open default, and non-clipping task rows', () => {
  const serverSrc = fs.readFileSync(path.join(STUDIO_ROOT, 'server.js'), 'utf8');
  const html = fs.readFileSync(path.join(STUDIO_ROOT, 'public', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(STUDIO_ROOT, 'public', 'app.js'), 'utf8');
  const ghJs = fs.readFileSync(path.join(STUDIO_ROOT, 'public', 'github-panel.js'), 'utf8');
  const css = fs.readFileSync(path.join(STUDIO_ROOT, 'public', 'styles.css'), 'utf8');

  assert.ok(serverSrc.includes('no-store, must-revalidate'), 'server.js must disable stale caching for HTML/JS/CSS');
  assert.ok(html.includes('class="bb-head"'), 'Before Boot must use compact .bb-head');
  assert.ok(!html.includes('id="agent-pipeline-strip"'), 'Contradictory 3rd pipeline strip must be removed');
  assert.ok(html.includes('id="gh-auth-empty-bar"'), 'Signed-out state must show clean empty bar instead of dash-wall');
  assert.ok(html.includes('class="action-menu"'), 'Secondary actions must be grouped into dropdown menus');
  assert.ok(html.includes('id="task-search"') && html.includes('data-tfilter="open"'), 'Task toolbar must include Open tab and inline search');
  assert.ok(html.includes('bb-table-wrap'), 'Task table wrapper must use bb-table-wrap for non-clipping menus');
  assert.ok(appJs.includes("let currentTaskFilter = 'open';"), 'Tasks tab must default to Open actionable items');
  assert.ok(appJs.includes('function isBlockerTicket('), 'Tasks list must highlight and prioritize release blockers');
  assert.ok(appJs.includes('data-toggle-scope') && appJs.includes('class="task-actions-inner"'), 'Task rows must support title scope toggle and inner flex actions');
  assert.ok(appJs.includes('class="row-menu"'), 'Task rows must tuck secondary actions into overflow menu');
  assert.ok(ghJs.includes('gh-auth-empty-bar'), 'github-panel.js must toggle empty bar vs metrics bar');
  assert.ok(css.includes('.action-menu-panel') && css.includes('.bb-pillars') && css.includes('.task-actions-inner'), 'styles.css must define v6.0-v6.2 layout classes');
});

test('Bridge dynamic RPC parity: discovers live protocol.rs and synthetic 12-RPC G:\\ai os next fixture with fail-safe gating', async () => {
  const { scanProtocolContract, parseProtocolContractFromText } = await import('../bridge-contract.js');
  const os = await import('node:os');

  const live = scanProtocolContract(ROOT, { separationClean: true });
  assert.ok(live.rpc_count >= 5, `Expected at least 5 RPCs from protocol.rs, got ${live.rpc_count}`);
  assert.equal(live.event_count, 3, 'Expected 3 HudVarlinkEvent variants from varlink_events.rs');
  assert.equal(live.parity_status, 'matched');
  assert.equal(live.transport_state, 'dry_run_only', 'Hosted preview must never fake a live Linux socket');

  // Synthetic 12-RPC fixture matching G:\ai os next + 1 unknown future RPC
  const proto12 = `
    pub const DEFAULT_SOCKET_PATH: &str = "/run/ai-os/ai-osd.sock";
    pub enum RpcMethod {
      GetStatus, ProbeHardware, EvaluateIntent, YieldVramForGame, SelectInferencePlan,
      SystemStatus, ControlService, ListContainers, InspectContainer, UpgradeBootc,
      ScopedReadFile, ScopedWriteFile, FutureMagicRpc,
    }
    impl RpcMethod {
      pub fn as_str(self) -> &'static str {
        match self {
          Self::GetStatus => "org.aios.Engine.GetStatus",
          Self::ProbeHardware => "org.aios.Engine.ProbeHardware",
          Self::EvaluateIntent => "org.aios.Engine.EvaluateIntent",
          Self::YieldVramForGame => "org.aios.Engine.YieldVramForGame",
          Self::SelectInferencePlan => "org.aios.Engine.SelectInferencePlan",
          Self::SystemStatus => "org.aios.Engine.SystemStatus",
          Self::ControlService => "org.aios.Engine.ControlService",
          Self::ListContainers => "org.aios.Engine.ListContainers",
          Self::InspectContainer => "org.aios.Engine.InspectContainer",
          Self::UpgradeBootc => "org.aios.Engine.UpgradeBootc",
          Self::ScopedReadFile => "org.aios.Engine.ScopedReadFile",
          Self::ScopedWriteFile => "org.aios.Engine.ScopedWriteFile",
          Self::FutureMagicRpc => "org.aios.Engine.FutureMagicRpc",
        }
      }
    }
  `;
  const ev3 = `pub enum HudVarlinkEvent {\n    RequireHumanApproval {\n    },\n    GhostPillVerified {\n    },\n    GamingVramYielded {\n    },\n}`;
  const parsed13 = parseProtocolContractFromText(proto12, ev3, { socketExists: false });
  assert.equal(parsed13.rpc_count, 13);
  assert.equal(parsed13.event_count, 3);
  assert.deepEqual(parsed13.unknown_methods, ['FutureMagicRpc']);
  assert.equal(parsed13.parity_status, 'review');
  const upgradeRpc = parsed13.rpc_methods.find((m) => m.name === 'UpgradeBootc');
  const controlRpc = parsed13.rpc_methods.find((m) => m.name === 'ControlService');
  const unknownRpc = parsed13.rpc_methods.find((m) => m.name === 'FutureMagicRpc');
  assert.equal(upgradeRpc.gate, 'approval_gated');
  assert.equal(controlRpc.gate, 'approval_gated');
  assert.equal(unknownRpc.gate, 'approval_gated', 'Unknown future RPC must fail safe to approval_gated');

  // Ensure os/Containerfile also excludes bridge-contract.js
  const cf = fs.readFileSync(path.join(ROOT, 'os', 'Containerfile'), 'utf8');
  assert.equal(cf.includes('bridge-contract.js'), false, 'bridge-contract.js must never leak into os/Containerfile');
  void os;
});

test('Bridge Promotion Gate blocks AI self-approval, requires human confirmation, and maintains valid receipt hash chain', async () => {
  const os = await import('node:os');
  const { createBridgeEngine, verifyReceiptChain } = await import('../bridge-contract.js');
  const tmpFile = path.join(os.tmpdir(), `ai-os-bridge-test-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  try {
    const engine = createBridgeEngine({ rootDir: ROOT, stateFilePath: tmpFile, getSeparationClean: () => true, getTickets: () => [] });
    const created = engine.createProposal({ kind: 'image_promotion', title: 'Promote v2.5.2 bootc', target: 'os/Containerfile', rpc_method: 'org.aios.Engine.UpgradeBootc' });
    assert.equal(created.ok, true);
    assert.equal(created.proposal.dry_run, true);

    const selfAttempt = engine.decideProposal(created.proposal.id, { decision: 'approved', actor: 'model', human_confirmed: true });
    assert.equal(selfAttempt.ok, false);
    assert.equal(selfAttempt.status, 403);
    assert.equal(selfAttempt.receipt.decision, 'blocked');

    const unconfirmedAttempt = engine.decideProposal(created.proposal.id, { decision: 'approved', actor: 'human_operator', human_confirmed: false });
    assert.equal(unconfirmedAttempt.ok, false);
    assert.equal(unconfirmedAttempt.status, 403);

    const humanApprove = engine.decideProposal(created.proposal.id, { decision: 'approved', actor: 'human_operator', human_confirmed: true });
    assert.equal(humanApprove.ok, true);
    assert.equal(humanApprove.status, 200);
    assert.equal(humanApprove.proposal.status, 'approved');

    const ov = engine.getOverview();
    assert.equal(ov.receipts.chain_valid, true);
    assert.equal(ov.gate.pending_count, 0);

    // Tamper check detects edited receipt
    const tampered = ov.receipts.items.map((r, i) => (i === 0 ? { ...r, summary: 'tampered!' } : r));
    assert.equal(verifyReceiptChain(tampered).valid, false);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

test('Bridge VRAM guardrail enforces 1 GPU model + 5,300/4,800 MB caps and GameYield preemption to 0 MB', async () => {
  const os = await import('node:os');
  const { createBridgeEngine } = await import('../bridge-contract.js');
  const tmpFile = path.join(os.tmpdir(), `ai-os-vram-test-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  try {
    const engine = createBridgeEngine({ rootDir: ROOT, stateFilePath: tmpFile, getSeparationClean: () => true, getTickets: () => [] });
    const first = engine.reserveVram({ id: 'qwen4b', model: 'Qwen3.5-4B', vram_mb: 3200, priority: 'InteractiveUser' });
    assert.equal(first.ok, true);
    assert.equal(first.vram.resident_count, 1);

    const second = engine.reserveVram({ id: 'qwen9b', model: 'Qwen3.5-9B', vram_mb: 4200, priority: 'InteractiveUser' });
    assert.equal(second.ok, false);
    assert.equal(second.status, 409);
    assert.equal(second.fallback, 'cpu_tier0');

    const yielded = engine.yieldVram({ reason: 'GameYield' });
    assert.equal(yielded.ok, true);
    assert.equal(yielded.ai_vram_mb, 0);
    assert.equal(yielded.vram.resident_count, 0);

    engine.setExternalMonitor(true);
    const overExt = engine.reserveVram({ id: 'big', model: 'BigModel', vram_mb: 5000, priority: 'InteractiveUser' });
    assert.equal(overExt.ok, false);
    assert.equal(overExt.status, 409);
    assert.equal(overExt.vram.cap_mb, 4800);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

test('Bridge 4-tier router and Escalation Pack stay <= 1,500 tokens and include required invariants', async () => {
  const { routeTicketTier, buildEscalationPack } = await import('../bridge-contract.js');
  const hugeErr = 'ERROR line failure stack trace details '.repeat(800);
  const ticket = {
    id: 'L-99',
    title: 'Release blocker: independent rollback proof',
    status: 'pending',
    tier: 'tier3_cloud',
    target_files: ['crates/ai-osd-core/src/intent.rs'],
    attempts: 2,
    max_attempts: 2,
    goal: 'Verify rollback safety.',
    verify_cmd: 'cargo test',
    last_error: hugeErr,
  };
  const route = routeTicketTier(ticket);
  assert.equal(route.tier, 'tier3');
  assert.equal(route.security_gated, true);
  assert.equal(route.needs_escalation, true);

  const pack = buildEscalationPack(ticket, { rpc_count: 5, event_count: 3, parity_status: 'matched' });
  assert.equal(pack.within_budget, true);
  assert.ok(pack.token_estimate <= 1500, `Expected <= 1500 tokens, got ${pack.token_estimate}`);
  assert.ok(pack.text.includes('Relevant Invariants'));
  assert.ok(pack.text.includes('One Concrete Question'));
  assert.ok(pack.text.includes('Minimal Scope'));
});

test('Bridge UI slice: live Contract Strip, Promotion Gate, Receipt Log, and VRAM controls are wired cleanly', () => {
  const html = fs.readFileSync(path.join(STUDIO_ROOT, 'public', 'index.html'), 'utf8');
  const serverSrc = fs.readFileSync(path.join(STUDIO_ROOT, 'server.js'), 'utf8');
  const appJs = fs.readFileSync(path.join(STUDIO_ROOT, 'public', 'app.js'), 'utf8');

  assert.ok(html.includes('id="bridge-contract-strip"'));
  assert.ok(html.includes('id="bridge-gate-section"'));
  assert.ok(html.includes('id="bridge-receipts-disclosure"'));
  assert.ok(html.includes('id="btn-vram-reserve"') && html.includes('id="btn-vram-yield"'));
  assert.ok(!serverSrc.includes('/studio/research_updated'), 'Fake hardcoded /api/varlink-status strings must be removed');
  assert.ok(serverSrc.includes('/api/bridge/overview') && serverSrc.includes('/api/bridge/proposals/:id/decide'));
  assert.ok(appJs.includes('loadBridgeOverview') && appJs.includes('data-tact="escalation"'));
});

test('Studio Self-Check runs 9 live checks including dual-use VRAM invariant and SHA256 pins', async () => {
  const os = await import('node:os');
  const { createBridgeEngine, runStudioSelfCheck } = await import('../bridge-contract.js');
  const tmpFile = path.join(os.tmpdir(), `ai-os-selfcheck-test-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  try {
    const rawQueue = fs.readFileSync(path.join(STUDIO_ROOT, 'tasks', 'queue.json'), 'utf8').replace(/^\uFEFF/, '');
    const parsedQueue = JSON.parse(rawQueue);
    const tickets = Array.isArray(parsedQueue) ? parsedQueue : (parsedQueue.tickets || parsedQueue.tasks || []);
    const bridge = createBridgeEngine({ rootDir: ROOT, stateFilePath: tmpFile, getSeparationClean: () => true, getTickets: () => tickets });
    const result = runStudioSelfCheck({ rootDir: ROOT, bridge, tickets, profilesCount: 2, port: 3000 });

    assert.equal(result.total, 9);
    assert.equal(result.ok, true);
    assert.equal(result.failed, 0);
    assert.ok(result.checks.some((c) => c.id === 'vram_guard' && c.status === 'pass'));
    assert.ok(result.checks.some((c) => c.id === 'models_manifest' && c.status !== 'fail'));
    assert.ok(result.checks.some((c) => c.id === 'receipts' && c.status === 'pass'));
    assert.ok(result.checks.some((c) => c.id === 'boundary' && c.status === 'pass'));
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

test('Dual-use small models: 1 GPU primary + 1 CPU companion (0 MB VRAM) with RSS cap enforcement', async () => {
  const os = await import('node:os');
  const { createBridgeEngine } = await import('../bridge-contract.js');
  const tmpFile = path.join(os.tmpdir(), `ai-os-dual-test-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  try {
    const engine = createBridgeEngine({ rootDir: ROOT, stateFilePath: tmpFile, getSeparationClean: () => true, getTickets: () => [] });
    const gpuRes = engine.reserveVram({ id: 'qwen4b', model: 'Qwen3.5-4B-Q4_K_M.gguf', vram_mb: 3200, priority: 'InteractiveUser' });
    assert.equal(gpuRes.ok, true);

    const cpuRes = engine.reserveCpuCompanion({ id: 'lfm3', model: 'LFM3-1.7B-Q4_K_M.gguf', rss_mb: 1100, roles: ['scout', 'log-filter'] });
    assert.equal(cpuRes.ok, true);
    assert.equal(cpuRes.vram.resident_count, 1);
    assert.equal(cpuRes.vram.cpu_resident_count, 1);
    assert.equal(cpuRes.vram.cpu_companion.vram_mb, 0);
    assert.equal(cpuRes.vram.used_mb, 3200, 'CPU companion must add 0 MB to GPU VRAM budget');
    assert.equal(cpuRes.vram.dual_use_active, true);

    const overRss = engine.reserveCpuCompanion({ id: 'huge-cpu', model: 'TooBig-CPU.gguf', rss_mb: 3500 });
    assert.equal(overRss.ok, false);
    assert.equal(overRss.status, 409);

    const released = engine.releaseCpuCompanion();
    assert.equal(released.ok, true);
    assert.equal(released.vram.cpu_resident_count, 0);
    assert.equal(released.vram.dual_use_active, false);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

test('Model recommender matches local tasks/knowledge and returns dual-use pairings', async () => {
  const { recommendModelsForTask } = await import('../bridge-contract.js');

  const codeRec = recommendModelsForTask({ rootDir: ROOT, query: 'Rust refactor intent.rs security', externalMonitor: false });
  assert.equal(codeRec.ok, true);
  assert.ok(codeRec.primary && codeRec.primary.model_file);
  assert.ok(codeRec.cpu_companion && codeRec.cpu_companion.vram_mb === 0);
  assert.ok(codeRec.suggested_hf_query.includes('GGUF'));

  const searchRec = recommendModelsForTask({ rootDir: ROOT, query: 'search embed knowledge digest log', externalMonitor: false });
  assert.equal(searchRec.ok, true);
  assert.equal(searchRec.primary.device, 'cpu');
  assert.equal(searchRec.primary.max_vram_mb, 0);
  assert.equal(searchRec.cpu_companion.id, 'cpu-embed');
  assert.ok(searchRec.suggested_hf_query.toLowerCase().includes('embed'));

  const visionRec = recommendModelsForTask({ rootDir: ROOT, query: 'HUD QML screenshot layout vision', externalMonitor: false });
  assert.equal(visionRec.ok, true);
  assert.ok(visionRec.primary && visionRec.primary.model_file.includes('Qwen3.5-4B'));
});

test('Model download validator and Hugging Face 6 GB laptop classifier enforce safety rules', async () => {
  const { validateModelDownloadRequest, classifyHfModelForLaptop } = await import('../bridge-contract.js');
  const validSha = 'a'.repeat(64);

  const okReq = validateModelDownloadRequest({
    filename: 'Qwen3.5-4B-Q4_K_M.gguf',
    url: 'https://huggingface.co/Qwen/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-Q4_K_M.gguf',
    sha256: validSha,
  });
  assert.equal(okReq.ok, true);
  assert.equal(okReq.checksum_verified_pin, true);

  assert.equal(validateModelDownloadRequest({ filename: '../evil.gguf', url: 'https://huggingface.co/a/b.gguf' }).ok, false);
  assert.equal(validateModelDownloadRequest({ filename: 'model.bin', url: 'https://huggingface.co/a/model.bin' }).ok, false);
  assert.equal(validateModelDownloadRequest({ filename: 'ok.gguf', url: 'http://huggingface.co/a/ok.gguf' }).ok, false);
  assert.equal(validateModelDownloadRequest({ filename: 'ok.gguf', url: 'https://evil.example.com/ok.gguf' }).ok, false);
  assert.equal(validateModelDownloadRequest({ filename: 'ok.gguf', url: 'https://huggingface.co/a/ok.gguf', sha256: 'not-hex' }).ok, false);

  assert.equal(classifyHfModelForLaptop({ id: 'nomic-ai/nomic-embed-text-v1.5-GGUF' }).fit, 'cpu_companion');
  assert.equal(classifyHfModelForLaptop({ id: 'LiquidAI/LFM3-1.7B-GGUF' }).fit, 'cpu_companion');
  assert.equal(classifyHfModelForLaptop({ id: 'Qwen/Qwen3.5-4B-GGUF' }).fit, 'fits_6gb');
  assert.equal(classifyHfModelForLaptop({ id: 'Qwen/Qwen3-14B-GGUF' }).fit, 'gated_over_cap');
});

test('Self-Check and Smart Model Finder UI/API wiring is complete', () => {
  const html = fs.readFileSync(path.join(STUDIO_ROOT, 'public', 'index.html'), 'utf8');
  const serverSrc = fs.readFileSync(path.join(STUDIO_ROOT, 'server.js'), 'utf8');
  const appJs = fs.readFileSync(path.join(STUDIO_ROOT, 'public', 'app.js'), 'utf8');

  assert.ok(html.includes('id="btn-self-check"') && html.includes('id="self-check-panel"'));
  assert.ok(html.includes('id="model-finder-card"') && html.includes('id="btn-model-search-online"'));
  assert.ok(html.includes('id="cpu-companion-slot"') && html.includes('id="btn-cpu-reserve"') && html.includes('id="btn-cpu-release"'));
  assert.ok(serverSrc.includes('/api/self-check') && serverSrc.includes('/api/models/recommend-for-task') && serverSrc.includes('/api/models/search-online'));
  assert.ok(serverSrc.includes('/api/bridge/vram/cpu'));
  assert.ok(appJs.includes('executeSelfCheck') && appJs.includes('runLocalModelMatch') && appJs.includes('runOnlineHfSearch'));
});

test('Bridge preserves receipt hash chain past 200 entries and rejects NaN/negative VRAM or RSS inputs', async () => {
  const os = await import('node:os');
  const { createBridgeEngine, MAX_RECEIPTS } = await import('../bridge-contract.js');
  const tmpFile = path.join(os.tmpdir(), `ai-os-anchor-test-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  try {
    const engine = createBridgeEngine({ rootDir: ROOT, stateFilePath: tmpFile, getSeparationClean: () => true, getTickets: () => [] });
    for (let i = 0; i < MAX_RECEIPTS + 5; i += 1) {
      engine.appendReceipt({ action: 'tick', tier: 'tier0', decision: 'dry_run', actor: 'system_gate', summary: `entry ${i}` });
    }
    const chain = engine.verifyReceiptChain();
    assert.equal(chain.valid, true, 'Receipt hash chain must stay valid after rolling past MAX_RECEIPTS');
    assert.equal(chain.checked, MAX_RECEIPTS);

    const badVram = engine.reserveVram({ model: 'Bad', vram_mb: 'not-a-number', external_monitor: true });
    assert.equal(badVram.ok, false);
    assert.equal(badVram.status, 400);
    assert.equal(engine.getVramStatus().external_monitor, false, 'Rejected reserveVram must not mutate external_monitor');

    const badRss = engine.reserveCpuCompanion({ model: 'BadCPU', rss_mb: -10 });
    assert.equal(badRss.ok, false);
    assert.equal(badRss.status, 400);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

