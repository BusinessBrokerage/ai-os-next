import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Pure Node.js OS <-> AI Connecting Layer engine (strictly outside bootable OS image).
 *
 * Portable 1-to-1 contract mapping for the frozen 26-module Python backend (tools/ai_forge/):
 *   - parseProtocolContract / classifyRpcRisk / verifyReceiptChain -> policy.py
 *   - createProposal / decideProposal / appendReceipt              -> ledger.py
 *   - routeTicketTier                                              -> router.py
 *   - buildEscalationPack (<= 1,500-token cap)                     -> escalation.py
 *   - reserveVram / releaseVram / yieldVramForGame                 -> policy.py + webapp.py
 */

export const BRIDGE_SCHEMA_VERSION = '1.0.0';
export const VRAM_INTERNAL_CAP_MB = 5300;
export const VRAM_EXTERNAL_CAP_MB = 4800;
export const VRAM_REFERENCE_TOTAL_MB = 6144;
export const MAX_ESCALATION_TOKENS = 1500;
export const MAX_RECEIPTS = 200;
export const MAX_PROPOSALS = 60;
export const CPU_COMPANION_MAX_RSS_MB = 2600;
export const ALLOWED_DOWNLOAD_HOSTS = new Set(['huggingface.co', 'hf.co', 'github.com', 'objects.githubusercontent.com']);
const SAFE_GGUF_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\.gguf$/;
const SHA256_RE = /^[0-9a-fA-F]{64}$/;

export const PRIORITY_LEVELS = {
  GameYield: 3,
  InteractiveUser: 2,
  BackgroundIndex: 1,
};

const RPC_RISK_CATALOG = {
  GetStatus: { category: 'telemetry', gate: 'read_only', taint_mask: 0x0, summary: 'Read daemon health and readiness state.' },
  ProbeHardware: { category: 'telemetry', gate: 'read_only', taint_mask: 0x0, summary: 'Inspect GPU/CPU/VRAM headroom and ceilings.' },
  SystemStatus: { category: 'telemetry', gate: 'read_only', taint_mask: 0x0, summary: 'Read systemd and host runtime summary.' },
  ListContainers: { category: 'telemetry', gate: 'read_only', taint_mask: 0x0, summary: 'List running or staged containers.' },
  InspectContainer: { category: 'telemetry', gate: 'read_only', taint_mask: 0x0, summary: 'Inspect container metadata and mounts.' },
  SelectInferencePlan: { category: 'routing', gate: 'read_only', taint_mask: 0x0, summary: 'Choose local/CPU inference plan inside VRAM budget.' },
  EvaluateIntent: { category: 'safety', gate: 'policy_checked', taint_mask: 0x1, summary: 'Run IntentGate taint and privilege check before mutation.' },
  YieldVramForGame: { category: 'hardware', gate: 'policy_checked', taint_mask: 0x0, summary: 'Preempt lower-priority GPU job down to 0 MB VRAM.' },
  ScopedReadFile: { category: 'filesystem', gate: 'approval_gated', taint_mask: 0x2, summary: 'Read allowlisted host path with secret-taint check.' },
  ScopedWriteFile: { category: 'filesystem', gate: 'approval_gated', taint_mask: 0x3, summary: 'Write allowlisted path (dry-run default, human approval required).' },
  ControlService: { category: 'systemd', gate: 'approval_gated', taint_mask: 0x1, summary: 'Start, stop, or restart systemd unit (human approval required).' },
  UpgradeBootc: { category: 'os_image', gate: 'approval_gated', taint_mask: 0x3, summary: 'Promote immutable bootc image (independent human gate required).' },
};

const PROTECTED_PATH_RE = /(crates\/ai-osd-core\/src\/intent\.rs|crates\/ai-osd-core\/src\/hardware\.rs|os\/Containerfile|\.github\/workflows\/|security\.rs|sandbox\.rs)/i;
const DOC_OR_TEST_RE = /(tests\/|docs\/|\.md$|benchmarks\/.*\.py$)/i;
const DISALLOWED_SELF_APPROVAL_ACTORS = new Set(['model', 'ai', 'ai_proposal', 'agent', 'auto', 'automated', 'system', 'bot', 'llm']);

function safeReadText(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return '';
  }
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex').slice(0, 16);
}

export function estimateTokens(text) {
  const s = String(text || '');
  return Math.ceil(s.length / 4);
}

export function classifyRpcRisk(shortName) {
  const known = RPC_RISK_CATALOG[shortName];
  if (known) {
    return { ...known, known: true };
  }
  // Fail-safe: any newly discovered unknown RPC requires explicit human approval until classified.
  return {
    category: 'unclassified',
    gate: 'approval_gated',
    taint_mask: 0x3,
    summary: 'Unclassified RPC method ΓÇö fail-safe approval gate enabled until reviewed.',
    known: false,
  };
}

/**
 * Dynamically discovers org.aios.Engine.* RPC methods and HudVarlinkEvent variants
 * directly from Rust daemon definitions (supports both 5-RPC preview and 12-RPC repo).
 */
