# AI-OS v3.0 — Sovereign AI-Native OS Microkernel & Multi-Project Factory

> **Concept-to-Product Monorepo:** Immutable Linux (`bootc` + `ublue-os/bazzite-nvidia-open`), single-binary Rust control plane (`ai-osd`), `llama.cpp` Router Mode (`:8080` GPU / `:8081` CPU), streaming offline voice (`sherpa-onnx` + `Kokoro-82M`/`Piper`), decoupled Wayland HUD (`Hyprland` + `Quickshell`) over Varlink-style Unix socket, plus a Beginner-Friendly Multi-Project Repo & Report Factory (`tools/ai_forge`, port 8795).

---

## Hard Engineering Laws (v3.0)

1. **Engine-First, UI-Decoupled:** `ai-osd` is a headless Rust daemon (~10–25 MB RSS). The HUD (`Quickshell` today, optional `Slint`/`Iced` later) holds zero business logic.
2. **VRAM Spill Cliff Guard (RTX 3060 6 GB):** Hard caps of **5,300 MB (internal display)** and **4,800 MB (external dGPU display)**. Total system RAM stays **≤ 13.5 GB** on 16 GB laptops.
3. **Zero Out-of-Tree Kernel Forks in Production:** Ships on stock `ublue-os`/Fedora kernel (`sched_ext` `scx_lavd` + `MGLRU` + `Landlock` + `SELinux` + `composefs`). `cache_ext` (v6.6.8 fork) is excluded; `gpu_ext` lives on an isolated v3.0 R&D branch.
4. **Honest Gaming VRAM Yield:** Replaces the invalid 312 µs TSG eviction claim with `gamemoded` / wrapper hooks invoking `llama-server` `POST /models/unload` (~150–400 ms, fallback `systemctl stop ai-gpu-router.service`), guaranteeing **0 MB** held by AI.
5. **Deterministic CaMeL-Style Taint Security:** Any `TAINTED_EXTERNAL` chunk in context deterministically downgrades mutating intents to `RequireHumanApproval` outside the LLM.
6. **Immutable Root Boundary:** Mutable models, skills, and memory live strictly under `/var/lib/ai-os/` — never `/opt/ai-os/`.

---

## Monorepo Layout

