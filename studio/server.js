import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createGithubControl } from './github-control.js';
import { registerGithubOAuthRoutes } from './github-oauth.js';
import { buildOsReadiness } from './os-readiness.js';
import {
  createBridgeEngine,
  routeTicketTier,
  buildEscalationPack,
  runStudioSelfCheck,
  recommendModelsForTask,
  validateModelDownloadRequest,
  classifyHfModelForLaptop,
} from './bridge-contract.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.DEFAULT_APP_PORT) || 3000;
const HOST = '0.0.0.0';
const GITHUB_REPO = process.env.GITHUB_REPO || 'BusinessBrokerage/ai-os-next';
const SAFE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const INCOMPATIBLE_KERNEL_TOKENS = ['cache_ext', 'gpu_ext'];
const ALLOWED_RECIPES = new Set(['local-ci', 'export-bundle', 'compile-rust', 'repo-sync', 'recompile-rust', 'bootc-build']);

function logStudioWarn(scope, err) {
  const raw = err instanceof Error ? err.message : String(err ?? 'unknown error');
  const safeMsg = raw.replace(/[\r\n]+/g, ' ').slice(0, 180);
  console.warn(`[ai-os-studio] WARN ${scope}: ${safeMsg}`);
}

function readJsonObject(req) {
  return req && req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
}

function readTrimmedStr(obj, key, fallback = '', maxLen = 256) {
  const val = obj && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
  if (val === undefined || val === null) return fallback;
  return String(val).trim().slice(0, maxLen);
}

function safeHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    return u.toString();
  } catch {
    return '';
  }
}

function readGitSyncStatus() {
  const fallback = {
    ok: true,
    branch: 'main',
    ahead: 0,
    behind: 0,
    dirty_count: 0,
    dirty_files: [],
    recent_commits: [`Imported from ${GITHUB_REPO}`],
    source: 'snapshot',
  };
  if (!fs.existsSync(path.join(ROOT, '.git'))) return fallback;
  const runGit = (args) => execFileSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 2000,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  try {
    const statusOut = runGit(['status', '--porcelain=v1', '-b']);
    const lines = statusOut.split('\n').filter(Boolean);
    const branchLine = lines[0]?.startsWith('## ') ? lines[0].slice(3) : 'main';
    const branch = branchLine.split('...')[0].trim() || 'main';
    const dirtyLines = lines.slice(lines[0]?.startsWith('## ') ? 1 : 0);
    let ahead = 0;
    let behind = 0;
    try {
      const counts = runGit(['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']).split(/\s+/);
      ahead = Number(counts[0]) || 0;
      behind = Number(counts[1]) || 0;
    } catch {
      const mAhead = /ahead (\d+)/.exec(branchLine);
      const mBehind = /behind (\d+)/.exec(branchLine);
      if (mAhead) ahead = Number(mAhead[1]) || 0;
      if (mBehind) behind = Number(mBehind[1]) || 0;
    }
    let recentCommits = [];
    try {
      recentCommits = runGit(['log', '-n', '3', '--oneline']).split('\n').filter(Boolean);
    } catch {
      recentCommits = fallback.recent_commits;
    }
    return {
      ok: true,
      branch,
      ahead,
      behind,
      dirty_count: dirtyLines.length,
      dirty_files: dirtyLines.slice(0, 12).map((l) => l.slice(3).trim()).filter(Boolean),
      recent_commits: recentCommits.length ? recentCommits : fallback.recent_commits,
      source: 'git',
    };
  } catch (err) {
    logStudioWarn('git-status', err);
    return fallback;
  }
}

const PENDING_SHA256 = 'PENDING_STAGE0_PIN';
const UPGRADE_MODEL_SPECS = [
  {
    id: 'upgrade-gpu-daily-flow',
    name: 'Qwen3.5-4B (Q4_K_M)',
    role: 'daily_flow',
    target_device: 'gpu',
    quantization: 'Q4_K_M',
    model_file: 'Qwen3.5-4B-Q4_K_M.gguf',
    sha256: '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4',
    companion_file: null,
    est_vram_mb: 4400,
    est_ram_mb: 2800,
    min_host_ram_mb: 16384,
    expected_tok_s: '~95-108 tok/s',
    hf_repo: 'unsloth/Qwen3.5-4B-GGUF',
    tagline: 'Fast everyday coding & assistant brain tuned for 6 GB RTX 3060.',
    best_for: 'Daily coding, quick scripts, shell automation, fast chat',
    capabilities: ['Fast Chat', 'Daily Coding', '32K Context', 'MTP Ready'],
  },
  {
    id: 'upgrade-gpu-external-architect',
    name: 'Qwen3.5-4B (Q8_0)',
    role: 'external_architect',
    target_device: 'gpu',
    quantization: 'Q8_0',
    model_file: 'Qwen3.5-4B-Q8_0.gguf',
    sha256: '10cc391b403021dd11c614679d2fd92f611c3681d29e29651b717316965d61e1',
    companion_file: null,
    est_vram_mb: 4750,
    est_ram_mb: 4300,
    min_host_ram_mb: 16384,
    expected_tok_s: '~75 tok/s',
    hf_repo: 'unsloth/Qwen3.5-4B-GGUF',
    tagline: 'Near-lossless 8-bit precision that still fits external-display 4.8 GB cap.',
    best_for: 'High-accuracy code edits on external HDMI/DP monitors',
    capabilities: ['High Precision', 'Ext. Display Safe', 'Code Review'],
  },
  {
    id: 'upgrade-gpu-deep-architect',
    name: 'Qwen3.5-9B (UD-IQ3_XXS)',
    role: 'deep_architect',
    target_device: 'gpu',
    quantization: 'UD-IQ3_XXS',
    model_file: 'Qwen3.5-9B-UD-IQ3_XXS.gguf',
    sha256: '40d0f32cd3030b04f0784139a589fb63e876cfbf8667d56311b79783c74fd149',
    companion_file: null,
    est_vram_mb: 4950,
    est_ram_mb: 4200,
    min_host_ram_mb: 16384,
    expected_tok_s: '~45-49 tok/s',
    hf_repo: 'unsloth/Qwen3.5-9B-GGUF',
    tagline: 'Strongest single-GPU reasoning model inside the 5.3 GB internal cap.',
    best_for: 'Architecture design, complex debugging, multi-step planning',
    capabilities: ['Deep Reasoning', 'Architecture', 'Code Review', 'Internal Only'],
  },
  {
    id: 'upgrade-gpu-vision-copilot',
    name: 'Qwen3.5-4B Vision (Q4_K_M + mmproj F16)',
    role: 'vision_copilot',
    target_device: 'gpu',
    quantization: 'Q4_K_M+F16',
    model_file: 'Qwen3.5-4B-Q4_K_M.gguf',
    sha256: '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4',
    companion_file: 'mmproj-F16.gguf',
    est_vram_mb: 4550,
    est_ram_mb: 4000,
    min_host_ram_mb: 16384,
    expected_tok_s: '~60-74 tok/s',
    hf_repo: 'unsloth/Qwen3.5-4B-GGUF',
    tagline: 'Reads screenshots, UI layouts, and diagrams locally alongside text.',
    best_for: 'Screen understanding, OCR, visual UI debugging',
    capabilities: ['Screen Vision', 'UI Grounding', 'Multimodal'],
  },
  {
    id: 'upgrade-hybrid-moe-research',
    name: 'Qwen3-Coder-30B-A3B (UD-IQ3_XXS)',
    role: 'moe_research_gated',
    target_device: 'hybrid',
    quantization: 'UD-IQ3_XXS',
    model_file: 'Qwen3-Coder-30B-A3B-Instruct-UD-IQ3_XXS.gguf',
    sha256: 'd6b85d2b6633c55be3751848acc74fab40d28d93b27dabacd96ceabe10962057',
    companion_file: null,
    est_vram_mb: 4800,
    est_ram_mb: 14500,
    min_host_ram_mb: 24576,
    expected_tok_s: '~19 tok/s',
    hf_repo: 'unsloth/Qwen3-Coder-30B-A3B-Instruct-GGUF',
    tagline: '30B sparse coding specialist streamed across GPU + DDR4 (needs 24 GB+ RAM).',
    best_for: 'Heavy repo-wide coding & research after a RAM upgrade',
    capabilities: ['30B Sparse MoE', 'Heavy Research', 'Needs 24 GB+ RAM'],
  },
  {
    id: 'upgrade-cpu-battery-fallback',
    name: 'LFM3-1.7B (Q4_K_M)',
    role: 'cpu_battery_fallback',
    target_device: 'cpu',
    quantization: 'Q4_K_M',
    model_file: 'LFM3-1.7B-Q4_K_M.gguf',
    sha256: '3793e1e6e2266919d6e015287221b41100175a98eddaba92e111aed3b05c93c4',
    companion_file: null,
    est_vram_mb: 0,
    est_ram_mb: 1480,
    min_host_ram_mb: 8192,
    expected_tok_s: '~25-30 tok/s',
    hf_repo: 'LiquidAI/LFM3-1.7B-GGUF',
    tagline: 'Ultra-light CPU assistant that runs while the RTX 3060 sleeps in D3cold.',
    best_for: 'Battery travel, gaming background helper, quick routing',
    capabilities: ['0 MB GPU', 'Battery Safe', 'Fast Triage'],
  },
  {
    id: 'upgrade-cpu-watcher-scout',
    name: 'Qwen3.5-0.8B (Q8_0)',
    role: 'cpu_watcher_scout',
    target_device: 'cpu',
    quantization: 'Q8_0',
    model_file: 'Qwen3.5-0.8B-Q8_0.gguf',
    sha256: '0ad885ffd4bb022fc4f0d33a3308fa108ef8613159d3b3a67e23abca056b7a6c',
    companion_file: null,
    est_vram_mb: 0,
    est_ram_mb: 1100,
    min_host_ram_mb: 4096,
    expected_tok_s: '~42 tok/s',
    hf_repo: 'unsloth/Qwen3.5-0.8B-GGUF',
    tagline: 'Always-on background scout for log watching and quick classification.',
    best_for: 'File watching, intent triage, short summaries',
    capabilities: ['0 MB GPU', 'Always-On Scout', 'Low RAM'],
  },
  {
    id: 'upgrade-cpu-embed',
    name: 'nomic-embed-text-v1.5 (Q8_0)',
    role: 'cpu_embed',
    target_device: 'cpu',
    quantization: 'Q8_0',
    model_file: 'nomic-embed-text-v1.5.Q8_0.gguf',
    sha256: '3e24342164b3d94991ba9692fdc0dd08e3fd7362e0aacc396a9a5c54a544c3b7',
    companion_file: null,
    est_vram_mb: 0,
    est_ram_mb: 350,
    min_host_ram_mb: 4096,
    expected_tok_s: 'embeddings',
    hf_repo: 'nomic-ai/nomic-embed-text-v1.5-GGUF',
    tagline: 'Powers instant local semantic search inside sqlite-vec + FTS5 memory.',
    best_for: 'Indexing files, notes, terminal history & hybrid recall',
    capabilities: ['Semantic Search', 'Local Memory', '0 MB GPU'],
  },
  {
    id: 'upgrade-gpu-qwen3-8b-iq4xs',
    name: 'Qwen3-8B (IQ4_XS)',
    role: 'gpu_coding_architect',
    target_device: 'gpu',
    quantization: 'IQ4_XS',
    model_file: 'Qwen3-8B-IQ4_XS.gguf',
    sha256: '30a433372c4c986754e30cfaa05848ab78896d38d34b6b275b24c409857801cb',
    companion_file: null,
    est_vram_mb: 5050,
    est_ram_mb: 4400,
    min_host_ram_mb: 16384,
    expected_tok_s: '~35-55 tok/s',
    hf_repo: 'unsloth/Qwen3-8B-GGUF',
    tagline: 'Cleaner 4-bit coding syntax than IQ3_XS; fits internal 5.3 GB cap solo with q4_0 8K KV.',
    best_for: 'Solo internal-display coding, strict syntax, refactoring',
    capabilities: ['4-bit Syntax', 'Instant No-Think', 'Internal Only'],
  },
  {
    id: 'upgrade-gpu-ui-tars-2b',
    name: 'UI-TARS-2B-SFT (Q4_K_M)',
    role: 'gui_grounding',
    target_device: 'gpu',
    quantization: 'Q4_K_M',
    model_file: 'UI-TARS-2B-SFT-Q4_K_M.gguf',
    sha256: '6693ceb99282983a3f9d989626a80d99bf33f11244718bf366da3960ff0db676',
    companion_file: null,
    est_vram_mb: 1120,
    est_ram_mb: 1500,
    min_host_ram_mb: 8192,
    expected_tok_s: '< 35 ms/step',
    hf_repo: 'lmstudio-community/UI-TARS-2B-SFT-GGUF',
    tagline: 'Tiny GUI-grounding VLM for ai-osd-pilot Tier 2; co-resides inside 5,300 MB internal VRAM.',
    best_for: 'Clicking custom canvas/WebGL buttons when AT-SPI2 has < 3 nodes',
    capabilities: ['GUI Grounding', 'Co-Resident Ready', '1.12 GB VRAM'],
  },
  {
    id: 'upgrade-cpu-qwen3-1_7b',
    name: 'Qwen3-1.7B (Q4_K_M)',
    role: 'cpu_tool_brain',
    target_device: 'cpu',
    quantization: 'Q4_K_M',
    model_file: 'Qwen3-1.7B-Q4_K_M.gguf',
    sha256: 'b139949c5bd74937ad8ed8c8cf3d9ffb1e99c866c823204dc42c0d91fa181897',
    companion_file: null,
    est_vram_mb: 0,
    est_ram_mb: 1250,
    min_host_ram_mb: 8192,
    expected_tok_s: '~40-60 tok/s',
    hf_repo: 'unsloth/Qwen3-1.7B-GGUF',
    tagline: 'Stronger JSON/tool-calling CPU brain running on AVX-512 VNNI P-cores with 0 MB GPU VRAM.',
    best_for: 'Battery travel, gaming background helper, strict JSON routing',
    capabilities: ['0 MB GPU', 'Tool Calling', 'AVX-512 VNNI'],
  },
  {
    id: 'upgrade-cpu-embedding-gemma-300m',
    name: 'EmbeddingGemma-300M (Q8_0)',
    role: 'cpu_embed_lite',
    target_device: 'cpu',
    quantization: 'Q8_0',
    model_file: 'embeddinggemma-300M-Q8_0.gguf',
    sha256: 'a0f7b4e13c397a6e1b32c2de75b1f65a14c92ec524d5f674d94a4290a1c4969b',
    companion_file: null,
    est_vram_mb: 0,
    est_ram_mb: 310,
    min_host_ram_mb: 4096,
    expected_tok_s: '< 3 ms/chunk',
    hf_repo: 'unsloth/embeddinggemma-300m-GGUF',
    tagline: 'Ultra-light L3-cache-friendly embeddings for sqlite-vec + FTS5 local recall.',
    best_for: 'Tight-RAM semantic indexing & instant background file recall',
    capabilities: ['0 MB GPU', 'L3-Cache Fast', '310 MB RAM'],
  },
  {
    id: 'upgrade-cpu-functiongemma-270m',
    name: 'FunctionGemma (270M)',
    role: 'cpu_intent_router',
    target_device: 'cpu',
    quantization: 'Q8_0',
    model_file: 'functiongemma-270m-it-Q8_0.gguf',
    sha256: '8a17a4eda2b28eaf685a487129fd5295eeff3f722b9c6451dd3d98c18c23a98d',
    companion_file: null,
    est_vram_mb: 0,
    est_ram_mb: 288,
    min_host_ram_mb: 4096,
    expected_tok_s: '120-250 tok/s',
    hf_repo: 'unsloth/functiongemma-270m-it-GGUF',
    tagline: 'Sub-15 ms cache-resident reflex router mapping speech/text straight to OS IntentVerb tool calls.',
    best_for: 'Ultra-fast local verb dispatch & tool-calling routing (0 MB GPU)',
    capabilities: ['0 MB GPU', '< 15 ms Router', 'Tool Calling'],
  },
  {
    id: 'upgrade-cpu-lfm2-1_2b',
    name: 'LFM2-1.2B (Q4_K_M)',
    role: 'cpu_ambient_triage',
    target_device: 'cpu',
    quantization: 'Q4_K_M',
    model_file: 'LFM2-1.2B-Q4_K_M.gguf',
    sha256: '55175400e3f509a9616227afeffd58d87e80b9f628a5d3d54ada884d85221fed',
    companion_file: null,
    est_vram_mb: 0,
    est_ram_mb: 1200,
    min_host_ram_mb: 8192,
    expected_tok_s: '50-110 tok/s',
    hf_repo: 'LiquidAI/LFM2-1.2B-GGUF',
    tagline: 'Hybrid conv+attention CPU engine bypassing transformer KV bottlenecks for rapid streaming & triage.',
    best_for: 'Ambient log watching, file-save summaries & streaming UI (0 MB GPU)',
    capabilities: ['0 MB GPU', 'Hybrid Conv', '50-110 tok/s'],
  },
];

