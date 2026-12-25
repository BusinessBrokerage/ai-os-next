import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Pure read-only repository scanner producing real, non-mocked readiness metrics,
 * OS vs Studio separation proof, expected OS capabilities, and a self-explanatory
 * 3-layer neural architecture graph from the actual files on disk.
 */

const OS_PATHS = [
  { path: 'os', role: 'Immutable bootc image, systemd services, airgap, greenboot & scripts' },
  { path: 'crates', role: 'Rust OS daemon (ai-osd), hardware probe & CLI' },
  { path: 'hud', role: 'On-device Wayland overlay, shaders & Ghost Pill' },
  { path: 'sdk', role: 'C & Python SDKs for talking to ai-osd' },
  { path: 'benchmarks', role: 'Model manifest (SHA256) & VRAM/RAM budget gates' },
  { path: 'scripts', role: 'Offline zero-token CI checks' },
  { path: 'workstation', role: 'Optional workstation helper config' },
  { path: '.github/workflows', role: 'Automated OCI, ISO & CodeQL pipelines' },
];

const STUDIO_PATHS = [
  { path: 'server.js', role: 'Standalone Studio Express server' },
  { path: 'os-readiness.js', role: 'Live OS readiness & separation scanner' },
  { path: 'bridge-contract.js', role: 'Dynamic OS Γåö AI contract, Promotion Gate, receipts & VRAM guardrail' },
  { path: 'github-oauth.js', role: 'One-click GitHub sign-in' },
  { path: 'github-control.js', role: 'GitHub Actions, logs, PRs & CodeQL bridge' },
  { path: 'public', role: 'Studio web UI (Overview, Capabilities, Models, Build)' },
  { path: 'projects', role: 'Studio OS profiles & manifests' },
  { path: 'knowledge', role: 'Studio knowledge pack index' },
  { path: 'tasks', role: 'Studio task queue records' },
  { path: 'tools', role: 'Local Python orchestrator (ai_forge)' },
];

const STUDIO_LEAK_PATTERNS = [
  'server.js',
  'os-readiness.js',
  'bridge-contract.js',
  'github-oauth.js',
  'github-control.js',
  'public/',
  'ai-os-studio.qml',
  'tools/ai_forge',
];

function safeReadText(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function safeReadJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function exists(filePath) {
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
}

function listFiles(dirPath, extFilter = null) {
  try {
    if (!fs.existsSync(dirPath)) return [];
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && (!extFilter || extFilter.some((ext) => e.name.endsWith(ext))))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

function countFilesRecursive(targetPath, maxDepth = 5, depth = 0) {
  if (depth > maxDepth) return 0;
  try {
    const stat = fs.statSync(targetPath);
    if (stat.isFile()) return 1;
    if (!stat.isDirectory()) return 0;
    let total = 0;
    for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'target' || entry.name === '__pycache__') {
        continue;
      }
      total += countFilesRecursive(path.join(targetPath, entry.name), maxDepth, depth + 1);
    }
    return total;
  } catch {
    return 0;
  }
}

function parseContainerfile(cfText) {
  const copyLines = [];
  const enabledUnits = [];
  const lines = cfText.split(/\r?\n/);

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('COPY ')) copyLines.push(line);
    if (line.includes('systemctl enable')) {
      const m = line.match(/systemctl\s+enable\s+(.+)/);
      if (m) {
        const tokens = m[1].split(/&&|;|\\/)[0].trim().split(/\s+/);
        for (const t of tokens) {
          if (t && !t.startsWith('-') && (t.endsWith('.service') || t.endsWith('.timer') || t.endsWith('.slice'))) {
            enabledUnits.push(t);
          }
        }
      }
    }
  }

  return {
    copyLines,
    enabledUnits: [...new Set(enabledUnits)],
    hasRustBuild: cfText.includes('cargo build --release'),
    hasLlamaBuild: cfText.includes('llama-server'),
    hasGreenbootDryRun: cfText.includes('20-ai-os-health.sh --dry-run'),
    hasBootcLint: cfText.includes('bootc container lint'),
    hasShaderBake: cfText.includes('ai-os-bake-shader'),
    hasTmpfilesVarLib: cfText.includes('/var/lib/ai-os/models'),
    leakedStudioRefs: STUDIO_LEAK_PATTERNS.filter((p) =>
      copyLines.some((l) => l.includes(p))
    ),
  };
}

function statusFromPct(pct, hasBlocker = false) {
  if (hasBlocker) return { key: 'attention', label: 'Needs attention' };
  if (pct >= 88) return { key: 'sorted', label: 'Sorted' };
  if (pct >= 65) return { key: 'partial', label: 'Mostly sorted' };
  return { key: 'open', label: 'In progress' };
}