```text
ai-os-next/
├── Cargo.toml                 # Pure-Rust std-only workspace (zero C build deps on Day 1)
├── Justfile                   # Dev, test, benchmark, sysext, and bootc recipes
├── AGENTS.md                  # 4-tier local-first AI offloading & minimal-token contract
├── llms.txt                   # Compact agent-readable invariants & index
├── README.md                  # This file
├── opencode.json              # OpenCode V2 project config (build agent, permissions, /ship)
├── .opencode/
│   └── commands/
│       └── ship.md            # Reusable CI + docs + commit + push slash command
├── .github/workflows/
│   ├── ci-bootc.yml           # Zero-token CI tests + cached GHCR bootc build + Cosign signing
│   └── build-iso.yml          # Manual bootc-image-builder ISO/USB workflow
├── scripts/
│   ├── local-ci.ps1           # 1-command zero-token local CI (Windows PowerShell)
│   └── local-ci.sh            # 1-command zero-token local CI (Linux / shellcheck)
├── tasks/
│   └── queue.json             # Pre-seeded local AI build tickets (L-01..L-06)
├── tools/
│   ├── ai-forge.py            # CLI entrypoint for local-first task orchestrator
│   └── ai_forge/              # Zero-dep policy, queue, rollback, escalation & SQLite ledger (frozen module list)
│       ├── __init__.py
│       ├── backends.py
│       ├── bench_db.py
│       ├── bench_gatekeeper.py
│       ├── bench_combinations.py
│       ├── bench_telemetry.py
│       ├── build_runner.py
│       ├── cli.py
│       ├── discovery.py
│       ├── engine.py
│       ├── escalation.py
│       ├── guide.py
│       ├── heal.py
│       ├── judge.py
│       ├── layers.py
│       ├── ledger.py
│       ├── model_manager.py
│       ├── policy.py
│       ├── queue.py
│       ├── research.py
│       ├── r4_shadow.py
│       ├── research_radar.py
│       ├── router.py
│       ├── self_upgrade.py
│       ├── upgrade.py
│       ├── webapp.py
│       ├── tests/             # test_ai_forge.py + module freeze enforcement
│       └── ui/                # Zero-external-URL Studio UI (index.html, styles.css, app.js)
├── crates/
│   ├── ai-osd-core/           # Hardware topology, Intent Gate, hybrid memory RRF, Varlink RPC
│   │   ├── lib.rs
│   │   ├── subagent.rs        # Multi-CaMeL BlackboardState, ModelKvPolicy, probed SMT siblings
│   │   ├── quantum_ising.rs   # Pure-std dSB QUBO bifurcation scheduler
│   │   ├── hardware.rs
│   │   ├── intent.rs
│   │   ├── memory.rs
│   │   ├── protocol.rs
│   │   ├── sandbox.rs
│   │   ├── security.rs
│   │   ├── scene.rs
│   │   ├── locomotion.rs
│   │   ├── logic_engine.rs
│   │   ├── varlink_events.rs
│   │   └── a2ui_protocol.rs
│   ├── ai-hw-probe/           # Dynamic sysfs/DRM probe → hardware.json & llama-server presets
│   ├── ai-osd/                # Core daemon entrypoint (--check-config, --demo-taint-audit)
│   ├── ai-ctl/                # CLI client (status, probe, eval)
│   └── ai-osd-pilot/          # v3.0 pilot crates (VRAM/RAM tier gating)
├── knowledge/
│   └── packs.manifest.json    # 4 local FTS5/sqlite-vec Super Knowledge Packs
├── workstation/
│   ├── opencode/
│   │   └── opencode.json      # Loopback baseURLs (:8080/v1 GPU, :8081/v1 CPU)
│   └── ai-os-workstation-ctl.sh  # --dry-run JSON, CPU-pinned docling :5001, reports :3000
├── projects/
│   ├── default/               # Default workspace (layers.manifest.json)
│   └── ai-os-next/            # Phase-2 tickets project
│       ├── project.json       # Project manifest with Phase-2 tickets
│       └── tasks/
│           └── queue.json     # P2-01..P2-04 tickets (subagent.rs, quantum_ising.rs, MorphogenicShell.qml, .frag.qsb)
├── hud/
│   ├── MorphogenicShell.qml   # v3.0 reactive HUD (hudMode, cardX/Y, targetX/Y, scrollDepth, Bézier filament)
│   ├── hyprland-ai-os.conf    # iGPU isolation & Super+Space / Super+V / Voice bindings
│   └── README.md              # Quickshell integration & Varlink contract
├── benchmarks/
│   ├── models.manifest.json   # Calibrated v3.0 5-scenario model matrix & budgets
│   ├── bench_matrix.py        # Stage 0 VRAM/RAM/tok/s/D3cold Go/No-Go harness
│   └── test_bench_matrix.py   # Unit tests for gate logic & manifest integrity
├── os/
│   ├── Containerfile          # Multi-stage bootc image derived from bazzite-nvidia-open
│   ├── systemd/               # ai-core.slice, ai-hw-probe, gpu/cpu routers, ai-osd
│   ├── udev/                  # 99-ai-os-hardware.rules (DRM symlinks, AC/display triggers)
│   └── scripts/               # gaming-vram-yield.sh, fetch_models.sh
└── docs/
    ├── ROADMAP.md             # Stage 0 → Stage 5 roadmap with Go/No-Go gates
    ├── adr/                   # Distilled Architecture Decision Records (001–003)
    └── research/              # Adversarial primary-source packet template
```

---

## Quickstart (Local Verification)

The starter Rust workspace is intentionally **pure `std`-only** so it type-checks cleanly on Windows, macOS, and Linux before adding Linux-only runtime crates (`tokio`, `zbus`, `rusqlite`, `landlock`, `aya`).

```bash
# 1. Run 1-command zero-token local CI (Windows PowerShell)
powershell -ExecutionPolicy Bypass -File .\scripts\local-ci.ps1

# 1b. Or on Linux / macOS
./scripts/local-ci.sh

# 2. Launch AI-OS Studio desktop app on dedicated port 8795 (guided 6-step builder, layers, radar, models, compile/recompile)
python tools/ai-forge.py serve --port 8795 --open

# Or use the Desktop shortcut `AI-OS Studio.lnk` (verifies /api/studio-id before opening frameless window)
# Or inspect/run queued local tickets from CLI (decoupled; defaults to clean llama-server :8080):
python tools/ai-forge.py list
python tools/ai-forge.py check-policy L-01
python tools/ai-forge.py run L-01 --backend local
python tools/ai-forge.py report

# On a freshly installed dual-boot Bazzite (nvidia-open) Linux partition:
bash os/scripts/bootstrap-bazzite-dualboot.sh
```

See [AGENTS.md](./AGENTS.md) for the **4-tier local-first offloading ladder** (keeping routine edits, tests, and summaries on local 0.8B–9B models and reserving cloud tokens strictly for architecture, security gates, and <= 1,500-token diff escalations).

On the target Linux test partition (Stage 0 → Stage 2):

```bash
# 3. Probe real hardware (sysfs core_cpus_list + DRM connector status)
cargo run -p ai-hw-probe -- --out-dir /run/ai-os

# 4. Run live Stage 0 benchmark matrix
python benchmarks/bench_matrix.py --manifest benchmarks/models.manifest.json
```