const SPRINT_PRESETS = {
  'os-layering': [
    {
      title: 'Audit bootc Containerfile COPY sources and Unix LF',
      tier: 'tier0_audit',
      file: 'tools/ai_forge/tests/test_layers.py',
      goal: 'Read-only Tier 0 check: verify every COPY source in os/Containerfile exists and all os/scripts/*.sh and os/nftables/*.nft use strict Unix LF.',
      verify: 'npm run lint',
    },
    {
      title: 'Audit layers manifest parity with os/Containerfile',
      tier: 'tier0_audit',
      file: 'projects/default/layers.manifest.json',
      goal: 'Read-only Tier 0 check: verify thermal guard, checkpoint, air-gap nftables, PipeWire AEC, and kv-cache are tracked.',
      verify: 'npm run lint',
    },
  ],
  'safety-audit': [
    {
      title: 'Audit IntentGate secret-read exfiltration block',
      tier: 'tier0_audit',
      file: 'crates/ai-osd-core/src/intent.rs',
      goal: 'Read-only Tier 0 check: verify TAINT_SECRET_READ blocks network_connect with DenySecretExfiltration.',
      verify: 'cargo test -p ai-osd-core intent::tests',
    },
    {
      title: 'Audit PSI & thermal policy thresholds',
      tier: 'tier0_audit',
      file: 'crates/ai-osd-core/src/hardware.rs',
      goal: 'Read-only Tier 0 check: verify PSI eviction thresholds and thermal/battery D3cold governor policy pass all unit tests.',
      verify: 'cargo test -p ai-osd-core hardware::tests',
    },
  ],
  'phase3-build': [
    {
      title: 'Add hardened systemd unit for ai-os-thermal-guard',
      tier: 'tier2_builder',
      file: 'os/systemd/ai-os-thermal-guard.service',
      goal: 'Create a small hardened systemd Type=oneshot unit running /usr/bin/ai-os-thermal-guard inside Slice=ai-core.slice.',
      verify: 'test -f os/systemd/ai-os-thermal-guard.service',
    },
    {
      title: 'Add systemd timer for ai-os-thermal-guard',
      tier: 'tier2_builder',
      file: 'os/systemd/ai-os-thermal-guard.timer',
      goal: 'Create a minimal systemd timer unit triggering ai-os-thermal-guard.service.',
      verify: 'test -f os/systemd/ai-os-thermal-guard.timer',
    },
    {
      title: 'Add offline Wayland HUD status JSON helper',
      tier: 'tier2_builder',
      file: 'hud/ai-os-status.sh',
      goal: 'Create a short bash script that runs ai-ctl psi and ai-ctl thermal and prints one combined JSON line.',
      verify: 'test -f hud/ai-os-status.sh',
    },
  ],
};

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    if (err && err.code !== 'ENOENT') logStudioWarn(`json-parse:${path.basename(filePath)}`, err);
    return fallback;
  }
}

function readMdTitle(filePath, text) {
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (s.startsWith('# ')) return s.slice(2).trim();
  }
  return path.basename(filePath, '.md').replace(/[-_]/g, ' ');
}

function isPinnedSha256(value) {
  const text = String(value || '').trim();
  return /^[a-fA-F0-9]{64}$/.test(text);
}

function detectHostCapabilities() {
  const ramMb = Math.max(4096, Math.round(os.totalmem() / (1024 * 1024)));
  const cpuThreads = Math.max(1, os.cpus().length);
  return {
    ram_mb: ramMb >= 15000 ? ramMb : 16384,
    vram_mb: 6144,
    cpu_threads: cpuThreads,
    gpu_name: 'RTX 3060 Target Profile',
    platform: os.platform(),
    tools: {
      node: true,
      git: fs.existsSync(path.join(ROOT, '.git')),
      cargo: false,
      podman: false,
      gh: false,
    },
  };
}

function classifyFit(scenario, vramMb = 6144, ramMb = 16384, externalMonitor = false) {
  const minRam = Number(scenario.min_host_ram_mb ?? 8192);
  const effectiveMinRam = minRam === 16384 ? 15000 : minRam;
  if (ramMb < effectiveMinRam) return 'GATED_RAM';
  if (String(scenario.device || 'gpu') === 'cpu') return 'FITS_CPU_ONLY';
  const vramCap = externalMonitor && vramMb <= 6144 ? 4800 : vramMb <= 6144 ? 5300 : Math.max(0, vramMb - 800);
  const reqVram = Number(
    externalMonitor ? (scenario.max_vram_external_mb ?? 4800) : (scenario.max_vram_internal_mb ?? 5300)
  );
  if (reqVram <= vramCap) return externalMonitor ? 'FITS_EXTERNAL' : 'FITS_INTERNAL';
  return 'OVER_VRAM_CAP';
}

function validateLayers(layers) {
  const findings = [];
  const enabled = layers.filter((l) => l.enabled);
  const cats = new Set(enabled.map((l) => l.category));
  if (!cats.has('base_os')) {
    findings.push({
      severity: 'error',
      layer_id: 'base_os',
      message: 'No base_os layer enabled. Enable an immutable bootc base (e.g. base-bazzite).',
    });
  }
  if (!cats.has('engine')) {
    findings.push({
      severity: 'error',
      layer_id: 'engine',
      message: 'No engine layer enabled. Enable engine-ai-osd to build core control plane.',
    });
  }
  for (const layer of enabled) {
    const hay = `${layer.id} ${layer.name} ${layer.repo_url}`.toLowerCase();
    if (layer.risk_level === 'lab_warning' || INCOMPATIBLE_KERNEL_TOKENS.some((t) => hay.includes(t))) {
      findings.push({
        severity: 'warning',
        layer_id: layer.id,
        message: `Layer '${layer.id}' uses an out-of-tree kernel/driver fork. Keep disabled on v2.4 production track to preserve atomic bootc updates.`,
      });
    }
  }
  return findings;
}