export function parseProtocolContractFromText(protocolSrc = '', eventsSrc = '', opts = {}) {
  const socketMatch = protocolSrc.match(/DEFAULT_SOCKET_PATH\s*:\s*&str\s*=\s*"([^"]+)"/);
  const socketPath = socketMatch ? socketMatch[1] : '/run/ai-os/ai-osd.sock';

  // Extract enum RpcMethod variants (comments stripped)
  const rpcNames = [];
  const fullMethodMap = new Map();
  for (const m of protocolSrc.matchAll(/Self::([A-Za-z0-9_]+)\s*=>\s*"(org\.aios\.Engine\.[A-Za-z0-9_]+)"/g)) {
    const shortName = m[1];
    const fullName = m[2];
    if (!fullMethodMap.has(shortName)) {
      rpcNames.push(shortName);
      fullMethodMap.set(shortName, fullName);
    }
  }
  // Also catch any enum variant present without a mapped string (flags drift)
  const enumBlock = protocolSrc.match(/pub enum RpcMethod\s*\{([\s\S]*?)\}/);
  const unmappedVariants = [];
  if (enumBlock) {
    const body = enumBlock[1].replace(/\/\/.*$/gm, '');
    for (const raw of body.split(',')) {
      const name = raw.trim();
      if (name && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !fullMethodMap.has(name)) {
        unmappedVariants.push(name);
      }
    }
  }

  const rpcMethods = rpcNames.map((shortName) => {
    const risk = classifyRpcRisk(shortName);
    return {
      name: shortName,
      method: fullMethodMap.get(shortName),
      category: risk.category,
      gate: risk.gate,
      taint_mask: risk.taint_mask,
      summary: risk.summary,
      known: risk.known,
      matched: true,
    };
  });

  // Extract HudVarlinkEvent variants
  const hudEvents = [];
  const evBlock = eventsSrc.match(/pub enum HudVarlinkEvent\s*\{([\s\S]*?)\n\}/);
  if (evBlock) {
    for (const m of evBlock[1].matchAll(/^\s{4}([A-Z][A-Za-z0-9_]*)\s*\{/gm)) {
      hudEvents.push({ name: m[1], matched: true });
    }
  }

  const unknownMethods = rpcMethods.filter((r) => !r.known).map((r) => r.name);
  const hasDrift = unmappedVariants.length > 0 || (rpcMethods.length === 0 && Boolean(opts.expectFiles));
  const socketExists = Boolean(opts.socketExists);
  const transportState = socketExists ? 'live_socket' : 'dry_run_only';

  return {
    schema_version: BRIDGE_SCHEMA_VERSION,
    socket_path: socketPath,
    transport_state: transportState,
    transport_label: socketExists ? 'Live Socket' : 'Dry-Run / Standby',
    parity_status: hasDrift ? 'drift' : unknownMethods.length > 0 ? 'review' : 'matched',
    rpc_count: rpcMethods.length,
    event_count: hudEvents.length,
    approval_gated_count: rpcMethods.filter((r) => r.gate === 'approval_gated').length,
    rpc_methods: rpcMethods,
    hud_events: hudEvents,
    unknown_methods: unknownMethods,
    unmapped_variants: unmappedVariants,
    source_files_found: {
      protocol_rs: Boolean(protocolSrc.trim()),
      varlink_events_rs: Boolean(eventsSrc.trim()),
    },
    separation_clean: opts.separationClean !== false,
    checked_at: new Date().toISOString(),
  };
}

export function scanProtocolContract(rootDir, { separationClean = true } = {}) {
  const repoRoot = path.resolve(__dirname, '..');
  const protocolPath = path.join(repoRoot, 'crates', 'ai-osd-core', 'src', 'protocol.rs');
  const eventsPath = path.join(repoRoot, 'crates', 'ai-osd-core', 'src', 'varlink_events.rs');
  const protocolSrc = safeReadText(protocolPath);
  const eventsSrc = safeReadText(eventsPath);
  const socketMatch = protocolSrc.match(/DEFAULT_SOCKET_PATH\s*:\s*&str\s*=\s*"([^"]+)"/);
  const socketPath = socketMatch ? socketMatch[1] : '/run/ai-os/ai-osd.sock';
  let socketExists = false;
  try {
    socketExists = fs.existsSync(socketPath);
  } catch {
    socketExists = false;
  }
  return parseProtocolContractFromText(protocolSrc, eventsSrc, {
    socketExists,
    expectFiles: true,
    separationClean,
  });
}

/**
 * Deterministic 4-Tier routing ladder aligned with AGENTS.md.
 */
export function routeTicketTier(ticket = {}) {
  const files = Array.isArray(ticket.target_files) ? ticket.target_files : [];
  const attempts = Number(ticket.attempts || 0);
  const maxLocal = Math.min(2, Number(ticket.max_attempts || 2));
  const title = String(ticket.title || '');
  const securityGated =
    ticket.tier === 'tier3_cloud' ||
    /release blocker/i.test(title) ||
    files.some((f) => PROTECTED_PATH_RE.test(String(f)));

  if (ticket.status === 'passed') {
    return {
      tier: 'tier0',
      tier_label: 'Tier 0 ┬╖ Verified',
      attempts,
      max_local_attempts: maxLocal,
      security_gated: securityGated,
      needs_escalation: false,
      reason: 'Already verified; run deterministic checks only.',
    };
  }
  if (securityGated) {
    return {
      tier: 'tier3',
      tier_label: 'Tier 3 ┬╖ Cloud Gate',
      attempts,
      max_local_attempts: maxLocal,
      security_gated: true,
      needs_escalation: true,
      reason: 'Protected path or release blocker requires independent Tier 3 review.',
    };
  }
  if (attempts >= maxLocal || ticket.status === 'escalated' || ticket.status === 'failed') {
    return {
      tier: 'tier3',
      tier_label: 'Tier 3 ┬╖ Escalate',
      attempts,
      max_local_attempts: maxLocal,
      security_gated: false,
      needs_escalation: true,
      reason: `Reached local retry cap (${attempts}/${maxLocal}); escalate with compact pack.`,
    };
  }
  if (files.length > 0 && files.every((f) => DOC_OR_TEST_RE.test(String(f))) && !/implement|build|add/i.test(title)) {
    return {
      tier: 'tier1',
      tier_label: 'Tier 1 ┬╖ Local Scout',
      attempts,
      max_local_attempts: maxLocal,
      security_gated: false,
      needs_escalation: false,
      reason: 'Read/digest or doc check fits a lightweight local scout model.',
    };
  }
  return {
    tier: 'tier2',
    tier_label: 'Tier 2 ┬╖ Local Builder',
    attempts,
    max_local_attempts: maxLocal,
    security_gated: false,
    needs_escalation: false,
    reason: 'Scoped single-file edit fits local builder (max 2 retries, then Tier 0 verify).',
  };
}

/**
 * Generates a <= 1,500-token escalation pack containing only relevant invariants,
 * filtered error snippet, minimal scope, and one concrete review question.
 */