---

## Status

- **Current Phase:** Phase 3 Complete (v3.0 — Event-Driven HudState Streaming, Comprehensive Input Hashing, Hardened Morphogenic HUD IPC).
- **Next Gate:** Run `benchmarks/bench_matrix.py` on bare-metal reference hardware (i7-11800H / RTX 3060 6 GB / 16 GB RAM) and lock real SHA256 hashes in `benchmarks/models.manifest.json`.

## Phase 3: Extended HudState Schema, Cached Solver State & Event-Driven HUD IPC

### HudState Schema Extension (`org.aios.Engine.HudState`)
The `HudState` response now includes `schemaVersion` (u32, set to 1), `seq` (monotonic u64 counter), `timestampMs` (Unix epoch ms), `taintDetails` (Vec of `{bit, source, reason}`), and `quboMetrics` (`{energy, iterations, solveTimeUs, converged}`). The `a2uiScene` field is now a nested object with `sceneType`, `transitionMs`, and `sceneData` for smooth shader transitions.

### Cached Solver State (`ai-osd`)
The `BlackboardState` + QUBO dSB solver results are cached behind an `Arc<RwLock<HudStateSnapshot>>`. `compute_inputs_hash()` hashes AC power state, BlackboardState contents, active profile, and taint mask to detect changes. Recomputation only occurs when inputs change or on explicit `invalidate_hud_cache()` calls, not on every RPC read. Solver metrics (`energy`, `iterations`, `solveTimeUs`, `converged`) are recorded in `quboMetrics`, and `seq` increments on each recomputation.

### `HudWatch` RPC (`org.aios.Engine.HudWatch`)
Event-driven streaming RPC that emits the initial `HudState` snapshot immediately, then holds the Unix socket open and sends new NDJSON lines whenever `seq` advances, plus a heartbeat every 10 seconds so idle connections stay alive.

### `ai-ctl hud-state` / `ai-ctl hud-watch`
- `hud-state`: single-shot JSON output of the extended `HudStateResponse`.
- `hud-watch`: NDJSON streaming output of `HudState` snapshots (keeps socket open, flushes stdout after each newline).

### Hardened `MorphogenicShell.qml`
- **Primary feed**: `ai-ctl hud-watch` via `Quickshell.Io.Process` + `SplitParser` (`splitMarker: "\n"`) for event-driven sub-100ms latency updates.
- **Fallback**: `ai-ctl hud-state` timer with exponential backoff (`2000ms → 5000ms → 15000ms`) on stream disconnect, resetting to `2000ms` on success.
- **No overlapping processes**: `Quickshell.Io.Process` is guarded by `process.running` check before each spawn.
- **Sequence & schema validation**: `schemaVersion !== 1` triggers a warning; `seq <= lastSeq` payloads are ignored as stale.
- **Smooth transitions**: `a2uiScene.transitionMs`, `quboMetrics`, and `taintDetails` are bound to QML properties with safe defaults for shader animation.
- **Graceful fallback**: On `ai-ctl` failure, falls back to idle state.

## Phase 2: Live Multi-CaMeL Subagent & Morphogenic HUD

### P2-01 — Subagent Blackboard IPC
`crates/ai-osd-core/src/subagent.rs` provides `BlackboardState` (dual-channel trusted/untrusted), `ModelKvPolicy`, monotonic OR taint propagation, `merge_child_result`, and `authorize_child_a2ui`. Wired into `ai-osd` via the `org.aios.Engine.HudState` RPC.

### P2-02 — Quantum Ising dSB QUBO Solver
`crates/ai-osd-core/src/quantum_ising.rs` provides a pure-std symplectic Euler Discrete Simulated Bifurcation QUBO solver (`Qubo`, `solve_qubo_bifurcation`). Used by the `HudState` RPC for GPU yield scheduling decisions. CPU-only, bounded memory.

### P2-03 — Reactive MorphogenicShell.qml
`hud/MorphogenicShell.qml` now imports `QtQuick.Effects` and `Quickshell.Io`, polls `ai-ctl hud-state` every 2s via `Quickshell.Io.Process`, and drives `gamingYieldActive`, `taintMask`, `elapsedSeconds` dynamically with graceful idle fallback. Packaged into the bootc ISO via `os/Containerfile` with `quickshell` COPR repo, QSB shader compilation, and `/etc/xdg/autostart/ai-os-hud.desktop`.

### P2-04 — Shader CI Check
Compiled `.frag.qsb` artifacts are gitignored (`*.qsb`). Shader compilation happens at container build time via `qsb-qt6 --glsl "330,300 es"`.