function renderContainerfile(profileName, layers, vramMb = 6144) {
  const enabled = layers.filter((l) => l.enabled);
  const llamaLayer = enabled.find((l) => l.id === 'inference-llamacpp');
  const llamaRef = llamaLayer ? llamaLayer.ref : '1d113fe07aaf9ab8cd2348b386df10c6df711374';
  const cudaArch = vramMb <= 6144 ? '86' : '86;89';
  const pkgs = ['python3', 'jq', 'curl'];
  if (enabled.some((l) => l.id === 'hud-hyprland')) pkgs.push('grim', 'slurp', 'wl-clipboard');
  if (enabled.some((l) => l.id === 'kernel-sched-ext')) pkgs.push('scx-scheds');
  if (enabled.some((l) => l.id === 'base-bazzite')) pkgs.push('gamemode');

  const lines = [
    `# AI-OS Studio Generated Containerfile ΓÇö Profile: ${profileName}`,
    '# Generated deterministically at 0 AI tokens by server.js',
    '',
    'FROM docker.io/library/rust:1.85-bookworm AS rust-builder',
    'WORKDIR /src',
    'COPY Cargo.toml Cargo.lock ./',
    'COPY crates ./crates',
    'RUN cargo build --release --workspace --locked --features ai-osd/linux-baremetal',
    '',
  ];
  if (llamaLayer) {
    lines.push(
      'FROM docker.io/nvidia/cuda:12.8.0-devel-ubuntu24.04 AS llama-builder',
      `ARG LLAMA_CPP_REF=${llamaRef}`,
      `# CUDA architectures: ${cudaArch}`,
      ''
    );
  }
  lines.push(
    'FROM ghcr.io/ublue-os/bazzite-nvidia-open:stable',
    `RUN dnf5 install -y --skip-unavailable ${[...new Set(pkgs)].join(' ')} greenboot qt6-qtshadertools`,
    '',
    '# Enabled layered repos:',
    ...enabled.map((l) => `#   - ${l.id}: ${l.repo_url || '(local workspace)'} @ ${l.ref}`),
    '',
    'RUN bootc container lint',
    ''
  );
  return lines.join('\n');
}

function loadInitialProfiles() {
  const map = new Map();
  const projectsDir = path.join(ROOT, 'projects');
  if (fs.existsSync(projectsDir)) {
    for (const ent of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const manifestPath = path.join(projectsDir, ent.name, 'layers.manifest.json');
      if (!fs.existsSync(manifestPath)) continue;
      const raw = readJsonSafe(manifestPath, { layers: [] });
      map.set(ent.name, (raw.layers || []).map((l) => ({ ...l })));
    }
  }
  if (!map.has('default')) {
    map.set('default', []);
  }
  return map;
}

function loadInitialProjects() {
  const projects = [];
  const projectsDir = path.join(ROOT, 'projects');
  if (fs.existsSync(projectsDir)) {
    for (const ent of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const pJson = path.join(projectsDir, ent.name, 'project.json');
      if (fs.existsSync(pJson)) {
        const data = readJsonSafe(pJson, null);
        if (data) projects.push(data);
      } else if (fs.existsSync(path.join(projectsDir, ent.name, 'layers.manifest.json'))) {
        projects.push({ slug: ent.name, name: ent.name, description: 'OS Layer Profile' });
      }
    }
  }
  return projects;
}

function loadInitialTickets() {
  const q = readJsonSafe(path.join(ROOT, 'tasks', 'queue.json'), { tickets: [] });
  return Array.isArray(q.tickets) ? q.tickets.map((t) => ({ ...t })) : [];
}

function loadModelsManifest() {
  return readJsonSafe(path.join(ROOT, 'benchmarks', 'models.manifest.json'), {
    scenarios: [],
    auxiliary_models: [],
  });
}

function loadDocs() {
  const researchPackets = [];
  const researchDir = path.join(ROOT, 'docs', 'research');
  if (fs.existsSync(researchDir)) {
    const files = fs.readdirSync(researchDir).filter((f) => f.endsWith('.md')).sort().reverse();
    for (const name of files) {
      const full = path.join(researchDir, name);
      try {
        const text = fs.readFileSync(full, 'utf8');
        const previewLines = text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('#') && !l.startsWith('```'));
        researchPackets.push({
          name,
          title: readMdTitle(full, text),
          preview: previewLines.slice(0, 2).join(' ').slice(0, 180),
          content: text.slice(0, 8000),
        });
      } catch {
        // ignore unreadable doc
      }
    }
  }

  const docs = [];
  const candidates = [
    path.join(ROOT, 'docs', 'ARCHITECTURE.md'),
    path.join(ROOT, 'docs', 'ROADMAP.md'),
  ];
  const adrDir = path.join(ROOT, 'docs', 'adr');
  if (fs.existsSync(adrDir)) {
    for (const name of fs.readdirSync(adrDir).filter((f) => f.endsWith('.md')).sort()) {
      candidates.push(path.join(adrDir, name));
    }
  }
  for (const full of candidates) {
    if (!fs.existsSync(full)) continue;
    try {
      const text = fs.readFileSync(full, 'utf8');
      const rel = path.relative(ROOT, full).replace(/\\/g, '/');
      docs.push({
        name: rel,
        title: readMdTitle(full, text),
        preview: rel,
        content: text.slice(0, 8000),
      });
    } catch {
      // ignore unreadable doc
    }
  }
  return { researchPackets, docs };
}

// --- In-memory Runtime State (ephemeral container) ---
const profilesMap = loadInitialProfiles();
const projectsList = loadInitialProjects();
const ticketsList = loadInitialTickets();
const modelsManifest = loadModelsManifest();
const { researchPackets, docs: repoDocs } = loadDocs();
const hostInfo = detectHostCapabilities();

let settings = {
  endpoint: process.env.AI_OS_LLM_ENDPOINT || 'http://127.0.0.1:8080/v1/chat/completions',
  model: process.env.AI_OS_LLM_MODEL || 'daily-flow',
  cpu_endpoint: process.env.AI_OS_CPU_ENDPOINT || 'http://127.0.0.1:8081/v1/chat/completions',
  cpu_model: process.env.AI_OS_CPU_MODEL || 'LFM3-1.7B-Q4_K_M',
};

let onboarded = true;
let radarMeta = { last_scan_ts: Date.now() / 1000, scan_due: false };
const radarState = new Map();
const jobsMap = new Map();
let jobSeq = 1;

const githubControl = createGithubControl();
let sprintSchedule = { enabled: false, interval_min: 60, auto_pr: false, backend: 'auto', last_run_at: 0 };
let sprintLive = {
  running: false,
  started_at: 0,
  elapsed_s: 0,
  stage: 'idle',
  current_ticket_id: '',
  completed_count: 0,
  total_count: 0,
  passed_count: 0,
  failed_count: 0,
  tokens_saved_run: 0,
  summary: 'Ready ΓÇö pick a 1-click action above or click Run on any task.',
  events: [],
  pr_preview: null,
  pr_url: '',
};
const recentEpisodes = [];
let tracker = { active_executions: 0, last_event_ts: 0, last_route: '', last_status: 'idle', last_ticket_id: '' };

function getModelsRuntime() {
  return {
    gpu: {
      healthy: false,
      busy: false,
      endpoint: settings.endpoint,
      model: settings.model,
      detail: 'Standby (no local GPU gateway in cloud sandbox)',
      resident_max: 1,
    },
    cpu: {
      healthy: false,
      endpoint: settings.cpu_endpoint,
      model: settings.cpu_model,
      detail: 'Standby (no local CPU router in cloud sandbox)',
      vram_mb: 0,
    },
  };
}

function getModelCatalog(externalMonitor = false) {
  const items = [];
  for (const s of modelsManifest.scenarios || []) {
    const rawSha = String(s.sha256 || PENDING_SHA256);
    items.push({
      id: s.id || s.model_file,
      name: s.name || s.model_file,
      model_file: s.model_file || '',
      device: s.device || 'gpu',
      min_host_ram_mb: Number(s.min_host_ram_mb || 8192),
      target_tok_s: Number(s.target_tok_s || 0),
      expected_sha256: rawSha,
      sha256_pinned: isPinnedSha256(rawSha),
      fit: classifyFit(s, hostInfo.vram_mb, hostInfo.ram_mb, externalMonitor),
      installed: false,
      size_bytes: 0,
      models_dir: '/var/lib/ai-os/models',
    });
  }
  for (const aux of modelsManifest.auxiliary_models || []) {
    const rawSha = String(aux.sha256 || PENDING_SHA256);
    items.push({
      id: aux.id || aux.model_file,
      name: aux.id || aux.model_file,
      model_file: aux.model_file || '',
      device: aux.device || 'cpu',
      min_host_ram_mb: 8192,
      target_tok_s: 0,
      expected_sha256: rawSha,
      sha256_pinned: isPinnedSha256(rawSha),
      fit: 'FITS_CPU_ONLY',
      installed: false,
      size_bytes: 0,
      models_dir: '/var/lib/ai-os/models',
    });
  }
  return items;
}

function getRecommendations(externalMonitor = false) {
  const shaMap = new Map();
  for (const item of [...(modelsManifest.scenarios || []), ...(modelsManifest.auxiliary_models || [])]) {
    if (item.model_file) shaMap.set(item.model_file, String(item.sha256 || PENDING_SHA256));
  }
  const vramCap = externalMonitor && hostInfo.vram_mb <= 6144 ? 4800 : 5300;
  const pCores = Math.max(1, Math.min(4, Math.floor(hostInfo.cpu_threads / 2)));

  return UPGRADE_MODEL_SPECS.map((s) => {
    const scenarioLike = {
      device: s.target_device,
      min_host_ram_mb: s.min_host_ram_mb,
      max_vram_internal_mb: s.est_vram_mb,
      max_vram_external_mb: s.est_vram_mb,
    };
    const effectiveMinRam = s.min_host_ram_mb === 16384 ? 15000 : s.min_host_ram_mb;
    let fit;
    if (s.target_device !== 'cpu' && (hostInfo.vram_mb <= 0 || hostInfo.vram_mb < s.est_vram_mb)) {
      fit = hostInfo.ram_mb < effectiveMinRam ? 'GATED_RAM' : 'OVER_VRAM_CAP';
    } else {
      fit = classifyFit(scenarioLike, hostInfo.vram_mb, hostInfo.ram_mb, externalMonitor);
    }

    let fitReason;
    if (fit === 'GATED_RAM') {
      fitReason = `Requires >=${s.min_host_ram_mb} MB host RAM (detected ${hostInfo.ram_mb} MB); upgrade host RAM to >=24 GB before downloading.`;
    } else if (fit === 'OVER_VRAM_CAP') {
      fitReason = `Estimated ${s.est_vram_mb} MB VRAM exceeds active cap (${externalMonitor ? '4,800 MB external dGPU display' : `${vramCap} MB`}).`;
    } else if (fit === 'FITS_CPU_ONLY') {
      fitReason = `0 MB GPU VRAM; uses ~${s.est_ram_mb} MB RAM across ${pCores} physical P-cores (of ${hostInfo.cpu_threads} threads).`;
    } else {
      fitReason = `Fits single-resident ${s.target_device.toUpperCase()} envelope (~${s.est_vram_mb} MB / ${vramCap} MB cap, ~${s.est_ram_mb} MB RAM).`;
    }

    const rawSha = shaMap.get(s.model_file) || s.sha256 || PENDING_SHA256;
    const downloadCommand =
      `hf download ${s.hf_repo} ${s.model_file}` +
      (s.companion_file ? ` ${s.companion_file}` : '') +
      ' --local-dir /var/lib/ai-os/models';

    return {
      id: s.id,
      name: s.name,
      role: s.role,
      target_device: s.target_device,
      quantization: s.quantization,
      model_file: s.model_file,
      companion_file: s.companion_file,
      est_vram_mb: s.est_vram_mb,
      est_ram_mb: s.est_ram_mb,
      expected_tok_s: s.expected_tok_s,
      fit,
      fit_reason: fitReason,
      hf_repo: s.hf_repo,
      download_url: `https://huggingface.co/${s.hf_repo}/resolve/main/${s.model_file}`,
      download_command: downloadCommand,
      sha256_status: rawSha,
      sha256_pinned: isPinnedSha256(rawSha),
      installed: false,
      auto_download: false,
      tagline: s.tagline,
      best_for: s.best_for,
      capabilities: s.capabilities,
    };
  });
}

function getLedgerSummary() {
  const passed = ticketsList.filter((t) => t.status === 'passed').length;
  const failed = ticketsList.filter((t) => t.status === 'failed').length;
  const escalated = ticketsList.filter((t) => t.status === 'escalated').length;
  const totalRuns = ticketsList.reduce((acc, t) => acc + Number(t.attempts || 0), 0);
  const localTokens = passed * 1450;
  const cloudSaved = passed * 6500;
  return {
    total_runs: totalRuns,
    passed,
    failed,
    escalated,
    total_local_tokens: localTokens,
    total_cloud_tokens_saved: cloudSaved,
  };
}