export function buildEscalationPack(ticket = {}, contract = null) {
  const route = routeTicketTier(ticket);
  const files = (Array.isArray(ticket.target_files) ? ticket.target_files : []).slice(0, 5);
  const invariants = [
    '- Studio remains strictly outside bootable OS image (zero Studio refs in os/Containerfile).',
    '- Workstation ceiling: 1 GPU model max, 5,300 MB internal / 4,800 MB external VRAM cap.',
    '- Dry-run default; no AI model may approve its own promotion.',
  ];
  if (contract) {
    invariants.push(`- Bridge contract: ${contract.rpc_count} RPC methods ┬╖ ${contract.event_count} events (${contract.parity_status}).`);
  }

  const rawErr = String(ticket.last_error || '').trim();
  const filteredErr = rawErr
    ? rawErr
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, 8)
        .join('\n')
        .slice(0, 900)
    : 'No failing log recorded yet.';

  const header = [
    `# Escalation Pack ΓÇö ${String(ticket.id || 'UNKNOWN')}`,
    `Route: ${route.tier_label} (${route.attempts}/${route.max_local_attempts} local tries)`,
    `Title: ${String(ticket.title || 'Untitled').slice(0, 140)}`,
    `Target: ${files.length ? files.join(', ') : 'None specified'}`,
    '',
    '## Relevant Invariants',
    ...invariants,
    '',
    '## Filtered Failure / Status Note',
    filteredErr,
    '',
    '## Minimal Scope',
    String(ticket.goal || 'Verify smallest safe change and keep Tier 0 checks green.').slice(0, 600),
    ticket.verify_cmd ? `Verify cmd: ${String(ticket.verify_cmd).slice(0, 180)}` : '',
    '',
    '## One Concrete Question',
    route.security_gated
      ? 'Does the proposed minimal diff preserve taint isolation, rollback safety, and OS/Studio separation?'
      : 'What is the smallest surgical fix to satisfy the verify command without expanding scope?',
  ]
    .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
    .join('\n');

  // Hard cap to <= MAX_ESCALATION_TOKENS (~4 chars/token)
  const maxChars = MAX_ESCALATION_TOKENS * 4;
  const packText = header.length > maxChars ? `${header.slice(0, maxChars - 24)}\nΓÇª [capped <=1500 tok]` : header;

  return {
    ticket_id: String(ticket.id || ''),
    route,
    token_estimate: estimateTokens(packText),
    max_tokens: MAX_ESCALATION_TOKENS,
    within_budget: estimateTokens(packText) <= MAX_ESCALATION_TOKENS,
    text: packText,
  };
}

function computeReceiptHash(entry) {
  const payload = JSON.stringify({
    receipt_id: entry.receipt_id,
    proposal_id: entry.proposal_id || '',
    ticket_id: entry.ticket_id || '',
    action: entry.action,
    tier: entry.tier,
    decision: entry.decision,
    actor: entry.actor,
    summary: entry.summary,
    prev_hash: entry.prev_hash,
    timestamp: entry.timestamp,
  });
  return sha256Hex(payload);
}

export function verifyReceiptChain(receipts = [], anchorHash = 'genesis') {
  if (!Array.isArray(receipts) || receipts.length === 0) {
    return { valid: true, checked: 0, broken_at: null };
  }
  // Receipts are stored newest-first; validate oldest -> newest
  const chronological = receipts.slice().reverse();
  let expectedPrev = anchorHash || 'genesis';
  for (const r of chronological) {
    if (r.prev_hash !== expectedPrev) {
      return { valid: false, checked: chronological.length, broken_at: r.receipt_id };
    }
    const recomputed = computeReceiptHash(r);
    if (r.entry_hash !== recomputed) {
      return { valid: false, checked: chronological.length, broken_at: r.receipt_id };
    }
    expectedPrev = r.entry_hash;
  }
  return { valid: true, checked: chronological.length, broken_at: null };
}

function defaultBridgeState() {
  return {
    schema_version: BRIDGE_SCHEMA_VERSION,
    dry_run_default: true,
    external_monitor: false,
    vram: {
      active_model: null, // { id, name, vram_mb, priority, priority_level, mode, reserved_at }
      cpu_companion: null, // { id, name, rss_mb, roles[], vram_mb: 0, mode, reserved_at }
    },
    proposals: [],
    receipts: [],
    receipt_anchor_hash: 'genesis',
  };
}

function atomicWriteJson(filePath, data) {
  try {
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
    return true;
  } catch {
    return false;
  }
}