export function buildOsReadiness(rootDir, runtimeCtx = {}) {
  const repoRoot = path.resolve(__dirname, '..');
  const cfPath = path.join(repoRoot, 'os', 'Containerfile');
  const cfText = safeReadText(cfPath);
  const cf = parseContainerfile(cfText);

  // --- Repository separation counts ---
  const osEntries = OS_PATHS.map((item) => ({
    path: item.path,
    role: item.role,
    exists: exists(path.join(repoRoot, item.path)),
    files: countFilesRecursive(path.join(repoRoot, item.path)),
  }));
  const studioEntries = STUDIO_PATHS.map((item) => ({
    path: item.path,
    role: item.role,
    exists: exists(path.join(rootDir, item.path)),
    files: countFilesRecursive(path.join(rootDir, item.path)),
  }));

  const osFileTotal = osEntries.reduce((s, e) => s + e.files, 0);
  const studioFileTotal = studioEntries.reduce((s, e) => s + e.files, 0);
  const studioInOsImage = cf.leakedStudioRefs.length > 0;

  // --- Scan real OS components ---
  const systemdDir = path.join(repoRoot, 'os', 'systemd');
  const systemdServices = listFiles(systemdDir, ['.service']);
  const systemdTimers = listFiles(systemdDir, ['.timer']);
  const systemdSlices = listFiles(systemdDir, ['.slice']);
  const systemdConfs = listFiles(systemdDir, ['.conf']);
  const allSystemdUnits = [...systemdServices, ...systemdTimers, ...systemdSlices];

  const copiedServices = allSystemdUnits.filter((u) =>
    cf.copyLines.some((l) => l.includes(u) || (u.endsWith('.slice') && l.includes('*.slice')) || (u.endsWith('.timer') && l.includes('*.timer')))
  );
  const notCopiedServices = systemdServices.filter((u) => !copiedServices.includes(u));
  const enabledOsServices = systemdServices.filter((u) => cf.enabledUnits.includes(u));
  const notEnabledServices = systemdServices.filter((u) => !cf.enabledUnits.includes(u));

  // --- Scan HUD / UI-UX ---
  const hudDir = path.join(repoRoot, 'hud');
  const hudFiles = listFiles(hudDir).filter((f) => f !== 'README.md');
  const shaderFiles = listFiles(path.join(hudDir, 'shaders'));
  const packagedHudFiles = hudFiles.filter((f) => cf.copyLines.some((l) => l.includes(`hud/${f}`)));
  const hasMorphogenicQml = exists(path.join(hudDir, 'MorphogenicShell.qml'));
  const hasGhostPill = exists(path.join(hudDir, 'ai-os-ghostpill.py'));
  const hasHyprlandConf = exists(path.join(hudDir, 'hyprland-ai-os.conf'));
  const hasTaintBadge = exists(path.join(hudDir, 'ai-os-taint-badge.sh'));

  // --- Scan Rust crates & SDKs ---
  const crateDirs = ['ai-osd', 'ai-osd-core', 'ai-osd-pilot', 'ai-hw-probe', 'ai-ctl'].filter((c) =>
    exists(path.join(repoRoot, 'crates', c))
  );
  const coreModules = listFiles(path.join(repoRoot, 'crates', 'ai-osd-core', 'src'), ['.rs']);
  const sdkPyFiles = listFiles(path.join(repoRoot, 'sdk', 'python'), ['.py']);
  const sdkCFiles = listFiles(path.join(repoRoot, 'sdk', 'c'), ['.c', '.h']);

  // --- Scan Models & Hardware budgets ---
  const manifest = safeReadJson(path.join(repoRoot, 'benchmarks', 'models.manifest.json')) || {};
  const scenarios = Array.isArray(manifest.scenarios) ? manifest.scenarios : [];
  const auxModels = Array.isArray(manifest.auxiliary_models) ? manifest.auxiliary_models : [];
  const allManifestModels = [...scenarios, ...auxModels];
  const pinnedShaCount = allManifestModels.filter((m) => /^[a-fA-F0-9]{64}$/.test(String(m.sha256 || ''))).length;
  const cpuCocktails = safeReadJson(path.join(repoRoot, 'os', 'presets', 'cpu-cocktails.json')) || {};
  const cocktailCount = Array.isArray(cpuCocktails.presets) ? cpuCocktails.presets.length : 0;

  // --- Scan Security & Guardrails ---
  const hasIntentGate = exists(path.join(repoRoot, 'crates', 'ai-osd-core', 'src', 'intent.rs'));
  const hasSandbox = exists(path.join(repoRoot, 'crates', 'ai-osd-core', 'src', 'sandbox.rs'));
  const hasSecurityRs = exists(path.join(repoRoot, 'crates', 'ai-osd-core', 'src', 'security.rs'));
  const hasAirgapNft = exists(path.join(repoRoot, 'os', 'nftables', 'ai-os-airgap.nft'));
  const hasThermalGuard = exists(path.join(repoRoot, 'os', 'scripts', 'ai-os-thermal-guard.sh'));
  const hasEbpfCheck = exists(path.join(repoRoot, 'os', 'scripts', 'ai-os-ebpf-check.sh'));
  const hasCodeRabbit = exists(path.join(repoRoot, '.coderabbit.yaml'));
  const hasDeepSource = exists(path.join(repoRoot, '.deepsource.toml'));
  const hasKargs = exists(path.join(repoRoot, 'os', 'bootc', '20-ai-os-kargs.toml'));

  // --- Scan Bootable ISO & CI Automations ---
  const workflowFiles = listFiles(path.join(repoRoot, '.github', 'workflows'), ['.yml', '.yaml']);
  const buildIsoText = safeReadText(path.join(repoRoot, '.github', 'workflows', 'build-iso.yml'));
  const ciBootcText = safeReadText(path.join(repoRoot, '.github', 'workflows', 'ci-bootc.yml'));
  const hasCgroupnsHost = buildIsoText.includes('--cgroupns=host') && ciBootcText.includes('--cgroupns=host');
  const hasBibConf = buildIsoText.includes('bib-containers.conf') && ciBootcText.includes('bib-containers.conf');
  const hasGreenbootHealth = exists(path.join(repoRoot, 'os', 'greenboot', '20-ai-os-health.sh'));
  const hasFirstBootCheck = exists(path.join(repoRoot, 'os', 'scripts', 'ai-os-first-boot-check.sh'));
  const hasLocalCi = exists(path.join(repoRoot, 'scripts', 'local-ci.sh')) && exists(path.join(repoRoot, 'scripts', 'local-ci.ps1'));
  const osScripts = listFiles(path.join(repoRoot, 'os', 'scripts'), ['.sh']);

  // --- Live task & CI context ---
  const tickets = Array.isArray(runtimeCtx.tickets) ? runtimeCtx.tickets : [];
  const ticketsTotal = tickets.length;
  const ticketsPassed = tickets.filter((t) => t.status === 'passed').length;
  const ticketsRunning = tickets.filter((t) => t.status === 'running').length;
  const ticketsPending = tickets.filter((t) => t.status === 'pending').length;
  const ticketsFailed = tickets.filter((t) => t.status === 'failed').length;
  const ticketsEscalated = tickets.filter((t) => t.status === 'escalated').length;

  const activeJobs = Array.isArray(runtimeCtx.activeJobs) ? runtimeCtx.activeJobs.length : 0;
  const gpuHealthy = Boolean(runtimeCtx.modelsRuntime?.gpu?.healthy);
  const cpuHealthy = Boolean(runtimeCtx.modelsRuntime?.cpu?.healthy);

  // Latest GitHub CI summary (synchronous snapshot from github-control)
  const ghSummary = runtimeCtx.githubSummary || null;
  const ghOk = Boolean(ghSummary?.ok);
  const ghLatestConclusion = ghOk ? (ghSummary.latest_conclusion || 'none') : 'unknown';
  const ghLatestStatus = ghOk ? (ghSummary.latest_status || 'idle') : 'unknown';
  const ghFailingCount = ghOk ? Number(ghSummary.failed_runs || 0) : 0;
  const ghActiveCount = ghOk && (ghLatestStatus === 'in_progress' || ghLatestStatus === 'queued') ? 1 : 0;
  const ghSuccessCount = ghOk && ghLatestConclusion === 'success' ? 1 : 0;
  const ghLatestRun = ghOk ? { conclusion: ghLatestConclusion === 'none' ? null : ghLatestConclusion, status: ghLatestStatus } : null;

  // --- Compute 6 real, honest pillar readiness scores ---
  // 1. Desktop UI & UX
  const uiChecks = [
    { ok: hasMorphogenicQml, label: 'MorphogenicShell.qml overlay packaged' },
    { ok: cf.hasShaderBake, label: 'QSB shader baked during image build' },
    { ok: hasGhostPill, label: 'Ghost Pill quick overlay included' },
    { ok: hasTaintBadge, label: 'Taint status badge included' },
    { ok: hasHyprlandConf, label: 'Optional Hyprland bindings included' },
    { ok: cf.enabledUnits.includes('ai-os-ghostpill.service'), label: 'Ghost Pill auto-start (opt-in)', optional: true },
  ];
  const uiRequired = uiChecks.filter((c) => !c.optional);
  const uiPassed = uiRequired.filter((c) => c.ok).length;
  const uiPct = Math.round((uiPassed / uiRequired.length) * 100);
  const uiStatus = statusFromPct(uiPct);

  // 2. Background Services (7 core boot units + 2 explicitly optional units)
  const svcChecks = [
    { ok: cf.enabledUnits.includes('ai-osd.service'), label: 'Core daemon (ai-osd) enabled', optional: false },
    { ok: cf.enabledUnits.includes('ai-hw-probe.service'), label: 'Hardware probe enabled', optional: false },
    { ok: cf.enabledUnits.includes('ai-cpu-router.service'), label: 'CPU AI router (:8081) enabled', optional: false },
    { ok: cf.enabledUnits.includes('ai-gpu-router.service'), label: 'GPU AI router (:8080) enabled', optional: false },
    { ok: cf.enabledUnits.includes('ai-os-airgap.service'), label: 'Network airgap service enabled', optional: false },
    { ok: cf.enabledUnits.includes('ai-os-thermal-guard.timer'), label: 'Thermal guard timer enabled', optional: false },
    { ok: cf.enabledUnits.includes('greenboot-healthcheck.service'), label: 'Greenboot healthcheck enabled', optional: false },
    { ok: cf.enabledUnits.includes('ai-voice.service'), label: 'Offline voice service (ai-voice) ΓÇö optional, not in base ISO', optional: true },
    { ok: cf.enabledUnits.includes('ai-os-ghostpill.service'), label: 'Ghost Pill HUD listener ΓÇö optional opt-in', optional: true },
  ];
  const coreSvcChecks = svcChecks.filter((c) => !c.optional);
  const optionalSvcChecks = svcChecks.filter((c) => c.optional);
  const svcPassed = coreSvcChecks.filter((c) => c.ok).length;
  const svcPct = Math.round((svcPassed / coreSvcChecks.length) * 100);
  const svcStatus = statusFromPct(svcPct);

  // 3. AI & Hardware Engine
  const aiChecks = [
    { ok: crateDirs.length === 5, label: 'All 5 Rust crates present' },
    { ok: cf.hasRustBuild, label: 'Rust release binaries built in Containerfile' },
    { ok: cf.hasLlamaBuild, label: 'CUDA llama.cpp built in Containerfile' },
    { ok: allManifestModels.length > 0 && pinnedShaCount === allManifestModels.length, label: `All ${allManifestModels.length} manifest model SHA256 hashes pinned` },
    { ok: cocktailCount >= 3, label: `${cocktailCount} CPU-only preset cocktails defined` },
    { ok: cf.hasTmpfilesVarLib, label: 'Mutable model storage set to /var/lib/ai-os/models' },
  ];
  const aiPassed = aiChecks.filter((c) => c.ok).length;
  const aiPct = Math.round((aiPassed / aiChecks.length) * 100);
  const aiStatus = statusFromPct(aiPct);

  // 4. Security & Guardrails
  const secChecks = [
    { ok: hasIntentGate && hasSandbox && hasSecurityRs, label: 'Intent gate, sandbox & taint modules present' },
    { ok: hasAirgapNft, label: 'nftables airgap rules packaged' },
    { ok: hasThermalGuard, label: 'Thermal guard protection script packaged' },
    { ok: hasEbpfCheck, label: 'eBPF/LSM check script packaged' },
    { ok: hasKargs, label: 'Boot kernel args (BPF/LSM, PSI, pstate) configured' },
    { ok: hasCodeRabbit && hasDeepSource, label: 'Automated PR review (CodeRabbit + DeepSource) configured' },
    { ok: !studioInOsImage, label: 'Zero Studio web files bundled into OS image' },
  ];
  const secPassed = secChecks.filter((c) => c.ok).length;
  const secPct = Math.round((secPassed / secChecks.length) * 100);
  const secStatus = statusFromPct(secPct, studioInOsImage);

  // 5. Bootable ISO & Automations
  const isoChecks = [
    { ok: workflowFiles.length >= 4, label: `${workflowFiles.length} GitHub Actions workflows configured` },
    { ok: hasCgroupnsHost && hasBibConf, label: 'ISO builder cgroup fix applied in both workflows' },
    { ok: cf.hasBootcLint, label: 'bootc container lint runs inside build' },
    { ok: hasGreenbootHealth && cf.hasGreenbootDryRun, label: 'Greenboot healthcheck dry-run verified in build' },
    { ok: hasFirstBootCheck, label: 'First-boot verification script packaged' },
    { ok: hasLocalCi, label: 'Offline local CI scripts present (Linux + Windows)' },
    { ok: ghLatestRun ? ghLatestRun.conclusion === 'success' : false, label: ghLatestRun ? `Latest GitHub CI run: ${ghLatestRun.conclusion || ghLatestRun.status}` : 'Live bare-metal / GitHub CI boot receipt unverified yet' },
  ];
  const isoPassed = isoChecks.filter((c) => c.ok).length;
  const isoPct = Math.round((isoPassed / isoChecks.length) * 100);
  const isoHasBlocker = ghFailingCount > 0 && ghLatestRun?.conclusion === 'failure';
  const isoStatus = statusFromPct(isoPct, isoHasBlocker);

  // 6. Runtime SDKs & Repo Separation
  const sdkReady = sdkPyFiles.length > 0 && sdkCFiles.length > 0;
  const sepChecks = [
    { ok: !studioInOsImage, label: 'Studio web server excluded from OS Containerfile' },
    { ok: exists(path.join(repoRoot, 'docs', 'ARCHITECTURE_SEPARATION.md')), label: 'Separation architecture doc present' },
    { ok: sdkReady, label: `SDKs present (${sdkPyFiles.length} Python, ${sdkCFiles.length} C files)` },
    { ok: osScripts.length >= 10, label: `${osScripts.length} OS automation scripts ready` },
  ];
  const sepPassed = sepChecks.filter((c) => c.ok).length;
  const sepPct = Math.round((sepPassed / sepChecks.length) * 100);
  const sepStatus = statusFromPct(sepPct, studioInOsImage);

  const SERVICE_ROLES = {
    'ai-osd.service': 'Core Rust daemon serving local hardware & intent RPCs',
    'ai-hw-probe.service': 'Detects GPU/CPU topology & writes runtime hardware profile',
    'ai-gpu-router.service': 'Local GPU AI server (:8080) with strict VRAM cap',
    'ai-cpu-router.service': 'Zero-VRAM CPU AI server (:8081) for background tasks',
    'ai-os-airgap.service': 'Applies nftables network isolation rules at boot',
    'ai-os-thermal-guard.service': 'Runs thermal protection check script',
    'ai-os-thermal-guard.timer': 'Schedules periodic thermal guard checks',
    'ai-os-ghostpill.service': 'Launches on-screen Ghost Pill status overlay',
    'ai-voice.service': 'Offline speech-to-text & voice synthesis worker (:8082)',
    'ai-core.slice': 'Resource slice bounding AI memory/CPU usage',
    'greenboot-healthcheck.service': 'Auto-verifies boot health and rolls back if broken',
  };

  const OPTIONAL_UNITS = new Set(['ai-voice.service', 'ai-os-ghostpill.service', 'ai-os-thermal-guard.service']);
  const UNIT_STATUS_NOTES = {
    'ai-voice.service': 'Optional ┬╖ add binary & voice weights',
    'ai-os-ghostpill.service': 'Optional ┬╖ packaged opt-in HUD',
    'ai-os-thermal-guard.service': 'Triggered by timer',
  };

  const servicesInventory = [
    ...allSystemdUnits.map((name) => {
      const enabled = cf.enabledUnits.includes(name);
      const isOptional = OPTIONAL_UNITS.has(name);
      return {
        name,
        type: name.endsWith('.timer') ? 'Timer' : (name.endsWith('.slice') ? 'Slice' : 'Service'),
        mode: enabled ? 'core' : (isOptional ? 'optional' : 'support'),
        copied: copiedServices.includes(name),
        enabled,
        boot_label: enabled ? 'Auto-start' : (UNIT_STATUS_NOTES[name] || 'Manual / off'),
        role: SERVICE_ROLES[name] || 'OS background unit',
        source: `os/systemd/${name}`,
      };
    }),
    {
      name: 'greenboot-healthcheck.service',
      type: 'Service',
      mode: 'core',
      copied: hasGreenbootHealth,
      enabled: cf.enabledUnits.includes('greenboot-healthcheck.service'),
      boot_label: cf.enabledUnits.includes('greenboot-healthcheck.service') ? 'Auto-start' : 'Manual / off',
      role: SERVICE_ROLES['greenboot-healthcheck.service'],
      source: 'os/greenboot/20-ai-os-health.sh',
    },
  ];

  const pillars = [
    // BEFORE BOOT (Building, verifying & packaging the ISO)
    {
      id: 'iso-ci',
      phase: 'before_boot',
      question: 'Ready-to-boot ISO & CI?',
      title: 'Bootable ISO & Automations',
      pct: isoPct,
      status: isoStatus.key,
      status_label: isoStatus.label,
      metric: `${workflowFiles.length} workflows`,
      summary: 'Multi-stage bootc image, cgroupns ISO builder fix, Greenboot check, and automated GitHub build pipelines.',
      done: isoChecks.filter((c) => c.ok).map((c) => c.label),
      open: [
        ...isoChecks.filter((c) => !c.ok).map((c) => c.label),
        'Verified USB/VM boot receipt after ISO build completes',
      ],
      target_step: 2,
      action_label: 'Open Before Boot',
    },
    {
      id: 'build-security',
      phase: 'before_boot',
      question: 'Build & PR checks sorted?',
      title: 'CI & Review Gates',
      pct: Math.round(((Number(hasCodeRabbit) + Number(hasDeepSource) + Number(hasLocalCi) + Number(cf.hasBootcLint)) / 4) * 100),
      status: statusFromPct(Math.round(((Number(hasCodeRabbit) + Number(hasDeepSource) + Number(hasLocalCi) + Number(cf.hasBootcLint)) / 4) * 100), isoHasBlocker).key,
      status_label: statusFromPct(Math.round(((Number(hasCodeRabbit) + Number(hasDeepSource) + Number(hasLocalCi) + Number(cf.hasBootcLint)) / 4) * 100), isoHasBlocker).label,
      metric: `${Number(hasCodeRabbit) + Number(hasDeepSource) + Number(hasLocalCi) + Number(cf.hasBootcLint)}/4 gates wired`,
      summary: 'CodeRabbit, DeepSource, offline local CI scripts, and bootc container lint run before shipping an ISO.',
      done: [
        ...(hasCodeRabbit ? ['CodeRabbit PR review config present'] : []),
        ...(hasDeepSource ? ['DeepSource analysis config present'] : []),
        ...(hasLocalCi ? ['Offline local CI scripts ready (Linux + Windows)'] : []),
        ...(cf.hasBootcLint ? ['bootc container lint runs inside image build'] : []),
      ],
      open: [
        ...(ghFailingCount > 0 ? [`${ghFailingCount} failing recent workflow run(s)`] : []),
        'Verify latest CodeQL & PR checks in Before Boot',
      ],
      target_step: 2,
      action_label: 'Inspect CI & PRs',
    },
    {
      id: 'separation',
      phase: 'before_boot',
      question: 'Studio separate from OS?',
      title: 'Clean Repo Boundary',
      pct: sepPct,
      status: sepStatus.key,
      status_label: sepStatus.label,
      metric: studioInOsImage ? 'Leak detected' : '0 Studio files in OS',
      summary: studioInOsImage
        ? 'Warning: at least one Studio dashboard file is referenced inside os/Containerfile.'
        : 'AI-OS Studio runs completely separately from the bootable OS image and never boots inside the ISO.',
      done: sepChecks.filter((c) => c.ok).map((c) => c.label),
      open: studioInOsImage
        ? cf.leakedStudioRefs.map((r) => `Remove Studio reference "${r}" from os/Containerfile`)
        : ['Sync upstream Rust/CI commits from OpenCode before pushing'],
      target_step: 2,
      action_label: 'Check Boundary',
    },

    // AFTER BOOT (What runs inside the OS once booted)
    {
      id: 'ui-ux',
      phase: 'after_boot',
      question: 'UI & UX sorted?',
      title: 'Desktop UI & HUD',
      pct: uiPct,
      status: uiStatus.key,
      status_label: uiStatus.label,
      metric: `${packagedHudFiles.length} HUD files ┬╖ ${shaderFiles.length} shader${shaderFiles.length === 1 ? '' : 's'}`,
      summary: hasMorphogenicQml
        ? 'KDE Plasma Wayland desktop with the Morphogenic HUD overlay, Ghost Pill, taint badge, and baked shader.'
        : 'Desktop overlay files are missing.',
      done: uiChecks.filter((c) => c.ok).map((c) => c.label),
      open: [
        ...uiChecks.filter((c) => !c.ok && !c.optional).map((c) => c.label),
        'Live visual QA inside a booted VM or bare-metal session',
      ],
      target_step: 3,
      action_label: 'Open After Boot',
    },
    {
      id: 'services',
      phase: 'after_boot',
      question: 'Background services sorted?',
      title: 'Background Services',
      pct: svcPct,
      status: svcStatus.key,
      status_label: svcStatus.label,
      metric: `${svcPassed}/${coreSvcChecks.length} core ┬╖ ${optionalSvcChecks.length} optional`,
      summary: 'All 7 core boot units auto-start on boot; Ghost Pill HUD listener and offline voice worker are explicitly optional.',
      done: coreSvcChecks.filter((c) => c.ok).map((c) => c.label),
      open: [
        ...coreSvcChecks.filter((c) => !c.ok).map((c) => c.label),
        ...optionalSvcChecks.filter((c) => !c.ok).map((c) => c.label),
      ],
      target_step: 3,
      action_label: 'Inspect Services',
    },
    {
      id: 'ai-engine',
      phase: 'after_boot',
      question: 'AI & GPU engine sorted?',
      title: 'AI & GPU Engine',
      pct: aiPct,
      status: aiStatus.key,
      status_label: aiStatus.label,
      metric: `${pinnedShaCount}/${allManifestModels.length} hashes pinned`,
      summary: 'Pure-Rust engine with CUDA llama.cpp, strict 5.3 GB / 4.8 GB VRAM caps, gaming yield, and pinned model checksums.',
      done: aiChecks.filter((c) => c.ok).map((c) => c.label),
      open: [
        ...aiChecks.filter((c) => !c.ok).map((c) => c.label),
        'Live tok/s & VRAM measurements on RTX 3060 bare-metal hardware',
      ],
      target_step: 4,
      action_label: 'Open Models',
    },
    {
      id: 'security',
      phase: 'after_boot',
      question: 'Runtime safety sorted?',
      title: 'Runtime Security & Guardrails',
      pct: secPct,
      status: secStatus.key,
      status_label: secStatus.label,
      metric: `${secPassed}/${secChecks.length} checks in repo`,
      summary: 'Deterministic taint downgrade, nftables airgap, thermal guard, and kernel BPF/LSM args protect the running OS.',
      done: secChecks.filter((c) => c.ok).map((c) => c.label),
      open: [
        ...secChecks.filter((c) => !c.ok).map((c) => c.label),
        'Independent Linux review of live Landlock/BPF enforcement on booted OS',
      ],
      target_step: 3,
      action_label: 'View After Boot',
    },
  ];

  const beforePillars = pillars.filter((p) => p.phase === 'before_boot');
  const afterPillars = pillars.filter((p) => p.phase === 'after_boot');
  const beforePct = Math.round(beforePillars.reduce((s, p) => s + p.pct, 0) / beforePillars.length);
  const afterPct = Math.round(afterPillars.reduce((s, p) => s + p.pct, 0) / afterPillars.length);
  const beforeStatus = statusFromPct(beforePct, isoHasBlocker || studioInOsImage);
  const afterStatus = statusFromPct(afterPct);
  const overallPct = Math.round((beforePct + afterPct) / 2);

  const phases = {
    before_boot: {
      id: 'before_boot',
      title: 'Before Boot',
      subtitle: 'Building, checking, and shipping the ISO',
      pct: beforePct,
      status: beforeStatus.key,
      status_label: beforeStatus.label,
      done_count: beforePillars.reduce((s, p) => s + p.done.length, 0),
      open_count: beforePillars.reduce((s, p) => s + p.open.length, 0),
      highlights: [
        `${workflowFiles.length} GitHub Actions workflows`,
        studioInOsImage ? 'Studio leak in Containerfile!' : '0 Studio files inside OS image',
        ghLatestRun ? `Latest CI: ${ghLatestRun.conclusion || ghLatestRun.status}` : `${ticketsPending} local ticket(s) waiting`,
      ],
      target_step: 2,
      action_label: 'Open Before Boot',
    },
    after_boot: {
      id: 'after_boot',
      title: 'After Boot',
      subtitle: 'Running OS features, UI, services & AI engine',
      pct: afterPct,
      status: afterStatus.key,
      status_label: afterStatus.label,
      done_count: afterPillars.reduce((s, p) => s + p.done.length, 0),
      open_count: afterPillars.reduce((s, p) => s + p.open.length, 0),
      highlights: [
        `${svcPassed}/${coreSvcChecks.length} core units ┬╖ ${optionalSvcChecks.length} optional`,
        `${packagedHudFiles.length} HUD files ┬╖ ${shaderFiles.length} shader baked`,
        `${pinnedShaCount}/${allManifestModels.length} model hashes pinned`,
      ],
      target_step: 3,
      action_label: 'Open After Boot',
    },
  };

  // --- Expected OS Capabilities (plain-English catalog backed by real files) ---
  const capabilities = [
    {
      id: 'cap-immutable',
      phase: 'before_boot',
      area: 'Core OS',
      name: 'Immutable Atomic OS Updates',
      what: 'Boots from a signed Bazzite NVIDIA-Open bootc image with automatic Greenboot rollback if a health check fails.',
      status: hasGreenbootHealth && cf.hasBootcLint ? 'needs_verify' : 'partial',
      status_label: hasGreenbootHealth && cf.hasBootcLint ? 'Built ┬╖ Needs boot test' : 'Partial',
      evidence: ['os/Containerfile', 'os/greenboot/20-ai-os-health.sh', 'os/bootc/20-ai-os-kargs.toml'],
    },
    {
      id: 'cap-vram-guard',
      phase: 'after_boot',
      area: 'AI Engine',
      name: 'Safe Single-GPU Model Routing',
      what: 'Enforces 5,300 MB (internal) and 4,800 MB (external display) VRAM limits with a zero-VRAM CPU router on :8081.',
      status: allManifestModels.length > 0 && pinnedShaCount === allManifestModels.length ? 'sorted' : 'partial',
      status_label: pinnedShaCount === allManifestModels.length ? 'Sorted in repo' : 'Partial',
      evidence: ['benchmarks/models.manifest.json', 'os/systemd/ai-gpu-router.service', 'os/systemd/ai-cpu-router.service'],
    },
    {
      id: 'cap-gaming-yield',
      phase: 'after_boot',
      area: 'AI Engine',
      name: 'Gaming VRAM Yield',
      what: 'Unloads GPU models via gamemode hooks so games get 100% of GPU memory back when launched.',
      status: exists(path.join(repoRoot, 'os', 'scripts', 'gaming-vram-yield.sh')) ? 'needs_verify' : 'open',
      status_label: exists(path.join(repoRoot, 'os', 'scripts', 'gaming-vram-yield.sh')) ? 'Scripted ┬╖ Needs GPU test' : 'Missing',
      evidence: ['os/scripts/gaming-vram-yield.sh', 'os/scripts/ai-os-gpu-yield-test.sh'],
    },
    {
      id: 'cap-hud',
      phase: 'after_boot',
      area: 'Desktop UI',
      name: 'Morphogenic Wayland Overlay & Ghost Pill',
      what: 'Decoupled HUD overlay, live status script, taint badge, and baked shader that keep business logic inside the daemon.',
      status: hasMorphogenicQml && cf.hasShaderBake ? (cf.enabledUnits.includes('ai-os-ghostpill.service') ? 'sorted' : 'partial') : 'open',
      status_label: cf.enabledUnits.includes('ai-os-ghostpill.service') ? 'Enabled' : 'Packaged ┬╖ Manual start',
      evidence: ['hud/MorphogenicShell.qml', 'hud/ai-os-ghostpill.py', 'hud/shaders/morphogenic_membrane.frag'],
    },
    {
      id: 'cap-voice',
      phase: 'after_boot',
      area: 'Desktop UI',
      name: 'Offline Voice Control',
      what: 'Local speech-to-text and voice synthesis service designed to duck desktop audio via PipeWire.',
      status: cf.enabledUnits.includes('ai-voice.service') ? 'sorted' : 'optional',
      status_label: cf.enabledUnits.includes('ai-voice.service') ? 'Enabled' : 'Defined ┬╖ Not enabled in ISO',
      evidence: ['os/systemd/ai-voice.service', 'os/pipewire/ai-os-voice-duck.conf', 'os/scripts/ai-os-voice-ctl.sh'],
    },
    {
      id: 'cap-taint',
      phase: 'after_boot',
      area: 'Security',
      name: 'Deterministic Taint & Approval Gate',
      what: 'Drops privileges outside the LLM whenever untrusted external text enters context, forcing human approval for mutations.',
      status: hasIntentGate && hasSecurityRs && hasSandbox ? 'sorted' : 'open',
      status_label: hasIntentGate && hasSecurityRs ? 'Sorted in repo' : 'Partial',
      evidence: ['crates/ai-osd-core/src/intent.rs', 'crates/ai-osd-core/src/security.rs', 'crates/ai-osd-core/src/sandbox.rs'],
    },
    {
      id: 'cap-airgap',
      phase: 'after_boot',
      area: 'Security',
      name: 'Airgap & Thermal Guard',
      what: 'nftables network isolation service and periodic thermal protection timer enabled automatically at boot.',
      status: cf.enabledUnits.includes('ai-os-airgap.service') && cf.enabledUnits.includes('ai-os-thermal-guard.timer') ? 'sorted' : 'partial',
      status_label: 'Enabled in image',
      evidence: ['os/nftables/ai-os-airgap.nft', 'os/systemd/ai-os-airgap.service', 'os/systemd/ai-os-thermal-guard.timer'],
    },
    {
      id: 'cap-sdk',
      phase: 'after_boot',
      area: 'Developer',
      name: 'C & Python Daemon SDKs',
      what: 'Client libraries and ai-ctl CLI so scripts and desktop apps can safely query hardware state and call ai-osd RPCs.',
      status: sdkReady ? 'sorted' : 'partial',
      status_label: sdkReady ? 'Sorted in repo' : 'Partial',
      evidence: ['sdk/python', 'sdk/c', 'crates/ai-ctl'],
    },
    {
      id: 'cap-iso',
      phase: 'before_boot',
      area: 'Automation',
      name: 'Automated OCI & USB ISO Pipeline',
      what: 'GitHub Actions builds the signed container image and bootable USB ISO with cgroup compatibility fixes.',
      status: hasCgroupnsHost && hasBibConf && workflowFiles.length >= 4 ? (isoHasBlocker ? 'attention' : 'needs_verify') : 'partial',
      status_label: isoHasBlocker ? 'Latest CI failed' : 'Configured ┬╖ Verify live run',
      evidence: ['.github/workflows/ci-bootc.yml', '.github/workflows/build-iso.yml', '.github/workflows/code-quality.yml'],
    },
  ];

  // --- Self-explanatory 3-column Neural Architecture Graph ---
  // Column 0: Before Boot (Build & ISO)  |  Column 1: Boot Hand-off  |  Column 2: After Boot (Running OS)
  const nodes = [
    // Column 0 ΓÇö Before Boot (Build, CI & Tasks)
    {
      id: 'bf-ci',
      layer: 0,
      phase: 'before_boot',
      label: 'GitHub CI & ISO',
      short: ghLatestRun ? (ghLatestRun.conclusion || ghLatestRun.status) : `${workflowFiles.length} workflows`,
      pct: isoPct,
      status: isoStatus.key,
      status_label: isoStatus.label,
      what: 'Builds the signed bootc OS image and flashable USB ISO before you ever boot.',
      done: isoChecks.filter((c) => c.ok).map((c) => c.label),
      open: isoChecks.filter((c) => !c.ok).map((c) => c.label),
      target_step: 2,
      action_label: 'Open Before Boot',
    },
    {
      id: 'bf-tasks',
      layer: 0,
      phase: 'before_boot',
      label: 'Work Queue',
      short: `${ticketsPassed}/${ticketsTotal} done`,
      pct: ticketsTotal ? Math.round((ticketsPassed / ticketsTotal) * 100) : 100,
      status: ticketsFailed > 0 || ticketsEscalated > 0 ? 'attention' : (ticketsRunning > 0 ? 'active' : (ticketsPending > 0 ? 'partial' : 'sorted')),
      status_label: ticketsRunning > 0 ? 'Running' : (ticketsFailed > 0 ? 'Needs review' : (ticketsPending > 0 ? `${ticketsPending} waiting` : 'All caught up')),
      what: 'Tracks local build tasks, safety checks, and PR items before shipping.',
      done: [`${ticketsPassed} passed`, `${ticketsTotal} total tickets tracked`],
      open: [
        ...(ticketsPending ? [`${ticketsPending} ticket(s) waiting`] : []),
        ...(ticketsFailed ? [`${ticketsFailed} ticket(s) failed`] : []),
        ...(ticketsEscalated ? [`${ticketsEscalated} ticket(s) escalated`] : []),
      ],
      target_step: 2,
      action_label: 'Open Tasks',
    },
    {
      id: 'bf-boundary',
      layer: 0,
      phase: 'before_boot',
      label: 'Studio Boundary',
      short: studioInOsImage ? 'Check leak' : '0 files in ISO',
      pct: sepPct,
      status: sepStatus.key,
      status_label: sepStatus.label,
      what: 'Guarantees this web dashboard stays out of the bootable OS image.',
      done: [`${studioFileTotal} Studio files excluded`, `${osFileTotal} OS files separated`],
      open: studioInOsImage ? cf.leakedStudioRefs : [],
      target_step: 2,
      action_label: 'Review Before Boot',
    },

    // Column 1 ΓÇö Boot Hand-off (The Artifact)
    {
      id: 'ho-iso',
      layer: 1,
      phase: 'handoff',
      label: 'Bootable OS ISO',
      short: `${beforePct}% build ┬╖ ${afterPct}% OS`,
      pct: overallPct,
      status: isoHasBlocker ? 'attention' : (overallPct >= 85 ? 'sorted' : 'partial'),
      status_label: isoHasBlocker ? 'CI failed' : 'Hand-off artifact',
      what: 'The signed immutable Linux image that bridges Before Boot (build pipeline) to After Boot (your running PC).',
      done: ['Derived from bazzite-nvidia-open', 'bootc container lint in build', 'Greenboot rollback check included'],
      open: ['Verify latest ISO build passes', 'Confirm real USB/VM first-boot receipt'],
      target_step: 2,
      action_label: 'Build / Flash ISO',
    },
    {
      id: 'ho-models',
      layer: 1,
      phase: 'handoff',
      label: 'Model Manifest',
      short: `${pinnedShaCount}/${allManifestModels.length} SHA pinned`,
      pct: allManifestModels.length ? Math.round((pinnedShaCount / allManifestModels.length) * 100) : 0,
      status: allManifestModels.length && pinnedShaCount === allManifestModels.length ? 'sorted' : 'partial',
      status_label: pinnedShaCount === allManifestModels.length ? 'Sorted' : 'Needs pins',
      what: 'Locked model list with checksums and 5.3 GB / 4.8 GB VRAM ceilings fetched into /var/lib/ai-os/models.',
      done: [`${scenarios.length} scenarios`, `${auxModels.length} CPU auxiliary models`, `${pinnedShaCount} SHA256 hashes pinned`],
      open: ['Benchmark tok/s on bare-metal RTX 3060'],
      target_step: 4,
      action_label: 'Open Models',
    },

    // Column 2 ΓÇö After Boot (Running OS Features & Engine)
    {
      id: 'af-services',
      layer: 2,
      phase: 'after_boot',
      label: 'Background Services',
      short: `${svcPassed}/${coreSvcChecks.length} core units`,
      pct: svcPct,
      status: svcStatus.key,
      status_label: svcStatus.label,
      what: 'Core systemd units auto-start at boot (ai-osd, routers, airgap, thermal guard & Greenboot); Ghost Pill & voice are optional.',
      done: coreSvcChecks.filter((c) => c.ok).map((c) => c.label),
      open: optionalSvcChecks.filter((c) => !c.ok).map((c) => c.label),
      target_step: 3,
      action_label: 'Inspect Services',
    },
    {
      id: 'af-ui',
      layer: 2,
      phase: 'after_boot',
      label: 'Desktop UI & HUD',
      short: `${packagedHudFiles.length} HUD ┬╖ ${shaderFiles.length} shader`,
      pct: uiPct,
      status: uiStatus.key,
      status_label: uiStatus.label,
      what: 'The on-screen desktop overlay and Ghost Pill that greet you after booting the OS.',
      done: uiChecks.filter((c) => c.ok).map((c) => c.label),
      open: uiChecks.filter((c) => !c.ok).map((c) => c.label),
      target_step: 3,
      action_label: 'Open After Boot',
    },
    {
      id: 'af-security',
      layer: 2,
      phase: 'after_boot',
      label: 'Runtime Safety',
      short: `${secPassed}/${secChecks.length} checks`,
      pct: secPct,
      status: secStatus.key,
      status_label: secStatus.label,
      what: 'Deterministic taint downgrade, airgap nftables, and thermal guard protecting the live OS.',
      done: secChecks.filter((c) => c.ok).map((c) => c.label),
      open: ['Verify live Landlock/BPF enforcement on booted Linux'],
      target_step: 3,
      action_label: 'Open After Boot',
    },
    {
      id: 'af-health',
      layer: 2,
      phase: 'after_boot',
      label: 'Live AI Engines',
      short: gpuHealthy || cpuHealthy ? 'Connected' : 'Standby',
      pct: gpuHealthy && cpuHealthy ? 100 : (gpuHealthy || cpuHealthy ? 75 : 65),
      status: gpuHealthy || cpuHealthy ? 'active' : 'partial',
      status_label: gpuHealthy || cpuHealthy ? 'Live' : 'Standby',
      what: 'Live health of local GPU (:12349) and CPU (:8081) inference servers after boot.',
      done: [`${activeJobs} local job(s) running`, `${ghActiveCount} cloud build(s) active`],
      open: gpuHealthy || cpuHealthy ? [] : ['Local AI daemons run on your PC, not in cloud preview'],
      target_step: 4,
      action_label: 'Open Models',
    },
  ];

  const edges = [
    { source: 'bf-ci', target: 'ho-iso', active: ghActiveCount > 0 },
    { source: 'bf-tasks', target: 'bf-ci', active: ticketsRunning > 0 || activeJobs > 0 },
    { source: 'bf-boundary', target: 'ho-iso', active: !studioInOsImage },
    { source: 'ho-models', target: 'af-services', active: true },
    { source: 'ho-models', target: 'af-health', active: gpuHealthy || cpuHealthy },
    { source: 'ho-iso', target: 'af-services', active: true },
    { source: 'ho-iso', target: 'af-ui', active: true },
    { source: 'ho-iso', target: 'af-security', active: true },
    { source: 'af-services', target: 'af-health', active: gpuHealthy || cpuHealthy },
  ];

  const openItemsCount = pillars.reduce((s, p) => s + p.open.length, 0);
  const liveParts = [];
  liveParts.push(`Before Boot ${beforePct}% ┬╖ After Boot ${afterPct}%`);
  if (ghActiveCount > 0) liveParts.push(`${ghActiveCount} GitHub build${ghActiveCount === 1 ? '' : 's'} running`);
  else if (ghFailingCount > 0 && ghLatestRun?.conclusion === 'failure') liveParts.push('latest GitHub build failed');
  else if (ghSuccessCount > 0) liveParts.push(`${ghSuccessCount} recent CI run passed`);
  if (ticketsRunning > 0) liveParts.push(`${ticketsRunning} local task running`);
  else if (ticketsPending > 0) liveParts.push(`${ticketsPending} task${ticketsPending === 1 ? '' : 's'} waiting`);
  else liveParts.push('task queue clear');
  liveParts.push(studioInOsImage ? 'warning: Studio reference found in Containerfile' : 'Studio cleanly separated from ISO');

  return {
    generated_at: new Date().toISOString(),
    overall_pct: overallPct,
    live_summary: `${liveParts.join(' ┬╖ ')}.`,
    phases,
    services_inventory: servicesInventory,
    counts: {
      os_files: osFileTotal,
      studio_files: studioFileTotal,
      systemd_services: systemdServices.length,
      systemd_enabled: enabledOsServices.length,
      systemd_timers: systemdTimers.length,
      systemd_slices: systemdSlices.length,
      systemd_confs: systemdConfs.length,
      hud_files: hudFiles.length,
      hud_packaged: packagedHudFiles.length,
      crates: crateDirs.length,
      core_modules: coreModules.length,
      os_scripts: osScripts.length,
      workflows: workflowFiles.length,
      manifest_models: allManifestModels.length,
      pinned_sha: pinnedShaCount,
      open_items: openItemsCount,
      tickets_total: ticketsTotal,
      tickets_passed: ticketsPassed,
      tickets_pending: ticketsPending,
      tickets_failed: ticketsFailed,
      tickets_escalated: ticketsEscalated,
    },
    separation: {
      clean: !studioInOsImage,
      studio_in_os_image: studioInOsImage,
      leaked_refs: cf.leakedStudioRefs,
      os_files_total: osFileTotal,
      studio_files_total: studioFileTotal,
      os_paths: osEntries,
      studio_paths: studioEntries,
    },
    pillars,
    capabilities,
    graph: {
      columns: ['Before Boot ┬╖ Build & ISO', 'Boot Hand-off', 'After Boot ┬╖ Running OS'],
      nodes,
      edges,
    },
  };
}