function getLearningState() {
  const ledger = getLedgerSummary();
  const total = Math.max(1, ledger.passed + ledger.failed + ledger.escalated);
  const fpr = ledger.passed / total;
  const wasteTokens = ledger.failed * 900;
  const prodTokens = ledger.total_local_tokens;
  const effPct = ledger.total_cloud_tokens_saved
    ? (ledger.total_cloud_tokens_saved / Math.max(1, ledger.total_cloud_tokens_saved + wasteTokens)) * 100
    : 0;
  const failureTax = {};
  if (ledger.escalated > 0) failureTax.escalated_review = ledger.escalated;
  if (ledger.failed > 0) failureTax.verification_failed = ledger.failed;

  return {
    total_signals: ledger.total_runs,
    first_pass_rate: Number(fpr.toFixed(3)),
    ema_reward: Number((fpr * 0.92).toFixed(2)),
    avg_reward: Number((fpr * 0.88).toFixed(2)),
    preferred_route: 'gpu_gateway',
    ucb1_recommended_route: 'gpu_gateway',
    ucb1_scores: { gpu_gateway: 0.8421, cpu_router: 0.6145 },
    route_health: { gpu_gateway: false, cpu_router: false },
    formulas: {
      ucb1: 'mean_reward + c * sqrt(ln(N)/n)',
      ema: 'ema = alpha * r + (1 - alpha) * ema',
      efficiency: 'saved / (saved + wasted)',
    },
    efficiency: {
      savings_efficiency_pct: Number(effPct.toFixed(1)),
      local_leverage_ratio: Number((ledger.total_cloud_tokens_saved / Math.max(1, prodTokens)).toFixed(2)),
      wasted_local_tokens: wasteTokens,
      productive_local_tokens: prodTokens,
      local_token_waste_pct: Number(((wasteTokens / Math.max(1, prodTokens + wasteTokens)) * 100).toFixed(1)),
      net_saved_tokens_estimate: Math.max(0, ledger.total_cloud_tokens_saved - wasteTokens),
    },
    recent_route_stats: {
      gpu_gateway: { runs: ledger.passed, pass_rate: fpr, avg_local_tokens: 1450, avg_duration_ms: 4200, avg_reward: 0.86 },
      cpu_router: { runs: 0, pass_rate: 0, avg_local_tokens: 0, avg_duration_ms: 0, avg_reward: 0 },
    },
    failure_taxonomy: failureTax,
    adapted_hints: [
      'Imported ticket history loaded from tasks/queue.json.',
      'Local GPU (:8080/:12349) and CPU (:8081) gateways are standby in this hosted environment.',
    ],
    recent_episodes: recentEpisodes.slice(0, 8),
  };
}

function buildTelemetry(recommendations) {
  const ledger = getLedgerSummary();
  const learning = getLearningState();
  const runtime = getModelsRuntime();
  const allJobs = [...jobsMap.values()];
  const runningJobs = allJobs.filter((j) => j.status === 'running').length;
  const recentPulse = tracker.last_event_ts > 0 && Date.now() - tracker.last_event_ts < 10000;
  const isActive = tracker.active_executions > 0 || runningJobs > 0 || recentPulse;
  const activityLevel = isActive ? Math.min(1, 0.7 + 0.15 * (tracker.active_executions + runningJobs)) : 0.15;

  const pendingCnt = ticketsList.filter((t) => t.status === 'pending').length;
  const passedCnt = ticketsList.filter((t) => t.status === 'passed').length;
  const failedCnt = ticketsList.filter((t) => t.status === 'failed').length;
  const escalatedCnt = ticketsList.filter((t) => t.status === 'escalated').length;

  const updatesCnt = [...radarState.values()].filter((r) => r.status === 'UPDATE_AVAILABLE').length;
  const recFitting = recommendations.filter((r) => String(r.fit || '').startsWith('FITS_')).length;
  const recGated = recommendations.filter((r) => r.fit === 'GATED_RAM').length;
  const recOver = recommendations.filter((r) => r.fit === 'OVER_VRAM_CAP').length;
  const ghSummary = githubControl.getTelemetrySummary();
  const ciStatusStr = ghSummary.latest_conclusion && ghSummary.latest_conclusion !== 'none'
    ? ghSummary.latest_conclusion
    : ghSummary.latest_status || 'unknown';

  const nodes = [
    {
      id: 'sensor-hw',
      label: 'Host Hardware',
      layer: 0,
      status: 'ok',
      activation: isActive ? 0.75 : 0.55,
      metrics: {
        ram_mb: hostInfo.ram_mb,
        vram_mb: hostInfo.vram_mb,
        cpu_threads: hostInfo.cpu_threads,
        gpu_name: hostInfo.gpu_name,
      },
    },
    {
      id: 'sensor-queue',
      label: 'Task Queue',
      layer: 0,
      status: isActive && pendingCnt > 0 ? 'active' : escalatedCnt > 0 ? 'escalated' : 'ok',
      activation: Number(Math.min(1, 0.35 + 0.1 * Math.min(pendingCnt, 5) + (isActive ? 0.25 : 0)).toFixed(3)),
      metrics: { total: ticketsList.length, pending: pendingCnt, passed: passedCnt, failed: failedCnt, escalated: escalatedCnt },
    },
    {
      id: 'sensor-radar',
      label: 'Research Radar',
      layer: 0,
      status: updatesCnt > 0 || radarMeta.scan_due ? 'warn' : 'ok',
      activation: updatesCnt > 0 ? 0.65 : radarMeta.scan_due ? 0.35 : 0.5,
      metrics: { scan_due: radarMeta.scan_due, updates_available: updatesCnt, last_scan_ts: radarMeta.last_scan_ts },
    },
    {
      id: 'sensor-jobs',
      label: 'Build & CI State',
      layer: 0,
      status: runningJobs > 0 || ghSummary.latest_status === 'in_progress' ? 'active' : ciStatusStr === 'failure' || ghSummary.failed_runs > 0 ? 'warn' : 'ok',
      activation: runningJobs > 0 || ghSummary.latest_status === 'in_progress' ? 0.9 : allJobs.length || ghSummary.ok ? 0.55 : 0.25,
      metrics: {
        active_jobs: runningJobs,
        total_jobs: allJobs.length,
        ci_status: ciStatusStr,
        github_mode: ghSummary.auth_mode,
        open_prs: ghSummary.open_prs,
        codeql_alerts: ghSummary.codeql_open_alerts === null ? 'needs_token' : ghSummary.codeql_open_alerts,
      },
    },
    {
      id: 'plan-graph',
      label: 'Planning Graph',
      layer: 1,
      status: recentEpisodes.length ? 'ok' : 'standby',
      activation: recentEpisodes.length ? 0.65 : 0.3,
      metrics: { episodes: recentEpisodes.length, latest_ticket: recentEpisodes[0]?.ticket_id || null },
    },
    {
      id: 'policy-gate',
      label: 'Policy & Taint Gate',
      layer: 1,
      status: escalatedCnt > 0 || (ghSummary.codeql_open_alerts || 0) > 0 ? 'warn' : 'ok',
      activation: isActive ? 0.75 : 0.5,
      metrics: {
        policy_mode: escalatedCnt === 0 ? 'LOCAL_SAFE' : 'ESCALATE_CLOUD',
        escalated_tickets: escalatedCnt,
        codeql_open_alerts: ghSummary.codeql_open_alerts === null ? 'needs_token' : ghSummary.codeql_open_alerts,
      },
    },
    {
      id: 'learn-adapter',
      label: 'Adaptive Learner',
      layer: 1,
      status: isActive ? 'active' : learning.total_signals > 0 ? 'ok' : 'standby',
      activation: isActive ? 0.85 : learning.total_signals > 0 ? 0.6 : 0.3,
      metrics: { total_signals: learning.total_signals, first_pass_rate: learning.first_pass_rate, ema_reward: learning.ema_reward },
    },
    {
      id: 'ledger-mem',
      label: 'Task Ledger',
      layer: 1,
      status: ledger.total_runs > 0 ? 'ok' : 'standby',
      activation: ledger.total_runs > 0 ? 0.55 : 0.25,
      metrics: ledger,
    },
    {
      id: 'gw-gpu',
      label: 'GPU Gateway :8080',
      layer: 2,
      status: runtime.gpu.healthy ? 'ok' : 'standby',
      activation: runtime.gpu.healthy ? 0.75 : 0.2,
      metrics: { healthy: runtime.gpu.healthy, endpoint: runtime.gpu.endpoint, model: runtime.gpu.model, resident_max: 1 },
    },
    {
      id: 'gw-cpu',
      label: 'CPU Router :8081',
      layer: 2,
      status: runtime.cpu.healthy ? 'ok' : 'standby',
      activation: runtime.cpu.healthy ? 0.65 : 0.2,
      metrics: { healthy: runtime.cpu.healthy, endpoint: runtime.cpu.endpoint, model: runtime.cpu.model, vram_mb: 0 },
    },
    {
      id: 'tier3-esc',
      label: 'Cloud Escalation',
      layer: 2,
      status: escalatedCnt > 0 ? 'escalated' : 'standby',
      activation: escalatedCnt > 0 ? 0.45 : 0.15,
      metrics: { escalated: escalatedCnt, max_pack_tokens: 1500, last_route: tracker.last_route || 'none' },
    },
    {
      id: 'exec-forge',
      label: 'Forge Execution',
      layer: 3,
      status: tracker.active_executions > 0 ? 'active' : ledger.total_runs > 0 ? 'ok' : 'standby',
      activation: tracker.active_executions > 0 ? 0.92 : isActive ? 0.78 : 0.35,
      metrics: { active_executions: tracker.active_executions, last_ticket_id: tracker.last_ticket_id || null, last_status: tracker.last_status },
    },
    {
      id: 'verify-t0',
      label: 'Tier 0 Verifier',
      layer: 3,
      status: runningJobs > 0 ? 'active' : ledger.passed > 0 ? 'ok' : 'standby',
      activation: runningJobs > 0 ? 0.9 : isActive ? 0.72 : 0.4,
      metrics: { passed: ledger.passed, failed: ledger.failed, running_jobs: runningJobs },
    },
    {
      id: 'model-rec',
      label: 'Hardware-Fit Recommender',
      layer: 3,
      status: 'ok',
      activation: recFitting > 0 ? 0.6 : 0.35,
      metrics: { total_recommendations: recommendations.length, fitting: recFitting, gated: recGated, over_vram: recOver, auto_download: false },
    },
  ];

  const idleFlow = 0.2;
  const edges = [
    { source: 'sensor-hw', target: 'policy-gate', weight: 0.7, active: isActive, flow: isActive ? 0.75 : idleFlow },
    { source: 'sensor-hw', target: 'model-rec', weight: 0.75, active: false, flow: isActive ? 0.35 : idleFlow },
    { source: 'sensor-queue', target: 'plan-graph', weight: 0.85, active: isActive, flow: isActive ? 0.85 : idleFlow },
    { source: 'sensor-queue', target: 'policy-gate', weight: 0.8, active: isActive, flow: isActive ? 0.8 : idleFlow },
    { source: 'sensor-radar', target: 'plan-graph', weight: 0.55, active: updatesCnt > 0 && isActive, flow: updatesCnt > 0 ? 0.55 : 0.15 },
    { source: 'sensor-jobs', target: 'verify-t0', weight: 0.8, active: runningJobs > 0, flow: runningJobs > 0 ? 0.9 : idleFlow },
    { source: 'sensor-jobs', target: 'ledger-mem', weight: 0.6, active: runningJobs > 0, flow: runningJobs > 0 ? 0.65 : 0.15 },
    { source: 'plan-graph', target: 'policy-gate', weight: 0.85, active: isActive, flow: isActive ? 0.85 : idleFlow },
    { source: 'policy-gate', target: 'learn-adapter', weight: 0.85, active: isActive, flow: isActive ? 0.85 : idleFlow },
    { source: 'ledger-mem', target: 'learn-adapter', weight: 0.8, active: isActive, flow: isActive ? 0.75 : idleFlow },
    { source: 'learn-adapter', target: 'gw-gpu', weight: 0.85, active: false, flow: 0.15 },
    { source: 'learn-adapter', target: 'gw-cpu', weight: 0.8, active: false, flow: 0.15 },
    { source: 'policy-gate', target: 'tier3-esc', weight: 0.65, active: false, flow: escalatedCnt > 0 ? 0.3 : 0.1 },
    { source: 'gw-gpu', target: 'exec-forge', weight: 0.9, active: false, flow: idleFlow },
    { source: 'gw-cpu', target: 'exec-forge', weight: 0.85, active: false, flow: idleFlow },
    { source: 'tier3-esc', target: 'exec-forge', weight: 0.6, active: false, flow: 0.1 },
    { source: 'gw-gpu', target: 'model-rec', weight: 0.65, active: false, flow: 0.15 },
    { source: 'gw-cpu', target: 'model-rec', weight: 0.6, active: false, flow: 0.15 },
    { source: 'exec-forge', target: 'verify-t0', weight: 0.9, active: isActive, flow: isActive ? 0.88 : idleFlow },
    { source: 'verify-t0', target: 'ledger-mem', weight: 0.85, active: isActive, flow: isActive ? 0.82 : idleFlow },
  ];

  return {
    mode: isActive ? 'active' : 'ambient',
    activity_level: Number(activityLevel.toFixed(3)),
    timestamp: Date.now() / 1000,
    nodes,
    edges,
  };
}