export function createBridgeEngine({ rootDir, stateFilePath, getSeparationClean, getTickets }) {
  const persistPath = stateFilePath || path.join(rootDir, '.studio-bridge-state.json');

  let state = defaultBridgeState();
  try {
    if (fs.existsSync(persistPath)) {
      const parsed = JSON.parse(fs.readFileSync(persistPath, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object') {
        state = {
          ...defaultBridgeState(),
          ...parsed,
          vram: {
            active_model: parsed.vram?.active_model || null,
            cpu_companion: parsed.vram?.cpu_companion && typeof parsed.vram.cpu_companion === 'object'
              ? { ...parsed.vram.cpu_companion, vram_mb: 0 }
              : null,
          },
          proposals: Array.isArray(parsed.proposals) ? parsed.proposals.slice(0, MAX_PROPOSALS) : [],
          receipts: Array.isArray(parsed.receipts) ? parsed.receipts.slice(0, MAX_RECEIPTS) : [],
          receipt_anchor_hash: typeof parsed.receipt_anchor_hash === 'string' && parsed.receipt_anchor_hash ? parsed.receipt_anchor_hash : 'genesis',
        };
      }
    }
  } catch {
    state = defaultBridgeState();
  }

  function save() {
    if (persistPath) atomicWriteJson(persistPath, state);
  }

  function appendReceipt({ proposal_id = '', ticket_id = '', action, tier = 'tier0', decision, actor = 'system_gate', summary }) {
    const prevHash = state.receipts.length > 0 ? state.receipts[0].entry_hash : 'genesis';
    const entry = {
      receipt_id: `rcp_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      proposal_id: String(proposal_id || ''),
      ticket_id: String(ticket_id || ''),
      action: String(action || 'check').slice(0, 80),
      tier: String(tier || 'tier0').slice(0, 24),
      decision: String(decision || 'dry_run').slice(0, 24),
      actor: String(actor || 'system_gate').slice(0, 32),
      summary: String(summary || '').slice(0, 240),
      prev_hash: prevHash,
      timestamp: new Date().toISOString(),
    };
    entry.entry_hash = computeReceiptHash(entry);
    state.receipts.unshift(entry);
    if (state.receipts.length > MAX_RECEIPTS) {
      const dropped = state.receipts.slice(MAX_RECEIPTS);
      state.receipts = state.receipts.slice(0, MAX_RECEIPTS);
      // Preserve the hash chain anchor at the newest dropped receipt so Self-Check stays valid past 200 entries
      if (dropped.length > 0 && dropped[0]?.entry_hash) {
        state.receipt_anchor_hash = dropped[0].entry_hash;
      }
    }
    save();
    return entry;
  }

  function getVramCapMb(externalMonitor = state.external_monitor) {
    return externalMonitor ? VRAM_EXTERNAL_CAP_MB : VRAM_INTERNAL_CAP_MB;
  }

  function getVramStatus() {
    const capMb = getVramCapMb();
    const active = state.vram.active_model;
    const cpu = state.vram.cpu_companion;
    return {
      cap_mb: capMb,
      internal_cap_mb: VRAM_INTERNAL_CAP_MB,
      external_cap_mb: VRAM_EXTERNAL_CAP_MB,
      total_mb: VRAM_REFERENCE_TOTAL_MB,
      external_monitor: Boolean(state.external_monitor),
      used_mb: active ? active.vram_mb : 0,
      headroom_mb: Math.max(0, capMb - (active ? active.vram_mb : 0)),
      resident_count: active ? 1 : 0,
      max_resident_models: 1,
      active_model: active,
      cpu_companion: cpu,
      cpu_resident_count: cpu ? 1 : 0,
      cpu_max_rss_mb: CPU_COMPANION_MAX_RSS_MB,
      dual_use_active: Boolean(active && cpu) || Boolean(active && Array.isArray(active.roles) && active.roles.length > 1),
      mode: active ? active.mode : cpu ? 'cpu_only' : 'standby',
      priority_levels: PRIORITY_LEVELS,
    };
  }

  function getContract() {
    const separationClean = typeof getSeparationClean === 'function' ? Boolean(getSeparationClean()) : true;
    return scanProtocolContract(rootDir, { separationClean });
  }

  function getOverview() {
    const contract = getContract();
    const vram = getVramStatus();
    const pendingProposals = state.proposals.filter((p) => p.status === 'pending_review');
    const chain = verifyReceiptChain(state.receipts, state.receipt_anchor_hash);
    const tickets = typeof getTickets === 'function' ? getTickets() : [];
    const tierCounts = { tier0: 0, tier1: 0, tier2: 0, tier3: 0 };
    for (const t of tickets) {
      const r = routeTicketTier(t);
      tierCounts[r.tier] = (tierCounts[r.tier] || 0) + 1;
    }

    return {
      ok: true,
      schema_version: BRIDGE_SCHEMA_VERSION,
      dry_run_default: true,
      contract,
      vram,
      gate: {
        pending_count: pendingProposals.length,
        proposals: state.proposals.slice(0, 20),
      },
      receipts: {
        total: state.receipts.length,
        chain_valid: chain.valid,
        chain_checked: chain.checked,
        items: state.receipts.slice(0, 40),
      },
      routing: {
        tier_counts: tierCounts,
        open_escalation_candidates: tickets.filter((t) => t.status !== 'passed' && routeTicketTier(t).needs_escalation).length,
      },
    };
  }

  function createProposal(input = {}) {
    const contract = getContract();
    const kind = String(input.kind || 'policy_change').slice(0, 40);
    const allowedKinds = new Set(['image_promotion', 'draft_pr', 'policy_change', 'security_ticket', 'self_upgrade', 'privileged_rpc']);
    const safeKind = allowedKinds.has(kind) ? kind : 'policy_change';
    const title = String(input.title || '').trim().slice(0, 140);
    if (!title) {
      return { ok: false, status: 400, error: 'Proposal title is required.' };
    }
    const target = String(input.target || 'os/Containerfile').trim().slice(0, 160);
    const rpcMethod = String(input.rpc_method || '').trim().slice(0, 64);
    const rpcRisk = rpcMethod ? classifyRpcRisk(rpcMethod.replace(/^org\.aios\.Engine\./, '')) : null;
    const taintMask = Number.isInteger(input.taint_mask) ? Math.max(0, Math.min(3, input.taint_mask)) : (rpcRisk ? rpcRisk.taint_mask : 0x1);
    const proposedBy = String(input.proposed_by || 'ai_proposal').slice(0, 32);
    const vram = getVramStatus();

    const checks = {
      boundary_clean: contract.separation_clean,
      dry_run_previewed: true,
      vram_safe: vram.used_mb <= vram.cap_mb && vram.resident_count <= 1,
      taint_cleared: taintMask < 0x3,
      independent_reviewer_required: true,
    };

    const proposal = {
      id: `prop_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      kind: safeKind,
      title,
      target,
      rpc_method: rpcMethod || null,
      tier: safeKind === 'image_promotion' || safeKind === 'security_ticket' || (rpcRisk && rpcRisk.gate === 'approval_gated') ? 'tier3' : 'tier2',
      taint_mask: taintMask,
      dry_run: true,
      checks,
      status: 'pending_review',
      proposed_by: proposedBy,
      reviewed_by: null,
      note: String(input.note || '').slice(0, 300),
      created_at: new Date().toISOString(),
      decided_at: null,
    };

    state.proposals.unshift(proposal);
    if (state.proposals.length > MAX_PROPOSALS) {
      state.proposals = state.proposals.slice(0, MAX_PROPOSALS);
    }
    const receipt = appendReceipt({
      proposal_id: proposal.id,
      ticket_id: input.ticket_id || '',
      action: rpcMethod || safeKind,
      tier: proposal.tier,
      decision: 'dry_run',
      actor: proposedBy,
      summary: `Dry-run proposal queued for independent review: ${title}`,
    });
    return { ok: true, status: 201, proposal, receipt };
  }

  function decideProposal(proposalId, input = {}) {
    const proposal = state.proposals.find((p) => p.id === proposalId);
    if (!proposal) {
      return { ok: false, status: 404, error: 'Proposal not found.' };
    }
    if (proposal.status !== 'pending_review') {
      return { ok: false, status: 409, error: `Proposal already decided (${proposal.status}).` };
    }

    const decision = String(input.decision || '').trim().toLowerCase();
    if (decision !== 'approved' && decision !== 'rejected') {
      return { ok: false, status: 400, error: 'Decision must be "approved" or "rejected".' };
    }

    const actor = String(input.actor || '').trim().toLowerCase();
    const humanConfirmed = input.human_confirmed === true;

    // Hard security gate: no model or unconfirmed automated caller may approve its own promotion.
    if (decision === 'approved' && (!actor || DISALLOWED_SELF_APPROVAL_ACTORS.has(actor) || !humanConfirmed)) {
      const receipt = appendReceipt({
        proposal_id: proposal.id,
        action: proposal.rpc_method || proposal.kind,
        tier: proposal.tier,
        decision: 'blocked',
        actor: actor || 'unknown',
        summary: `Blocked self-approval or unconfirmed promotion attempt on ${proposal.id}.`,
      });
      return {
        ok: false,
        status: 403,
        error: 'Models and automated callers cannot approve promotions. Explicit human confirmation is required.',
        receipt,
      };
    }

    // Re-check repo boundary before approving OS-affecting promotion
    const contract = getContract();
    if (decision === 'approved' && !contract.separation_clean) {
      const receipt = appendReceipt({
        proposal_id: proposal.id,
        action: proposal.rpc_method || proposal.kind,
        tier: proposal.tier,
        decision: 'blocked',
        actor: 'system_gate',
        summary: `Blocked approval of ${proposal.id}: Studio files leaked into os/Containerfile.`,
      });
      return {
        ok: false,
        status: 409,
        error: 'Repo boundary check failed ΓÇö remove Studio references from os/Containerfile before approving.',
        receipt,
      };
    }

    proposal.status = decision;
    proposal.reviewed_by = actor || 'human_operator';
    proposal.decision_note = String(input.note || '').slice(0, 240);
    proposal.decided_at = new Date().toISOString();
    proposal.checks.boundary_clean = contract.separation_clean;

    const receipt = appendReceipt({
      proposal_id: proposal.id,
      action: proposal.rpc_method || proposal.kind,
      tier: proposal.tier,
      decision,
      actor: proposal.reviewed_by,
      summary: `${decision === 'approved' ? 'Human approved' : 'Human rejected'} proposal: ${proposal.title}`,
    });

    return { ok: true, status: 200, proposal, receipt };
  }

  function reserveVram(input = {}) {
    const rawVram = Number(input.vram_mb);
    if (!Number.isFinite(rawVram) || rawVram < 0) {
      return { ok: false, status: 400, error: 'vram_mb must be a non-negative finite number.' };
    }
    const vramMb = Math.round(rawVram);
    const externalMonitor = typeof input.external_monitor === 'boolean' ? input.external_monitor : state.external_monitor;
    state.external_monitor = externalMonitor;
    const capMb = getVramCapMb(externalMonitor);
    const modelName = String(input.model || 'local-model').trim().slice(0, 80);
    const modelId = String(input.id || modelName).trim().slice(0, 80);
    const priorityName = PRIORITY_LEVELS[input.priority] ? input.priority : 'InteractiveUser';
    const priorityLevel = PRIORITY_LEVELS[priorityName];
    const mode = input.mode === 'measured' ? 'measured' : 'configured';

    // Strict 1-resident-GPU-model ceiling (unless strictly higher priority preempts)
    const active = state.vram.active_model;
    if (active && active.id !== modelId) {
      if (priorityLevel > active.priority_level) {
        appendReceipt({
          action: 'YieldVramForGame',
          tier: 'tier0',
          decision: 'preempted',
          actor: 'system_gate',
          summary: `${priorityName} preempted ${active.name} (${active.vram_mb} MB) to 0 MB.`,
        });
      } else {
        const receipt = appendReceipt({
          action: 'vram_reserve',
          tier: 'tier2',
          decision: 'vram_blocked',
          actor: 'system_gate',
          summary: `Blocked ${modelName} (${vramMb} MB): ${active.name} already holds the 1 GPU slot.`,
        });
        return {
          ok: false,
          status: 409,
          error: `Only 1 GPU model may run at a time (${active.name} is active). Release it first or route to CPU / Tier 0 (0 MB VRAM).`,
          fallback: 'cpu_tier0',
          vram: getVramStatus(),
          receipt,
        };
      }
    }

    if (vramMb > capMb) {
      const receipt = appendReceipt({
        action: 'vram_reserve',
        tier: 'tier2',
        decision: 'vram_blocked',
        actor: 'system_gate',
        summary: `Blocked ${modelName} (${vramMb} MB > ${capMb} MB cap).`,
      });
      return {
        ok: false,
        status: 409,
        error: `${modelName} requires ${vramMb} MB VRAM, exceeding the ${capMb} MB safety ceiling. Use a smaller quant or CPU / Tier 0 fallback.`,
        fallback: 'cpu_tier0',
        vram: getVramStatus(),
        receipt,
      };
    }

    state.vram.active_model = {
      id: modelId,
      name: modelName,
      vram_mb: vramMb,
      priority: priorityName,
      priority_level: priorityLevel,
      mode,
      reserved_at: new Date().toISOString(),
    };
    save();
    const receipt = appendReceipt({
      action: 'SelectInferencePlan',
      tier: 'tier2',
      decision: 'dry_run',
      actor: 'user',
      summary: `Reserved 1 GPU slot for ${modelName} (${vramMb}/${capMb} MB ┬╖ ${mode}).`,
    });
    return { ok: true, status: 200, vram: getVramStatus(), receipt };
  }

  function reserveCpuCompanion(input = {}) {
    const modelName = String(input.model || 'LFM3-1.7B-Q4_K_M.gguf').trim().slice(0, 80);
    const modelId = String(input.id || modelName).trim().slice(0, 80);
    const rawRss = input.rss_mb === undefined || input.rss_mb === null || input.rss_mb === '' ? 1100 : Number(input.rss_mb);
    if (!Number.isFinite(rawRss) || rawRss < 0) {
      return { ok: false, status: 400, error: 'rss_mb must be a non-negative finite number.' };
    }
    const rssMb = Math.round(rawRss);
    const rawRoles = Array.isArray(input.roles) ? input.roles : ['scout', 'embed'];
    const roles = rawRoles.map((r) => String(r).trim().slice(0, 24)).filter(Boolean).slice(0, 4);
    if (rssMb > CPU_COMPANION_MAX_RSS_MB) {
      const receipt = appendReceipt({
        action: 'cpu_companion_reserve',
        tier: 'tier1',
        decision: 'vram_blocked',
        actor: 'system_gate',
        summary: `Blocked CPU companion ${modelName}: ${rssMb} MB RSS exceeds ${CPU_COMPANION_MAX_RSS_MB} MB budget.`,
      });
      return {
        ok: false,
        status: 409,
        error: `${modelName} needs ${rssMb} MB host RAM, exceeding the ${CPU_COMPANION_MAX_RSS_MB} MB CPU companion budget.`,
        vram: getVramStatus(),
        receipt,
      };
    }
    state.vram.cpu_companion = {
      id: modelId,
      name: modelName,
      rss_mb: rssMb,
      vram_mb: 0, // Strictly 0 MB GPU VRAM
      roles: roles.length ? roles : ['scout'],
      mode: 'configured',
      reserved_at: new Date().toISOString(),
    };
    save();
    const receipt = appendReceipt({
      action: 'cpu_companion_reserve',
      tier: 'tier1',
      decision: 'dry_run',
      actor: 'user',
      summary: `Dual-use CPU companion ${modelName} (${rssMb} MB RAM, 0 MB VRAM ┬╖ roles: ${(roles.length ? roles : ['scout']).join(', ')}).`,
    });
    return { ok: true, status: 200, vram: getVramStatus(), receipt };
  }

  function releaseCpuCompanion() {
    const prev = state.vram.cpu_companion;
    state.vram.cpu_companion = null;
    save();
    const receipt = appendReceipt({
      action: 'cpu_companion_release',
      tier: 'tier0',
      decision: 'approved',
      actor: 'user',
      summary: prev ? `Released CPU companion ${prev.name}.` : 'CPU companion already idle.',
    });
    return { ok: true, status: 200, vram: getVramStatus(), receipt };
  }

  function yieldVram({ reason = 'GameYield' } = {}) {
    const prev = state.vram.active_model;
    state.vram.active_model = null;
    save();
    const receipt = appendReceipt({
      action: 'YieldVramForGame',
      tier: 'tier0',
      decision: 'approved',
      actor: 'user',
      summary: prev
        ? `${reason}: released ${prev.name} (${prev.vram_mb} MB) ΓåÆ 0 MB AI VRAM.`
        : `${reason}: confirmed 0 MB AI VRAM reserved.`,
    });
    return {
      ok: true,
      status: 200,
      ai_vram_mb: 0,
      released: prev ? prev.name : null,
      vram: getVramStatus(),
      receipt,
    };
  }

  function setExternalMonitor(enabled) {
    state.external_monitor = Boolean(enabled);
    save();
    return getVramStatus();
  }

  function exportAuditMarkdown() {
    const ov = getOverview();
    const lines = [
      '# AI-OS Bridge Audit Snapshot',
      '',
      `- Schema: v${ov.schema_version}`,
      `- Contract: ${ov.contract.rpc_count} RPC ┬╖ ${ov.contract.event_count} Events (${ov.contract.parity_status})`,
      `- Transport: ${ov.contract.transport_label}`,
      `- Mode: Dry-Run Default`,
      `- Repo Boundary: ${ov.contract.separation_clean ? 'Clean (0 Studio refs in OS)' : 'Check Required'}`,
      `- VRAM Guard: ${ov.vram.used_mb} / ${ov.vram.cap_mb} MB (${ov.vram.resident_count}/1 GPU slot)`,
      `- CPU Companion: ${ov.vram.cpu_companion ? `${ov.vram.cpu_companion.name} (${ov.vram.cpu_companion.rss_mb} MB RAM ┬╖ 0 MB VRAM)` : 'Idle (0/1)'}`,
      `- Pending Approvals: ${ov.gate.pending_count}`,
      `- Receipt Chain: ${ov.receipts.chain_valid ? 'Valid' : 'Broken'} (${ov.receipts.chain_checked} checked)`,
      '',
      '## Recent Receipts',
      '| Time | Action | Tier | Decision | Actor | Summary |',
      '| :--- | :--- | :--- | :--- | :--- | :--- |',
      ...ov.receipts.items.slice(0, 30).map((r) => `| ${r.timestamp} | ${r.action} | ${r.tier} | ${r.decision} | ${r.actor} | ${String(r.summary).replace(/\|/g, '/')} |`),
    ];
    return lines.join('\n');
  }

  return {
    getContract,
    getOverview,
    getVramStatus,
    createProposal,
    decideProposal,
    reserveVram,
    reserveCpuCompanion,
    releaseCpuCompanion,
    yieldVram,
    setExternalMonitor,
    appendReceipt,
    exportAuditMarkdown,
    routeTicketTier,
    buildEscalationPack,
    verifyReceiptChain: () => verifyReceiptChain(state.receipts, state.receipt_anchor_hash),
  };
}

export function validateModelDownloadRequest(input = {}) {
  const filename = String(input.filename || '').trim();
  const rawUrl = String(input.url || '').trim();
  const sha256 = String(input.sha256 || '').trim().toLowerCase();

  if (!SAFE_GGUF_NAME_RE.test(filename) || filename.includes('..')) {
    return { ok: false, status: 400, error: 'Filename must be a safe .gguf basename with no path separators.' };
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return { ok: false, status: 400, error: 'Download URL must be a valid HTTPS link.' };
  }
  if (parsedUrl.protocol !== 'https:') {
    return { ok: false, status: 400, error: 'Only HTTPS download URLs are permitted.' };
  }
  if (!ALLOWED_DOWNLOAD_HOSTS.has(parsedUrl.hostname.toLowerCase())) {
    return {
      ok: false,
      status: 400,
      error: `Host "${parsedUrl.hostname}" is not allowlisted. Use huggingface.co, hf.co, github.com, or objects.githubusercontent.com.`,
    };
  }
  const hasChecksum = Boolean(sha256);
  if (hasChecksum && !SHA256_RE.test(sha256)) {
    return { ok: false, status: 400, error: 'SHA256 must be a valid 64-character hex string.' };
  }
  return {
    ok: true,
    filename,
    url: parsedUrl.toString(),
    host: parsedUrl.hostname.toLowerCase(),
    sha256: hasChecksum ? sha256 : null,
    checksum_verified_pin: hasChecksum,
  };
}

export function classifyHfModelForLaptop(item = {}, externalMonitor = false) {
  const id = String(item.id || item.modelId || '');
  const hay = `${id} ${(item.tags || []).join(' ')}`.toLowerCase();
  const capMb = externalMonitor ? VRAM_EXTERNAL_CAP_MB : VRAM_INTERNAL_CAP_MB;
  // Heuristic parameter size from model name
  const m = id.match(/(\d+(?:\.\d+)?)\s*[bB](?![a-zA-Z])/);
  const billions = m ? Number(m[1]) : null;
  if (/embed|bge|nomic|minilm|rerank/i.test(hay)) {
    return { fit: 'cpu_companion', slot: 'cpu', est_vram_mb: 0, fit_label: 'CPU Companion (0 MB VRAM)' };
  }
  if (billions !== null && billions <= 2.2) {
    return { fit: 'cpu_companion', slot: 'cpu', est_vram_mb: 0, fit_label: 'Dual-Use Tiny (CPU 0 MB / GPU)' };
  }
  if (billions !== null && billions <= 9.5) {
    const isLarge = billions > 5;
    const est = isLarge ? (externalMonitor ? 4700 : 4950) : 3200;
    if (est <= capMb) {
      return { fit: 'fits_6gb', slot: 'gpu', est_vram_mb: est, fit_label: isLarge ? `Fits (IQ3 ~${est} MB)` : `Fits (Q4 ~${est} MB)` };
    }
    return { fit: 'gated_over_cap', slot: 'gpu', est_vram_mb: est, fit_label: `Tight (${est} > ${capMb} MB)` };
  }
  if (billions !== null && billions > 9.5) {
    return { fit: 'gated_over_cap', slot: 'gated', est_vram_mb: null, fit_label: 'Gated (Over 6 GB VRAM)' };
  }
  return { fit: 'review', slot: 'review', est_vram_mb: null, fit_label: 'Check Quant Size' };
}

function readJsonSafeLocal(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

export function recommendModelsForTask({ rootDir, query = '', ticket = null, externalMonitor = false } = {}) {
  const manifest = readJsonSafeLocal(path.join(rootDir, 'benchmarks', 'models.manifest.json')) || {};
  const packsData = readJsonSafeLocal(path.join(rootDir, 'knowledge', 'packs.manifest.json')) || {};
  const scenarios = Array.isArray(manifest.scenarios) ? manifest.scenarios : [];
  const aux = Array.isArray(manifest.auxiliary_models) ? manifest.auxiliary_models : [];
  const packs = Array.isArray(packsData.packs) ? packsData.packs : Array.isArray(packsData) ? packsData : [];

  const text = `${query || ''} ${ticket?.title || ''} ${ticket?.goal || ''} ${(ticket?.target_files || []).join(' ')}`.toLowerCase();
  const isVision = /\b(vision|image|screenshot|ui|hud|qml|screen|css|layout)\b/i.test(text);
  const isCodeDeep = /\b(rust|kernel|bpf|ebpf|landlock|refactor|arch|architecture|security|intent\.rs|hardware\.rs|bootc)\b/i.test(text);
  const isEmbedOrSearch = /\b(search|embed|embedding|knowledge|memory|rrf|fsrs|digest|summary|log|logs|doc|docs)\b/i.test(text);
  const capMb = externalMonitor ? VRAM_EXTERNAL_CAP_MB : VRAM_INTERNAL_CAP_MB;

  let primaryScenario;
  let rationale;
  if (isVision) {
    primaryScenario = scenarios.find((s) => s.id === 'scenario-3-vision-copilot') || scenarios[0];
    rationale = 'Vision/UI task matches Qwen3.5-4B + mmproj inside 6 GB VRAM (can dual-use for text + layout checks).';
  } else if (isCodeDeep && !externalMonitor) {
    primaryScenario = scenarios.find((s) => s.id === 'scenario-2-deep-architect') || scenarios[0];
    rationale = 'Deep Rust/architecture/security task favors Qwen3.5-9B UD-IQ3_XXS on internal display (strictly 1 GPU slot).';
  } else if (isEmbedOrSearch) {
    primaryScenario = scenarios.find((s) => s.id === 'scenario-5-battery-cpu') || scenarios[0];
    rationale = 'Search/digest/doc task runs smoothly on tiny LFM3-1.7B CPU model using 0 MB GPU VRAM.';
  } else {
    primaryScenario = scenarios.find((s) => s.id === 'scenario-1-daily-flow') || scenarios[0];
    rationale = 'Balanced daily local task fits Qwen3.5-4B Q4_K_M with fast turnaround and generous VRAM headroom.';
  }

  const watcher = aux.find((a) => a.id === 'cpu-watcher') || null;
  const embedder = aux.find((a) => a.id === 'cpu-embed') || null;
  const companion = isEmbedOrSearch ? (embedder || watcher) : (watcher || embedder);

  // Local knowledge matches
  const qTokens = text.split(/[^a-z0-9_.-]+/).filter((w) => w.length >= 3).slice(0, 8);
  const knowledgeMatches = packs
    .filter((p) => {
      const hay = JSON.stringify(p).toLowerCase();
      return qTokens.length === 0 || qTokens.some((tok) => hay.includes(tok));
    })
    .slice(0, 5)
    .map((p) => ({
      id: p.id || p.name || 'pack',
      title: p.title || p.name || p.id || 'Knowledge Pack',
      summary: p.description || p.summary || p.role || 'Local knowledge pack',
    }));

  // Also match local docs filenames
  let docMatches = [];
  try {
    const docsDir = path.join(rootDir, 'docs');
    if (fs.existsSync(docsDir)) {
      docMatches = fs.readdirSync(docsDir)
        .filter((f) => f.endsWith('.md'))
        .filter((f) => qTokens.length === 0 || qTokens.some((tok) => f.toLowerCase().includes(tok)))
        .slice(0, 4)
        .map((f) => `docs/${f}`);
    }
  } catch {}

  const suggestedHfQuery = isVision
    ? 'Qwen3.5-4B GGUF'
    : isCodeDeep
      ? 'Qwen3.5-9B IQ3 GGUF'
      : isEmbedOrSearch
        ? 'nomic-embed-text GGUF'
        : 'Qwen3.5-4B Q4_K_M GGUF';

  return {
    ok: true,
    query: query || ticket?.id || 'general-local-task',
    vram_cap_mb: capMb,
    dual_use_strategy: '1 GPU primary model + 1 tiny CPU companion (0 MB GPU VRAM) ΓÇö zero concurrent GPU jobs.',
    primary: primaryScenario
      ? {
          id: primaryScenario.id,
          name: primaryScenario.name,
          model_file: primaryScenario.model_file,
          device: primaryScenario.device,
          sha256: primaryScenario.sha256 || null,
          max_vram_mb: primaryScenario.device === 'cpu' ? 0 : (externalMonitor ? primaryScenario.max_vram_external_mb : primaryScenario.max_vram_internal_mb),
          est_vram_mb: primaryScenario.device === 'cpu'
            ? 0
            : /9B/i.test(primaryScenario.model_file || '')
              ? 4650
              : /mmproj/i.test(primaryScenario.mmproj_file || '')
                ? 4000
                : 3200,
          target_tok_s: primaryScenario.target_tok_s || null,
          dual_use_roles: primaryScenario.device === 'cpu' ? ['scout', 'digest', 'fallback'] : ['builder', 'reviewer', 'scout-reuse'],
          notes: primaryScenario.notes || '',
        }
      : null,
    cpu_companion: companion
      ? {
          id: companion.id,
          model_file: companion.model_file,
          device: 'cpu',
          vram_mb: 0,
          max_rss_mb: companion.max_rss_mb || 1100,
          sha256: companion.sha256 || null,
          dual_use_roles: companion.id === 'cpu-embed' ? ['embed', 'rrf-search'] : ['scout', 'log-filter', 'draft'],
        }
      : null,
    rationale,
    suggested_hf_query: suggestedHfQuery,
    knowledge_matches: knowledgeMatches,
    doc_matches: docMatches,
    download_policy: 'Dry-run default: downloads queue a Promotion Gate proposal requiring HTTPS allowlist + SHA256 review.',
  };
}

export function runStudioSelfCheck({ rootDir, bridge, tickets = [], profilesCount = 0, port = 3000 }) {
  const t0 = Date.now();
  const checks = [];

  // 1. Runtime & memory headroom
  const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  checks.push({
    id: 'runtime',
    name: 'Studio Runtime & Memory',
    status: rssMb < 1024 ? 'pass' : 'warn',
    detail: `Node ${process.version} ┬╖ port ${port} ┬╖ ${rssMb} MB RSS`,
  });

  // 2. Dynamic OS <-> AI Contract parity
  const contract = bridge.getContract();
  checks.push({
    id: 'contract',
    name: 'OS Γåö AI Contract Parity',
    status: contract.parity_status === 'drift' ? 'fail' : contract.parity_status === 'review' ? 'warn' : 'pass',
    detail: `${contract.rpc_count} RPC ┬╖ ${contract.event_count} Events ┬╖ ${contract.parity_status} (${contract.transport_label})`,
  });

  // 3. Repo boundary separation
  checks.push({
    id: 'boundary',
    name: 'OS / Studio Boundary',
    status: contract.separation_clean ? 'pass' : 'fail',
    detail: contract.separation_clean ? '0 Studio files referenced in os/Containerfile' : 'Studio reference leaked into os/Containerfile',
  });

  // 4. Receipt hash-chain integrity
  const chain = bridge.verifyReceiptChain();
  checks.push({
    id: 'receipts',
    name: 'Receipt Audit Hash Chain',
    status: chain.valid ? 'pass' : 'fail',
    detail: chain.valid ? `Valid (${chain.checked} receipt(s) verified)` : `Broken at ${chain.broken_at}`,
  });

  // 5. Task queue integrity
  const allowedStatuses = new Set(['passed', 'pending', 'running', 'failed', 'escalated', 'skipped', 'blocked']);
  const badTickets = tickets.filter((t) => !t?.id || !allowedStatuses.has(t.status));
  const ids = new Set();
  let dupCount = 0;
  for (const t of tickets) {
    if (ids.has(t.id)) dupCount += 1;
    ids.add(t.id);
  }
  checks.push({
    id: 'queue',
    name: 'Task Queue Integrity',
    status: tickets.length > 0 && badTickets.length === 0 && dupCount === 0 ? 'pass' : 'fail',
    detail: `${tickets.length} tickets ┬╖ ${badTickets.length} invalid status ┬╖ ${dupCount} duplicates`,
  });

  // 6. Models manifest SHA256 pins
  const manifest = readJsonSafeLocal(path.join(rootDir, 'benchmarks', 'models.manifest.json'));
  const allModels = [
    ...(Array.isArray(manifest?.scenarios) ? manifest.scenarios : []),
    ...(Array.isArray(manifest?.auxiliary_models) ? manifest.auxiliary_models : []),
  ];
  const pinnedCount = allModels.filter((m) => SHA256_RE.test(String(m?.sha256 || ''))).length;
  checks.push({
    id: 'models_manifest',
    name: 'Models Manifest & SHA256 Pins',
    status: allModels.length > 0 && pinnedCount === allModels.length ? 'pass' : allModels.length > 0 ? 'warn' : 'fail',
    detail: allModels.length > 0 ? `${pinnedCount}/${allModels.length} model entries pinned with SHA256` : 'Manifest missing or unreadable',
  });

  // 7. Knowledge pack index (BOM-safe)
  const packsData = readJsonSafeLocal(path.join(rootDir, 'knowledge', 'packs.manifest.json'));
  const packCount = Array.isArray(packsData?.packs) ? packsData.packs.length : Array.isArray(packsData) ? packsData.length : 0;
  checks.push({
    id: 'knowledge',
    name: 'Knowledge Index (BOM-Safe)',
    status: packsData ? 'pass' : 'warn',
    detail: packsData ? `Readable ┬╖ ${packCount} pack(s) indexed` : 'knowledge/packs.manifest.json unreadable',
  });

  // 8. Dual-use VRAM invariant
  const vram = bridge.getVramStatus();
  const vramOk = vram.resident_count <= 1 && vram.used_mb <= vram.cap_mb && (!vram.cpu_companion || vram.cpu_companion.vram_mb === 0);
  checks.push({
    id: 'vram_guard',
    name: 'Dual-Use VRAM Invariant',
    status: vramOk ? 'pass' : 'fail',
    detail: `GPU ${vram.resident_count}/1 (${vram.used_mb}/${vram.cap_mb} MB) ┬╖ CPU companion ${vram.cpu_resident_count}/1 (0 MB VRAM)`,
  });

  // 9. Profiles & GitHub OAuth readiness
  const hasOauth = Boolean(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET);
  checks.push({
    id: 'integrations',
    name: 'Profiles & GitHub OAuth',
    status: profilesCount > 0 ? (hasOauth ? 'pass' : 'warn') : 'fail',
    detail: `${profilesCount} OS profile(s) ┬╖ GitHub OAuth ${hasOauth ? 'configured' : 'standby (set Secrets to enable)'}`,
  });

  const passed = checks.filter((c) => c.status === 'pass').length;
  const warned = checks.filter((c) => c.status === 'warn').length;
  const failed = checks.filter((c) => c.status === 'fail').length;
  return {
    ok: failed === 0,
    passed,
    warned,
    failed,
    total: checks.length,
    duration_ms: Date.now() - t0,
    checked_at: new Date().toISOString(),
    summary: failed === 0
      ? (warned === 0 ? `All ${passed}/${checks.length} Studio self-checks passed.` : `${passed}/${checks.length} passed (${warned} standby/warning, 0 failed).`)
      : `${failed} self-check(s) failed ΓÇö inspect details below.`,
    checks,
  };
}