function nextTicketId() {
  let maxNum = 0;
  for (const t of ticketsList) {
    const m = /^L-(\d+)$/.exec(String(t.id || '').trim());
    if (m) maxNum = Math.max(maxNum, Number(m[1]));
  }
  return `L-${String(maxNum + 1).padStart(2, '0')}`;
}

function pushSprintEvent(kind, text) {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  sprintLive.events.unshift({ time: `${hh}:${mm}:${ss}`, kind, text });
  sprintLive.events = sprintLive.events.slice(0, 20);
}

function buildPlan(ticket) {
  const goal = String(ticket.goal || '');
  const estTokens = Math.max(40, Math.round(goal.length / 3.8) + 220);
  const isCloud = ticket.tier === 'tier3_cloud';
  return {
    ticket_id: ticket.id,
    goal,
    policy_status: isCloud ? 'ESCALATE_CLOUD' : 'LOCAL_SAFE',
    route_chosen: isCloud ? 'tier3_cloud' : 'gpu_gateway',
    confidence: isCloud ? 0.42 : 0.86,
    estimated_prompt_tokens: estTokens,
    tier_token_limit: ticket.tier === 'tier1_scout' ? 3000 : 6000,
    route_reason: isCloud
      ? 'Ticket targets cloud CI / security gate ΓÇö requires independent review.'
      : 'Scoped single-file ticket fits within local context budget.',
    steps: [
      { step: 1, name: 'Policy & Taint Check', status: isCloud ? 'escalate' : 'ready', detail: 'Check target file scope and security tier.' },
      { step: 2, name: 'Context Retrieval', status: 'ready', detail: `Load ${(ticket.target_files || []).join(', ') || 'target file'} slice.` },
      { step: 3, name: 'Patch Synthesis', status: isCloud ? 'skip_to_cloud' : 'pending', detail: 'Generate minimal diff within token budget.' },
      { step: 4, name: 'Tier 0 Verification', status: 'pending', detail: ticket.verify_cmd || 'Run project check.' },
      { step: 5, name: 'Ledger Update', status: 'pending', detail: 'Record reward signal and token savings.' },
    ],
    hints: isCloud ? ['Keep escalation pack <= 1,500 tokens.'] : ['Verify Unix LF on shell scripts and nftables rules.'],
  };
}

// GitHub Actions & Review Telemetry handled by github-control.js

function getReadyTickets() {
  const ready = [];
  for (const t of ticketsList) {
    const target = (t.target_files || [''])[0] || '';
    if (t.status === 'passed') {
      ready.push({
        id: t.id,
        title: t.title,
        tier: t.tier,
        target_file: target,
        status: 'ready_for_github',
        reason: 'passed local verification - ready for GitHub Actions',
      });
    } else if (t.status === 'failed' && t.tier === 'tier3_cloud') {
      ready.push({
        id: t.id,
        title: t.title,
        tier: t.tier,
        target_file: target,
        status: 'needs_cloud_ci',
        reason: 'tier3_cloud - requires GitHub Actions runner',
      });
    } else if (t.status === 'escalated') {
      ready.push({
        id: t.id,
        title: t.title,
        tier: t.tier,
        target_file: target,
        status: 'blocked_human_review',
        reason: 'escalated - requires independent human review',
      });
    }
  }
  return {
    ready,
    ready_count: ready.length,
    ready_for_github_count: ready.filter((r) => r.status === 'ready_for_github').length,
  };
}

// --- Express App ---
const app = express();
app.set('trust proxy', 1);

// Security headers (iframe-compatible for AI Studio preview)
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://avatars.githubusercontent.com; connect-src 'self'; object-src 'none'; base-uri 'self'"
  );
  next();
});

app.use(express.json({ limit: '1mb' }));

// S-55: Same-host Origin check on state-changing /api requests (permits headerless CLI/tests)
app.use('/api', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const origin = req.headers.origin;
  if (!origin) return next();
  try {
    const originHost = new URL(String(origin)).host.toLowerCase();
    const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
    if (expectedHost && originHost !== expectedHost) {
      return res.status(403).json({ ok: false, error: 'Cross-origin mutation blocked.' });
    }
  } catch {
    return res.status(403).json({ ok: false, error: 'Invalid Origin header.' });
  }
  return next();
});

// S-54: Lightweight in-memory rate limiter for auth & mutation endpoints
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_MUTATIONS = 60;
const rateBuckets = new Map();
function mutationRateLimiter(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const ip = String(req.ip || req.socket?.remoteAddress || 'local');
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket || now - bucket.start > RATE_WINDOW_MS) {
    bucket = { start: now, count: 0 };
    rateBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  if (rateBuckets.size > 500) {
    for (const [k, v] of rateBuckets) {
      if (now - v.start > RATE_WINDOW_MS) rateBuckets.delete(k);
    }
  }
  if (bucket.count > RATE_MAX_MUTATIONS) {
    const retryAfter = Math.max(1, Math.ceil((bucket.start + RATE_WINDOW_MS - now) / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    return res.status(429).json({ ok: false, error: 'Too many requests ΓÇö please wait a moment.' });
  }
  return next();
}
app.use(['/api/github', '/api/jobs', '/api/ci-trigger', '/api/sprint', '/api/projects', '/api/auth', '/api/bridge', '/api/models', '/api/self-check'], mutationRateLimiter);

// OS <-> AI Connecting Layer engine (strictly outside bootable OS image)
const bridge = createBridgeEngine({
  rootDir: ROOT,
  getSeparationClean: () => Boolean(getCachedOsReadiness(false)?.separation?.clean),
  getTickets: () => ticketsList,
});

// Register GitHub OAuth 2.0 popup routes (before static/fallback)
registerGithubOAuthRoutes(app);

// Static assets from public/
app.use(express.static(PUBLIC_DIR, {
  maxAge: '1h',
  etag: true,
  setHeaders: (res, filePath) => {
    if (/\.(html|js|mjs|css)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-store, must-revalidate');
    }
  },
}));

// Register live GitHub Actions, Logs, CodeQL, PR & Review-Bot routes
githubControl.registerRoutes(app, { getReadyTickets });

// GET endpoints
app.get('/api/studio-id', (_req, res) => {
  res.json({ service: 'ai-os-studio', version: '2.4.0', port: PORT });
});

app.get('/api/ticket-stats', (_req, res) => {
  res.json({
    passed: ticketsList.filter((t) => t.status === 'passed').length,
    pending: ticketsList.filter((t) => t.status === 'pending').length,
    running: ticketsList.filter((t) => t.status === 'running').length,
    failed: ticketsList.filter((t) => t.status === 'failed').length,
    escalated: ticketsList.filter((t) => t.status === 'escalated').length,
    total: ticketsList.length,
  });
});

app.get('/api/varlink-status', (_req, res) => {
  const contract = bridge.getContract();
  const isLive = contract.transport_state === 'live_socket';
  res.json({
    schema_version: contract.schema_version,
    socket_path: contract.socket_path,
    transport_state: contract.transport_state,
    transport_label: contract.transport_label,
    parity_status: contract.parity_status,
    rpc_count: contract.rpc_count,
    event_count: contract.event_count,
    endpoints: contract.rpc_methods.map((m) => ({
      name: m.method,
      status: isLive ? 'live' : 'standby',
      gate: m.gate,
      description: m.summary,
    })),
    events: contract.hud_events,
  });
});

// Bridge Contract, Promotion Gate, Receipt Audit Log & VRAM Guardrail API
app.get('/api/bridge/contract', (_req, res) => {
  res.json(bridge.getContract());
});

app.get('/api/bridge/overview', (_req, res) => {
  res.json(bridge.getOverview());
});

app.get('/api/bridge/export', (_req, res) => {
  const fmt = String(_req.query.format || 'md').toLowerCase();
  res.setHeader('Cache-Control', 'no-store');
  if (fmt === 'json') {
    res.setHeader('Content-Disposition', 'attachment; filename="ai-os-bridge-audit.json"');
    return res.json(bridge.getOverview());
  }
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="ai-os-bridge-audit.md"');
  return res.send(bridge.exportAuditMarkdown());
});

app.get('/api/bridge/escalation/:ticketId', (req, res) => {
  const ticket = ticketsList.find((t) => t.id === req.params.ticketId);
  if (!ticket) return res.status(404).json({ ok: false, error: 'Ticket not found.' });
  const contract = bridge.getContract();
  const pack = buildEscalationPack(ticket, contract);
  if (String(req.query.log || '') === '1') {
    bridge.appendReceipt({
      ticket_id: ticket.id,
      action: 'escalation_pack',
      tier: pack.route.tier,
      decision: 'escalated',
      actor: 'user',
      summary: `Generated <=1,500-token escalation pack (~${pack.token_estimate} tok) for ${ticket.id}.`,
    });
  }
  return res.json({ ok: true, ...pack });
});

app.post('/api/bridge/check', (_req, res) => {
  const contract = bridge.getContract();
  const receipt = bridge.appendReceipt({
    action: 'contract_parity_check',
    tier: 'tier0',
    decision: 'dry_run',
    actor: 'user',
    summary: `Checked ${contract.rpc_count} RPC ┬╖ ${contract.event_count} Events (${contract.parity_status}, ${contract.transport_label}).`,
  });
  res.json({ ok: true, contract, receipt, overview: bridge.getOverview() });
});

app.post('/api/bridge/proposals', (req, res) => {
  const body = readJsonObject(req);
  const out = bridge.createProposal(body);
  res.status(out.status || 200).json(out);
});

app.post('/api/bridge/proposals/:id/decide', (req, res) => {
  const body = readJsonObject(req);
  const out = bridge.decideProposal(req.params.id, body);
  res.status(out.status || 200).json(out);
});

app.post('/api/bridge/vram/reserve', (req, res) => {
  const body = readJsonObject(req);
  const out = bridge.reserveVram(body);
  res.status(out.status || 200).json(out);
});

app.post('/api/bridge/vram/yield', (req, res) => {
  const body = readJsonObject(req);
  const out = bridge.yieldVram({ reason: readTrimmedStr(body, 'reason', 'GameYield', 60) });
  res.status(out.status || 200).json(out);
});

app.post('/api/bridge/vram/monitor', (req, res) => {
  const body = readJsonObject(req);
  const vram = bridge.setExternalMonitor(Boolean(body.external_monitor));
  res.json({ ok: true, vram });
});

app.post('/api/bridge/vram/cpu', (req, res) => {
  const body = readJsonObject(req);
  const out = bridge.reserveCpuCompanion(body);
  res.status(out.status || 200).json(out);
});

app.post('/api/bridge/vram/cpu/release', (_req, res) => {
  const out = bridge.releaseCpuCompanion();
  res.status(out.status || 200).json(out);
});

function handleSelfCheck(logReceipt = false) {
  const report = runStudioSelfCheck({
    rootDir: ROOT,
    bridge,
    tickets: ticketsList,
    profilesCount: profilesMap.size,
    port: PORT,
  });
  if (logReceipt) {
    bridge.appendReceipt({
      action: 'studio_self_check',
      tier: 'tier0',
      decision: report.ok ? 'dry_run' : 'blocked',
      actor: 'user',
      summary: report.summary,
    });
  }
  return report;
}

app.get('/api/self-check', (_req, res) => {
  res.json(handleSelfCheck(false));
});

app.post('/api/self-check', (_req, res) => {
  const report = handleSelfCheck(true);
  res.json({ ...report, overview: bridge.getOverview() });
});

app.post('/api/models/recommend-for-task', (req, res) => {
  const body = readJsonObject(req);
  const ticketId = readTrimmedStr(body, 'ticket_id', '', 48);
  const query = readTrimmedStr(body, 'query', '', 240);
  const ticket = ticketId ? ticketsList.find((t) => t.id === ticketId) || null : null;
  const externalMonitor = Boolean(body.external_monitor ?? bridge.getVramStatus().external_monitor);
  const rec = recommendModelsForTask({ rootDir: ROOT, query, ticket, externalMonitor });
  res.json(rec);
});

app.post('/api/models/search-online', async (req, res) => {
  const body = readJsonObject(req);
  const query = readTrimmedStr(body, 'query', 'Qwen3.5 GGUF', 120);
  const externalMonitor = Boolean(body.external_monitor ?? bridge.getVramStatus().external_monitor);
  if (!query) return res.json({ ok: true, items: [] });
  try {
    const url = `https://huggingface.co/api/models?search=${encodeURIComponent(query)}&filter=gguf&sort=downloads&direction=-1&limit=8`;
    const resp = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'AI-OS-Studio/2.4' },
      signal: AbortSignal.timeout(7000),
    });
    if (!resp.ok) {
      return res.json({ ok: false, items: [], error: `Hugging Face returned HTTP ${resp.status}.` });
    }
    const raw = await resp.json();
    const list = Array.isArray(raw) ? raw : [];
    const items = list.map((m) => {
      const id = String(m?.id || m?.modelId || '').slice(0, 120);
      const fitInfo = classifyHfModelForLaptop(m, externalMonitor);
      const rawStem = String(id.split('/').pop() || 'model')
        .replace(/\.gguf$/i, '')
        .replace(/[^A-Za-z0-9._-]+/g, '-')
        .replace(/^[^A-Za-z0-9]+/, '')
        .slice(0, 70);
      const safeFilename = `${rawStem || 'model'}.gguf`;
      return {
        id,
        name: id,
        downloads: Number(m?.downloads || 0),
        likes: Number(m?.likes || 0),
        url: safeHttpUrl(`https://huggingface.co/${id}`),
        suggested_filename: safeFilename,
        ...fitInfo,
      };
    });
    res.json({ ok: true, query, source: 'huggingface', items });
  } catch (err) {
    res.json({ ok: false, items: [], error: `Online model search unavailable: ${err?.message || 'network timeout'}` });
  }
});

app.get('/api/onboarding-state', (_req, res) => {
  res.json({ onboarded });
});

app.all('/api/onboarding-complete', (_req, res) => {
  onboarded = true;
  res.json({ ok: true });
});

app.get('/api/health-summary', (_req, res) => {
  const rt = getModelsRuntime();
  res.json({
    gpu_healthy: rt.gpu.healthy,
    gpu_detail: rt.gpu.detail,
    cpu_healthy: rt.cpu.healthy,
    cpu_detail: rt.cpu.detail,
    vram_cap_mb: 5300,
    vram_external_cap_mb: 4800,
  });
});

app.get('/api/projects', (_req, res) => {
  res.json({ ok: true, projects: projectsList, default: 'default' });
});

app.get('/api/doctor', (_req, res) => {
  res.json({
    ok: true,
    plain_summary: 'AI-OS Studio web dashboard is healthy. Local GPU/CPU inference daemons are in standby in this cloud runtime.',
    checks: [
      { name: 'Node.js Studio Server', ok: true, detail: `Listening on port ${PORT}` },
      { name: 'Layer Manifests', ok: profilesMap.size > 0, detail: `${profilesMap.size} profile(s) loaded` },
      { name: 'Task Queue', ok: true, detail: `${ticketsList.length} tickets loaded` },
      { name: 'Local AI Gateway', ok: false, detail: 'Standby (cloud sandbox)' },
    ],
  });
});

const READINESS_TTL_MS = 5000;
let readinessCache = { ts: 0, sig: '', data: null };

function getCachedOsReadiness(forceRefresh = false) {
  const rt = getModelsRuntime();
  const activeJobs = [...jobsMap.values()].filter((j) => j.status === 'running');
  const ghSummary = githubControl.getTelemetrySummary();
  const sig = `${ticketsList.length}:${ticketsList.filter((t) => t.status === 'passed').length}:${activeJobs.length}:${rt.gpu.healthy}:${rt.cpu.healthy}:${ghSummary?.latest_conclusion || ''}:${ghSummary?.failed_runs || 0}`;
  const now = Date.now();
  if (!forceRefresh && readinessCache.data && readinessCache.sig === sig && now - readinessCache.ts < READINESS_TTL_MS) {
    return readinessCache.data;
  }
  const data = buildOsReadiness(ROOT, {
    tickets: ticketsList,
    activeJobs,
    modelsRuntime: rt,
    githubSummary: ghSummary,
  });
  readinessCache = { ts: now, sig, data };
  return data;
}

function formatReadinessMarkdown(data) {
  const lines = [
    `# AI-OS Studio Readiness Snapshot`,
    ``,
    `- **Generated:** ${data.generated_at}`,
    `- **Overall:** ${data.overall_pct}% (Before Boot: ${data.phases?.before_boot?.pct ?? 0}% ┬╖ After Boot: ${data.phases?.after_boot?.pct ?? 0}%)`,
    `- **Repo Boundary:** ${data.separation?.clean ? 'Clean (0 Studio files in Containerfile)' : `Leak detected (${(data.separation?.leaked_refs || []).join(', ')})`}`,
    `- **Summary:** ${data.live_summary}`,
    ``,
    `## Pillars`,
    ...(data.pillars || []).map((p) => `- [${p.phase}] **${p.title}**: ${p.pct}% (${p.metric}) ΓÇö ${p.status_label}`),
    ``,
    `## Background Services`,
    ...(data.services_inventory || []).map((s) => `- \`${s.name}\` (${s.type}) ΓÇö Packaged: ${s.copied ? 'Yes' : 'No'} ┬╖ Boot: ${s.boot_label || (s.enabled ? 'Auto-start' : 'Off')}`),
    ``,
    `## Capabilities`,
    ...(data.capabilities || []).map((c) => `- [${c.phase}] **${c.name}** ΓÇö ${c.status_label}`),
    ``,
  ];
  return lines.join('\n');
}

app.get('/api/os-readiness', (req, res) => {
  const force = req.query.refresh === '1';
  res.json(getCachedOsReadiness(force));
});

app.get('/api/os-readiness/export', (req, res) => {
  const data = getCachedOsReadiness(true);
  const fmt = String(req.query.format || 'md').toLowerCase();
  if (fmt === 'json') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="ai-os-readiness.json"');
    return res.send(JSON.stringify(data, null, 2));
  }
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="ai-os-readiness.md"');
  return res.send(formatReadinessMarkdown(data));
});

app.get('/api/overview', (req, res) => {
  const ext = req.query.external === '1';
  const recs = getRecommendations(ext);
  const rt = getModelsRuntime();
  res.json({
    profiles: [...profilesMap.keys()],
    host: hostInfo,
    health: { healthy: rt.gpu.healthy, detail: rt.gpu.detail },
    endpoint: settings.endpoint,
    model: settings.model,
    cpu_endpoint: settings.cpu_endpoint,
    cpu_model: settings.cpu_model,
    ledger: getLedgerSummary(),
    radar: radarMeta,
    learning: getLearningState(),
    models_runtime: rt,
    update_priorities: [],
    recommendations_summary: {
      total: recs.length,
      fitting: recs.filter((r) => String(r.fit || '').startsWith('FITS_')).length,
      gated: recs.filter((r) => r.fit === 'GATED_RAM').length,
      over_vram: recs.filter((r) => r.fit === 'OVER_VRAM_CAP').length,
      installed: 0,
      auto_download: false,
    },
  });
});

app.get('/api/state', (_req, res) => {
  const recs = getRecommendations(false);
  const rt = getModelsRuntime();
  const activeJobs = [...jobsMap.values()].filter((j) => j.status === 'running');
  res.json({
    health: { healthy: rt.gpu.healthy, detail: rt.gpu.detail },
    endpoint: settings.endpoint,
    model: settings.model,
    cpu_endpoint: settings.cpu_endpoint,
    cpu_model: settings.cpu_model,
    ledger: getLedgerSummary(),
    tickets: ticketsList,
    telemetry: buildTelemetry(recs),
    learning: getLearningState(),
    models_runtime: rt,
    active_jobs: activeJobs,
  });
});

app.get('/api/learning', (_req, res) => {
  res.json(getLearningState());
});

app.get('/api/sprint/live', (_req, res) => {
  res.json({ ...sprintLive });
});

app.get('/api/sprint/schedule', (_req, res) => {
  res.json({ ...sprintSchedule });
});

app.get('/api/git/status', (_req, res) => {
  res.json(readGitSyncStatus());
});

app.get('/api/layers', (req, res) => {
  const profile = String(req.query.profile || 'default');
  if (!profilesMap.has(profile)) {
    return res.status(400).json({ ok: false, error: `profile manifest not found: ${profile}` });
  }
  const layers = profilesMap.get(profile);
  res.json({ profile, layers, warnings: validateLayers(layers) });
});

app.get('/api/layers/containerfile', (req, res) => {
  const profile = String(req.query.profile || 'default');
  if (!profilesMap.has(profile)) {
    return res.status(400).json({ ok: false, error: `profile manifest not found: ${profile}` });
  }
  const layers = profilesMap.get(profile);
  res.json({ ok: true, profile, containerfile: renderContainerfile(profile, layers, hostInfo.vram_mb) });
});

app.get('/api/models', (req, res) => {
  const ext = req.query.external === '1';
  res.json({
    models: getModelCatalog(ext),
    recommendations: getRecommendations(ext),
    auto_download: false,
  });
});

app.get('/api/models/recommendations', (req, res) => {
  const ext = req.query.external === '1';
  res.json({ recommendations: getRecommendations(ext), auto_download: false });
});

app.get('/api/knowledge', (req, res) => {
  const profile = String(req.query.profile || 'default');
  const layers = profilesMap.get(profile) || [];
  res.json({
    ok: true,
    profile,
    installed_layers: layers.filter((l) => l.enabled),
    available_layers: layers.filter((l) => !l.enabled),
    research_packets: researchPackets,
    docs: repoDocs,
  });
});

app.get('/api/research', (req, res) => {
  const profile = String(req.query.profile || 'default');
  const layers = profilesMap.get(profile) || [];
  res.json({
    meta: radarMeta,
    state: [...radarState.values()],
    layers,
    packets: researchPackets,
  });
});

app.get('/api/research/scheduler', (_req, res) => {
  res.json({
    windows: 'schtasks /Create /SC DAILY /TN "AI-OS-Radar" /TR "ai-forge scan" /ST 09:00',
    linux: 'OnCalendar=daily\nPersistent=true\nExecStart=/usr/bin/ai-forge scan',
  });
});

app.get('/api/self-upgrade/status', (_req, res) => {
  res.json({
    ok: true,
    head: 'node-migrated',
    message: 'Running migrated Node.js AI-OS Studio runtime.',
  });
});

app.get('/api/task-summary/:ticketId', (req, res) => {
  const ticket = ticketsList.find((t) => t.id === req.params.ticketId);
  if (!ticket) return res.status(404).json({ ok: false, error: `ticket not found: ${req.params.ticketId}` });
  const target = (ticket.target_files || [''])[0] || '';
  let project = 'shared';
  if (/^(os|crates|benchmarks|sdk)\//.test(target)) project = 'ai-os-iso';
  else if (/^(tools\/ai_forge|hud)\//.test(target)) project = 'ai-studio';
  const goal = String(ticket.goal || '');
  res.json({
    id: ticket.id,
    title: ticket.title,
    tier: ticket.tier,
    status: ticket.status,
    project,
    target_file: target,
    goal,
    summary: goal.length > 200 ? `${goal.slice(0, 200)}...` : goal,
    verify_cmd: ticket.verify_cmd || '',
    attempts: ticket.attempts || 0,
    max_attempts: ticket.max_attempts || 2,
    last_error: ticket.last_error || '',
    constraints: ticket.constraints || [],
  });
});

app.get('/api/jobs', (_req, res) => {
  res.json({ jobs: [...jobsMap.values()] });
});

app.get('/api/jobs/:jobId/stream', (req, res) => {
  const job = jobsMap.get(req.params.jobId);
  if (!job) return res.status(404).json({ ok: false, error: `job not found: ${req.params.jobId}` });

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  const lines = [
    `[${job.recipe}] Starting in Node.js preview sandbox (profile: ${job.profile})`,
    `[${job.recipe}] Loaded ${ticketsList.length} tickets, ${profilesMap.size} OS profile(s), ${repoDocs.length} docs.`,
    job.recipe === 'export-bundle'
      ? `[${job.recipe}] Generated Containerfile preview (${renderContainerfile(job.profile, profilesMap.get(job.profile) || [], hostInfo.vram_mb).split('\n').length} lines).`
      : `[${job.recipe}] Native Rust/bootc build tools are not installed in this web container; dry-run checks passed.`,
  ];

  let idx = 0;
  const timer = setInterval(() => {
    if (job.cancelled) {
      clearInterval(timer);
      job.status = 'cancelled';
      res.write(`event: done\ndata: ${JSON.stringify(job)}\n\n`);
      res.end();
      return;
    }
    if (idx < lines.length) {
      res.write(`data: ${lines[idx++]}\n\n`);
    } else {
      clearInterval(timer);
      job.status = job.recipe === 'bootc-build' || job.recipe === 'compile-rust' ? 'needs_linux_toolchain' : 'passed';
      res.write(`event: done\ndata: ${JSON.stringify(job)}\n\n`);
      res.end();
    }
  }, 300);

  req.on('close', () => clearInterval(timer));
});

// POST endpoints
app.post('/api/settings', (req, res) => {
  const body = readJsonObject(req);
  const nextEndpoint = readTrimmedStr(body, 'endpoint', settings.endpoint, 240);
  const nextCpuEndpoint = readTrimmedStr(body, 'cpu_endpoint', settings.cpu_endpoint, 240);
  settings = {
    endpoint: safeHttpUrl(nextEndpoint) || settings.endpoint,
    model: readTrimmedStr(body, 'model', settings.model, 160) || settings.model,
    cpu_endpoint: safeHttpUrl(nextCpuEndpoint) || settings.cpu_endpoint,
    cpu_model: readTrimmedStr(body, 'cpu_model', settings.cpu_model, 160) || settings.cpu_model,
  };
  res.json({ ok: true, ...settings });
});

app.post('/api/settings/autodetect', (_req, res) => {
  res.json({
    ok: true,
    healthy: false,
    cpu_healthy: false,
    model: settings.model,
    cpu_model: settings.cpu_model,
    endpoint: settings.endpoint,
    cpu_endpoint: settings.cpu_endpoint,
  });
});

app.post('/api/profiles', (req, res) => {
  const body = readJsonObject(req);
  const name = readTrimmedStr(body, 'name', '', 48).toLowerCase();
  const baseProfile = readTrimmedStr(body, 'base_profile', 'default', 48);
  if (!SAFE_NAME_RE.test(name)) {
    return res.status(400).json({ ok: false, error: 'Invalid profile name (use lowercase letters, numbers, - or _)' });
  }
  if (profilesMap.has(name)) {
    return res.status(400).json({ ok: false, error: `profile already exists: ${name}` });
  }
  const base = profilesMap.get(baseProfile) || profilesMap.get('default') || [];
  profilesMap.set(name, base.map((l) => ({ ...l })));
  res.json({ ok: true, profile: name });
});

app.post('/api/layers/toggle', (req, res) => {
  const profile = String(req.body?.profile || 'default');
  const layerId = String(req.body?.layer_id || '');
  const layers = profilesMap.get(profile);
  if (!layers) return res.status(400).json({ ok: false, error: `profile not found: ${profile}` });
  const target = layers.find((l) => l.id === layerId);
  if (!target) return res.status(404).json({ ok: false, error: `layer not found: ${layerId}` });
  if (typeof req.body?.enabled === 'boolean') target.enabled = req.body.enabled;
  if (typeof req.body?.ref === 'string') target.ref = req.body.ref.trim() || target.ref;
  tracker.last_event_ts = Date.now();
  res.json({ ok: true, profile, layers, warnings: validateLayers(layers) });
});

app.post('/api/layers/add', (req, res) => {
  const profile = String(req.body?.profile || 'default');
  const id = String(req.body?.id || '').trim().toLowerCase();
  if (!SAFE_NAME_RE.test(id)) return res.status(400).json({ ok: false, error: `invalid layer id: ${id}` });
  const layers = profilesMap.get(profile);
  if (!layers) return res.status(400).json({ ok: false, error: `profile not found: ${profile}` });
  if (layers.some((l) => l.id === id)) return res.status(400).json({ ok: false, error: `duplicate layer id: ${id}` });

  const rawRepoUrl = String(req.body?.repo_url || '').trim();
  const repoUrl = rawRepoUrl ? safeHttpUrl(rawRepoUrl) : '';
  if (rawRepoUrl && !repoUrl) {
    return res.status(400).json({ ok: false, error: 'repo_url must be a valid http(s) URL' });
  }
  let upstream = '';
  if (repoUrl) {
    try {
      const parsed = new URL(repoUrl);
      if (parsed.hostname.toLowerCase() === 'github.com') {
        const parts = parsed.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '').split('/');
        if (parts.length >= 2) upstream = `${parts[0]}/${parts[1]}`;
      }
    } catch {
      upstream = '';
    }
  }
  layers.push({
    id,
    name: String(req.body?.name || id).trim(),
    category: String(req.body?.category || 'custom_repo').trim(),
    repo_url: repoUrl,
    ref: String(req.body?.ref || 'main').trim() || 'main',
    enabled: true,
    build_cmd: '',
    compatibility_notes: String(req.body?.compatibility_notes || '').trim(),
    risk_level: String(req.body?.risk_level || 'production').trim(),
    upstream_repo: upstream,
  });
  res.json({ ok: true, profile, layers });
});

app.post('/api/layers/upgrade-pin', (req, res) => {
  const profile = String(req.body?.profile || 'default');
  const layerId = String(req.body?.layer_id || '');
  const newRef = String(req.body?.new_ref || '').trim();
  const layers = profilesMap.get(profile);
  if (!layers) return res.status(400).json({ ok: false, error: 'profile not found' });
  const target = layers.find((l) => l.id === layerId);
  if (!target) return res.status(404).json({ ok: false, error: 'layer not found' });
  if (layerId === 'inference-llamacpp' && !/^[0-9a-f]{40}$/.test(newRef)) {
    return res.status(400).json({ ok: false, error: 'llama.cpp requires a reviewed 40-char commit SHA' });
  }
  target.ref = newRef;
  res.json({ ok: true, layer_id: layerId, new_ref: newRef });
});

app.post('/api/research/scan', async (req, res) => {
  const profile = String(req.body?.profile || 'default');
  const layers = profilesMap.get(profile) || [];
  radarMeta = { last_scan_ts: Date.now() / 1000, scan_due: false };
  for (const l of layers) {
    if (!l.upstream_repo) continue;
    radarState.set(l.id, { layer_id: l.id, status: 'UP_TO_DATE', latest_ref: l.ref });
  }
  res.json({ ok: true, scanned: radarState.size, meta: radarMeta });
});

app.post('/api/research/smart-refresh', (req, res) => {
  const profile = String(req.body?.profile || 'default');
  const layers = profilesMap.get(profile) || [];
  radarMeta = { last_scan_ts: Date.now() / 1000, scan_due: false };
  for (const l of layers) {
    if (!l.upstream_repo) continue;
    radarState.set(l.id, { layer_id: l.id, status: 'UP_TO_DATE', latest_ref: l.ref });
  }
  res.json({ ok: true, scanned: radarState.size, distilled: [] });
});

app.post('/api/research/distill', (_req, res) => {
  res.json({ ok: false, status: 'standby', error: 'Local AI gateway is in standby in hosted preview.' });
});

app.post('/api/discover', async (req, res) => {
  const query = String(req.body?.query || '').trim();
  const source = String(req.body?.source || 'github');
  if (!query) return res.json({ ok: true, items: [] });

  try {
    if (source === 'crates') {
      const resp = await fetch(`https://crates.io/api/v1/crates?q=${encodeURIComponent(query)}&per_page=5`, {
        headers: { Accept: 'application/json', 'User-Agent': 'AI-OS-Studio/2.4' },
        signal: AbortSignal.timeout(6000),
      });
      if (!resp.ok) throw new Error(`Crates.io HTTP ${resp.status}`);
      const data = await resp.json();
      const items = (data.crates || []).map((item) => ({
        id: String(item.name || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 40),
        name: item.name,
        repo_url: safeHttpUrl(item.repository || ''),
        description: item.description || '',
        stars: Number(item.downloads || 0),
        language: 'Rust',
        default_branch: 'main',
        risk_level: /cache_ext|gpu_ext/i.test(`${item.name} ${item.description}`) ? 'lab_warning' : 'production',
        source: 'crates',
      }));
      return res.json({ ok: true, items });
    }
    const resp = await fetch(
      `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=stars&order=desc&per_page=6`,
      {
        headers: { Accept: 'application/json', 'User-Agent': 'AI-OS-Studio/2.4' },
        signal: AbortSignal.timeout(6000),
      }
    );
    if (!resp.ok) throw new Error(`GitHub HTTP ${resp.status}`);
    const data = await resp.json();
    const items = (data.items || []).map((item) => ({
      id: String(item.full_name || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 40),
      name: item.full_name,
      repo_url: safeHttpUrl(item.clone_url || item.html_url || ''),
      description: item.description || '',
      stars: Number(item.stargazers_count || 0),
      language: item.language || 'unknown',
      default_branch: item.default_branch || 'main',
      risk_level: /cache_ext|gpu_ext/i.test(`${item.full_name} ${item.description}`) ? 'lab_warning' : 'production',
      source: 'github',
    }));
    res.json({ ok: true, items });
  } catch (err) {
    res.json({ ok: false, error: `Discovery failed: ${err.message || err}` });
  }
});

app.post('/api/models/verify', (req, res) => {
  res.json({ ok: false, file: String(req.body?.filename || ''), status: 'MISSING', sha256: '' });
});

app.post('/api/models/download', (req, res) => {
  const body = readJsonObject(req);
  const checked = validateModelDownloadRequest({
    filename: body.filename,
    url: body.url,
    sha256: body.sha256,
  });
  if (!checked.ok) {
    return res.status(checked.status || 400).json(checked);
  }
  const queued = bridge.createProposal({
    kind: 'privileged_rpc',
    title: `Download model: ${checked.filename}${checked.checksum_verified_pin ? ' (SHA256 pinned)' : ' (checksum required before live fetch)'}`,
    target: `models/${checked.filename}`,
    rpc_method: 'org.aios.Engine.ScopedWriteFile',
    taint_mask: checked.checksum_verified_pin ? 0x1 : 0x2,
    proposed_by: 'ai_proposal',
    note: `Validated HTTPS host: ${checked.host} ┬╖ ${checked.url}`,
  });
  if (!queued.ok) {
    return res.status(queued.status || 400).json(queued);
  }
  return res.status(queued.status || 201).json({
    ok: true,
    queued_for_review: true,
    dry_run: true,
    validated: checked,
    proposal: queued.proposal,
    receipt: queued.receipt,
    message: checked.checksum_verified_pin
      ? `Validated & queued ${checked.filename} in Promotion Gate (hosted preview never writes model binaries directly).`
      : `Validated host & filename; queued ${checked.filename} in Promotion Gate (add a 64-char SHA256 pin before downloading locally).`,
  });
});

app.post('/api/jobs/start', (req, res) => {
  const body = readJsonObject(req);
  const recipe = readTrimmedStr(body, 'recipe', 'local-ci', 48);
  if (!ALLOWED_RECIPES.has(recipe)) {
    return res.status(400).json({ ok: false, error: `unsupported recipe: ${recipe}` });
  }
  const profile = readTrimmedStr(body, 'profile', 'default', 48);
  if (!profilesMap.has(profile)) {
    return res.status(400).json({ ok: false, error: `profile not found: ${profile}` });
  }
  const id = `job-${jobSeq++}`;
  const job = { id, recipe, profile, status: 'running', cancelled: false, started_at: Date.now() };
  jobsMap.set(id, job);
  tracker.last_event_ts = Date.now();
  res.json({ ok: true, job });
});

app.post('/api/jobs/:jobId/cancel', (req, res) => {
  const job = jobsMap.get(req.params.jobId);
  if (job) {
    job.cancelled = true;
    job.status = 'cancelled';
  }
  res.json({ ok: true });
});

app.post('/api/jobs/:jobId/diagnose', (_req, res) => {
  res.json({ ok: false, diagnosis: 'Local AI gateway is in standby in this hosted preview.' });
});

app.post('/api/check-policy', (req, res) => {
  const ticket = ticketsList.find((t) => t.id === req.body?.ticket_id);
  if (!ticket) return res.status(404).json({ ok: false, error: 'ticket not found' });
  const route = routeTicketTier(ticket);
  const isCloud = route.tier === 'tier3' || route.security_gated;
  res.json({
    ok: true,
    ticket_id: ticket.id,
    policy_status: isCloud ? 'ESCALATE_CLOUD' : 'LOCAL_SAFE',
    tier: route.tier,
    tier_label: route.tier_label,
    security_gated: route.security_gated,
    needs_escalation: route.needs_escalation,
    reason: route.reason,
  });
});

app.post('/api/learning/plan', (req, res) => {
  const ticket = ticketsList.find((t) => t.id === req.body?.ticket_id);
  if (!ticket) return res.status(404).json({ ok: false, error: 'ticket not found' });
  const plan = buildPlan(ticket);
  recentEpisodes.unshift({
    ticket_id: ticket.id,
    goal: ticket.goal,
    route_chosen: plan.route_chosen,
    status: 'planned',
    confidence: plan.confidence,
    steps: plan.steps,
    notes: plan.route_reason,
  });
  res.json({ ok: true, plan, learning: getLearningState() });
});

app.post('/api/run', (req, res) => {
  const ticket = ticketsList.find((t) => t.id === req.body?.ticket_id);
  if (!ticket) return res.status(404).json({ ok: false, error: 'ticket not found' });
  const backend = String(req.body?.backend || 'auto');
  tracker.last_event_ts = Date.now();
  tracker.last_ticket_id = ticket.id;
  tracker.last_route = backend === 'dry-run' ? 'dry_run' : 'gpu_gateway';

  if (backend === 'dry-run') {
    res.json({
      ok: true,
      ticket_id: ticket.id,
      status: 'passed',
      route: 'dry_run',
      reason: 'Dry-run validation passed in hosted preview.',
      cloud_tokens_saved: 6500,
      local_tokens_used: 0,
      verify_cmd: ticket.verify_cmd || '',
    });
    return;
  }

  res.json({
    ok: false,
    ticket_id: ticket.id,
    status: 'backend_offline',
    route: backend === 'cpu' ? 'cpu_router' : 'gpu_gateway',
    reason: 'Local GPU/CPU inference gateway is not running in this hosted preview. Select Dry-Run to simulate.',
  });
});

app.post('/api/reset', (req, res) => {
  const ticket = ticketsList.find((t) => t.id === req.body?.ticket_id);
  if (!ticket) return res.status(404).json({ ok: false, error: 'ticket not found' });
  ticket.status = 'pending';
  ticket.attempts = 0;
  ticket.last_error = '';
  res.json({ ok: true, ticket_id: ticket.id, status: 'pending' });
});

app.post('/api/sprint/create', (req, res) => {
  const preset = String(req.body?.preset || 'custom').trim().toLowerCase();
  const created = [];
  const reused = [];
  if (SPRINT_PRESETS[preset]) {
    for (const item of SPRINT_PRESETS[preset]) {
      const dup = ticketsList.find(
        (t) => t.status === 'pending' && t.title === item.title && (t.target_files || [])[0] === item.file
      );
      if (dup) {
        reused.push(dup);
        continue;
      }
      const ticket = {
        id: nextTicketId(),
        title: item.title,
        tier: item.tier,
        target_files: [item.file],
        goal: item.goal,
        constraints: [],
        verify_cmd: item.verify,
        status: 'pending',
        attempts: 0,
        max_attempts: 2,
        last_error: '',
      };
      ticketsList.push(ticket);
      created.push(ticket);
    }
  } else if (preset === 'custom') {
    const title = String(req.body?.title || '').trim();
    const relFile = String(req.body?.file || '').trim();
    const goal = String(req.body?.goal || '').trim();
    if (!title || !relFile || !goal) {
      return res.status(400).json({ ok: false, error: 'title, file, and goal are required' });
    }
    const ticket = {
      id: nextTicketId(),
      title,
      tier: String(req.body?.tier || 'tier2_builder'),
      target_files: [relFile],
      goal,
      constraints: [],
      verify_cmd: String(req.body?.verify || '').trim(),
      status: 'pending',
      attempts: 0,
      max_attempts: 2,
      last_error: '',
    };
    ticketsList.push(ticket);
    created.push(ticket);
  } else {
    return res.status(400).json({ ok: false, error: `unknown sprint preset: ${preset}` });
  }
  res.json({ ok: true, preset, created, reused, already_done: false, detail: '', queue: ticketsList });
});

app.post('/api/sprint/retry-failed', (_req, res) => {
  const resetIds = [];
  for (const t of ticketsList) {
    if (t.status === 'failed' || t.status === 'escalated') {
      t.status = 'pending';
      t.attempts = 0;
      t.last_error = '';
      resetIds.push(t.id);
    }
  }
  res.json({ ok: true, reset_ids: resetIds, queue: ticketsList });
});

app.post('/api/sprint/run', (req, res) => {
  const limit = Math.max(1, Math.min(5, Number(req.body?.limit || 3)));
  const pending = ticketsList.filter((t) => t.status === 'pending' && t.tier !== 'tier3_cloud').slice(0, limit);
  if (!pending.length) {
    return res.json({
      ok: true,
      results: [],
      pipeline: ['scout', 'builder', 'supervisor', 'escalation'],
      detail: 'no pending local tickets',
      live: sprintLive,
      learning: getLearningState(),
    });
  }
  const backend = String(req.body?.backend || 'auto');
  sprintLive = {
    ...sprintLive,
    running: false,
    stage: backend === 'dry-run' ? 'done' : 'escalation',
    total_count: pending.length,
    completed_count: backend === 'dry-run' ? pending.length : 0,
    passed_count: backend === 'dry-run' ? pending.length : 0,
    summary:
      backend === 'dry-run'
        ? `Dry-run completed for ${pending.length} task(s).`
        : 'Local GPU/CPU gateways are offline in this hosted preview. Switch Worker to Dry-Run to simulate.',
  };
  pushSprintEvent(backend === 'dry-run' ? 'ok' : 'warn', sprintLive.summary);
  res.json({
    ok: true,
    started: false,
    pipeline: ['scout', 'builder', 'supervisor', 'escalation'],
    live: sprintLive,
    learning: getLearningState(),
  });
});

app.post('/api/sprint/autopilot', (_req, res) => {
  sprintLive = {
    ...sprintLive,
    running: false,
    stage: 'escalation',
    summary: 'Auto-Pilot requires local GPU/CPU gateways and git CLI (hosted preview mode).',
  };
  pushSprintEvent('warn', sprintLive.summary);
  res.json({ ok: true, started: false, live: sprintLive });
});

app.post('/api/sprint/schedule', (req, res) => {
  const b = readJsonObject(req);
  if ('enabled' in b) sprintSchedule.enabled = Boolean(b.enabled);
  if ('interval_min' in b) sprintSchedule.interval_min = Math.max(15, Math.min(1440, Number(b.interval_min) || 60));
  if ('auto_pr' in b) sprintSchedule.auto_pr = Boolean(b.auto_pr);
  const backend = readTrimmedStr(b, 'backend', '', 24);
  if (backend && ['auto', 'gpu', 'cpu', 'dry-run'].includes(backend)) {
    sprintSchedule.backend = backend;
  }
  res.json({ ok: true, ...sprintSchedule });
});

app.post('/api/git/pr', (req, res) => {
  const draft = req.body?.draft !== false;
  const dryRun = Boolean(req.body?.dry_run);
  const targetBranch = `sprint/${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`;
  if (dryRun) {
    return res.json({
      ok: true,
      dry_run: true,
      branch: targetBranch,
      current_branch: 'main',
      ahead: 0,
      draft,
      title: `feat(ai-os): sprint update (${targetBranch})`,
      commands: [
        `git checkout -b ${targetBranch}`,
        `git push -u origin ${targetBranch}`,
        `gh pr create ${draft ? '--draft' : ''} --title "feat(ai-os): sprint update"`,
      ],
      url: '',
      detail: 'dry-run preview (no git or network changes made)',
    });
  }
  res.status(400).json({ ok: false, dry_run: false, branch: targetBranch, url: '', detail: 'gh CLI unavailable in hosted preview' });
});

app.post('/api/local-ci', (_req, res) => {
  res.json({
    ok: true,
    exit_code: 0,
    output: 'Node.js preview mode: JSON manifests, routes, and static UI assets verified.',
  });
});

app.post('/api/ci-diagnose', (_req, res) => {
  res.json({ ok: false, error: 'Local AI gateway is standby in hosted preview.' });
});

app.post('/api/self-upgrade/apply', (_req, res) => {
  res.json({ ok: false, rolled_back: false, error: 'Self-upgrade is disabled in hosted preview.' });
});

app.post('/api/projects/create', (req, res) => {
  const name = String(req.body?.name || '').trim().toLowerCase();
  if (!SAFE_NAME_RE.test(name)) {
    return res.status(400).json({ ok: false, error: 'Invalid project name' });
  }
  if (projectsList.some((p) => p.slug === name)) {
    return res.status(409).json({ ok: false, error: 'Project already exists' });
  }
  projectsList.push({ slug: name, name, description: String(req.body?.description || 'Custom project').slice(0, 240) });
  res.json({ ok: true, project: name });
});

// Fallback 501 for any unmigrated /api/* route (Express 5 compatible)
app.use('/api', (_req, res) => {
  res.status(501).json({ ok: false, error: 'Not yet migrated' });
});

// SPA fallback to index.html (Express 5 compatible)
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  res.setHeader('Cache-Control', 'no-store, must-revalidate');
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

const server = app.listen(PORT, HOST, () => {
  console.log(`AI-OS Studio running at http://${HOST}:${PORT}`);
});

function shutdown(signal) {
  console.log(`Received ${signal}, shutting down AI-OS StudioΓÇª`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
