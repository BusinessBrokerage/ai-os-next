# AI-OS v3.0 — Frozen Architecture Baseline

> Status: **FROZEN** (Baseline before Stage 0 live Linux hardware validation)
> Reference Target: Intel Core i7-11800H / NVIDIA RTX 3060 Laptop (6,144 MB GDDR6, `sm_86`) / 16 GB DDR4-3200 / NVMe

This document locks the architectural boundaries, data structures, and IPC/security contracts of AI-OS. No Stage 1 runtime code or new Studio modules are added until Stage 0 completes on real Bazzite (`nvidia-open`) hardware.

---

## 1. Core Architectural Principle (Plumbing vs. Porcelain)

```text
[ Porcelain ]   Hyprland + Quickshell HUD  |  AI-OS Studio (tools/ai_forge, port 8795)
                           │                              │
                           ▼                              ▼
              /run/ai-os/ai-osd.sock          3 Declarative Manifests
              (flat JSON-RPC / Varlink)       (hardware / layers / models)
                           │
[ Thin Shell ]  ai-osd (single Rust daemon) | ai-hw-probe (one-shot) | ai-ctl (CLI)
                           │
[ Pure Core  ]  crates/ai-osd-core (std-only, zero async/OS deps, tested on Windows & Linux)
                           │
[ Workers    ]  llama-server GPU (:8080, --models-max 1) | CPU (:8081) | sherpa-onnx voice
                (untrusted userspace, Landlock + seccomp + systemd cgroups v2)
                           │
[ Kernel     ]  Stock Linux (Bazzite nvidia-open, bootc/composefs, sched_ext scx_lavd, MGLRU)
```

1. **Pure-`std` Core (`crates/ai-osd-core`):** 100% of domain logic (hardware topology math, taint/intent evaluation, hybrid memory scoring, RPC formatting) lives here with zero external crates or OS-specific calls.
2. **Thin I/O Shell (`ai-osd`, `ai-hw-probe`, `ai-ctl`):** Reads sysfs/sockets/files and calls into `ai-osd-core`. Contains no policy logic.
3. **Replaceable Porcelain (`hud/`, `tools/ai_forge/`):** UI layers strictly consume the IPC socket or declarative manifests. Deleting either UI leaves the OS bootable, secure, and functional.

---

## 2. The Four Frozen Contracts

### Contract 1 — Hardware (`hardware.json` + `crates/ai-osd-core/src/hardware.rs`)
- Emitted once at boot (and on AC/display hotplug) by `ai-hw-probe` into `/run/ai-os/hardware.json`, alongside `gpu_preset.ini`, `cpu_preset.ini`, `cpu-router-affinity.conf`, and `voice-affinity.conf`.
- **Single-resident VRAM ceiling (6 GB class):** `5,300 MB` internal display / `4,800 MB` external dGPU display. Above 6 GB, reserves `800 MB` internal / `1,280 MB` external.
- **Unified APU memory:** Capped at `<= 45%` of usable RAM (`total_ram_mb - uma_carveout_mb`).
- **Safety floor (`Tier0SafeFloor`):** `< 8,192 MB` RAM or `< 4` physical cores suspends autonomous AI daemons.
- **Topology & Power:** `parse_core_cpus_list` handles both interleaved (`0-1`) and Tiger Lake split-SMT (`0,8`) layouts. `cpu_router` and `voice` receive disjoint primary physical cores (SMT siblings left free for Wayland/audio IRQs). `d3cold_eligible = discrete_vram.is_some() && !on_ac_power && !external_dgpu_display`. `allow_30b_moe = total_ram_mb >= 24,576`.
- **RAM ceiling:** `<= 13,500 MB` on `<= 16 GB` systems (reserves headroom for compositor and page cache).
- **Gaming VRAM Yield:** Deterministic `POST /models/unload` (zero VRAM) — no speculative heuristics or pinned-memory claims.
- **Tiger Lake `scx_lavd` Frequency Control:** Set `intel_pstate=passive` (paired with `schedutil` or `performance` governor) in `bootc`/`rpm-ostree` `kargs` so `scx_lavd` directly drives core frequencies alongside split-SMT `(0,8)` pinning.
- **Wayland DMA-BUF → CUDA Vision Bridge (Stage 1+):** Never call `cudaImportExternalMemory` directly on raw Wayland/DRM DMA-BUF FDs (block-linear modifiers + iGPU compositing cause FD-reuse/copy traps). Route through headless `EGLImage` (`eglCreateImageKHR(EGL_LINUX_DMA_BUF_EXT)` → `cuGraphicsEGLRegisterImage` → `cuGraphicsResourceGetMappedEglFrame`).
- **MoE Expert Paging (`>= 24 GB` hosts, Stage 1+):** Keep `vm.unprivileged_userfaultfd=0` intact. Privileged `ai-osd` (`CAP_SYS_PTRACE`) allocates the MoE expert arena via `memfd_create` + `userfaultfd` and passes the pre-registered mapping to the unprivileged worker (`-ot "exps=CPU"`).

### Contract 2 — IPC (`crates/ai-osd-core/src/protocol.rs`)
- Transport: Flat, versioned newline-delimited JSON-RPC (Varlink-style) over Unix socket `/run/ai-os/ai-osd.sock` (`DEFAULT_SOCKET_PATH`).
- Methods (`RpcMethod`):
  - `org.aios.Engine.GetStatus`
  - `org.aios.Engine.ProbeHardware`
  - `org.aios.Engine.EvaluateIntent`
  - `org.aios.Engine.YieldVramForGame`
- Envelope: `{"method":"<name>","ok":<bool>,"result":<json>}`.
- No message brokers, Redis, or microservice fan-out.

### Contract 3 — Security & Taint (`crates/ai-osd-core/src/intent.rs`)
- **LLM is untrusted userspace:** Runs isolated behind `Landlock` + `seccomp` (OpenShell) and `ai-core.slice` cgroups v2. Raw shell string passthrough is forbidden.
- **Provenance tracking (`TrustLevel`):** `TrustedUser`, `TrustedSystem`, `TaintedExternal` (web, PDF, OCR, clipboard, untrusted logs) tracked outside the LLM.
- **Allowlisted verbs (`IntentVerb`):** Read-only (`query_status`, `read_logs`, `search_memory`) vs. mutating (`restart_user_service`, `restart_system_service`, `yield_vram_for_game`, `clean_shader_cache`, `snapshot_state`) vs. always-HITL (`promote_skill`, `load_kernel_module`).
- **Single choke point (`IntentGate`):** Returns one of `ALLOW_CACHED`, `ALLOW_EXECUTE`, `REQUIRE_HUMAN_APPROVAL`, `DENY_INVALID_SYNTAX`, or `DENY_CIRCUIT_BREAKER_LOCKED` (3-strike lock after consecutive failures until human reset). Tainted context forces mutating verbs to HITL.
- **Split Kernel Enforcement Model (Race-Free, Stage 1+):**
  1. *Static Syscall Floor (`seccomp-bpf`, ~0.1 µs):* Allowlist blocking `ptrace`, `bpf`, `io_uring_setup`, `userfaultfd`, `mount`, `kexec_load` inside AI workers.
  2. *Race-Free Path & Net ACL (`BPF_PROG_TYPE_LSM`, < 8 µs):* `lsm/file_open` and `socket_connect` inspect kernel-resolved `struct file` (`bpf_d_path()`) and `sockaddr` against per-cgroup CaMeL taint maps — **never** validate path pointers with `seccomp_unotify` + `SECCOMP_USER_NOTIF_FLAG_CONTINUE` (TOCTOU race). Requires `bpf` in `/proc/cmdline` `lsm=` alongside SELinux.
  3. *Brokered Capabilities (`seccomp_unotify` + `SECCOMP_IOCTL_NOTIF_ADDFD`):* `ai-osd-core` opens vetted files/sockets itself and injects the FD directly into the worker.

### Contract 4 — Declarative Manifests (Immutable / Content-Addressed)
- `projects/default/layers.manifest.json` — pinned upstream repos, refs, build commands, and risk levels for OS image assembly.
- `benchmarks/models.manifest.json` — model matrix and SHA256 verification pins for Stage 0/production GGUF downloads.
- `/run/ai-os/hardware.json` — runtime hardware truth emitted by `ai-hw-probe`.

---

## 3. Freeze Rules & Explicit Exclusions

- **`tools/ai_forge/` is frozen (25 modules + `__init__.py`):** No new Python modules added. The test-enforced runtime module list is `backends.py`, `bench_db.py`, `bench_gatekeeper.py`, `bench_combinations.py`, `bench_telemetry.py`, `build_runner.py`, `cli.py`, `discovery.py`, `engine.py`, `escalation.py`, `guide.py`, `heal.py`, `judge.py`, `layers.py`, `ledger.py`, `model_manager.py`, `policy.py`, `queue.py`, `research.py`, `r4_shadow.py`, `research_radar.py`, `router.py`, `self_upgrade.py`, `upgrade.py`, and `webapp.py`. It strictly acts as replaceable porcelain over the declarative manifests above. Its two internal concerns (dev task runner: `queue.py`, `engine.py`, `escalation.py`, `ledger.py`, `policy.py`, `backends.py`, `router.py`, `heal.py`; OS Builder Studio: `layers.py`, `research_radar.py`, `model_manager.py`, `build_runner.py`, `discovery.py`, `self_upgrade.py`, `webapp.py`, `bench_db.py`, `bench_gatekeeper.py`, `bench_combinations.py`, `bench_telemetry.py`, `cli.py`, `guide.py`, `judge.py`, `research.py`, `r4_shadow.py`, `upgrade.py`) are not expanded further.
- **Offline Studio UI:** `tools/ai_forge/ui/*` must contain zero external URLs (enforced by tests).
- **No out-of-tree kernel forks:** `cache_ext` and `gpu_ext` are excluded from v3.0 production. Use stock mainline `bazzite-nvidia-open` (`sched_ext` `scx_lavd`, `MGLRU`, `SELinux`, `Landlock`, `composefs`).
- **No standalone vector DB server:** Memory uses embedded SQLite (`FTS5` + `sqlite-vec`) inside `ai-osd` (Stage 1) — zero extra resident daemons on 16 GB RAM.
- **Single resident GPU model:** Strictly 1 resident model on the 6 GB RTX 3060 at any time.
- **No AWF/GameDevAI coupling:** Studio runs independently on port `8795` with `/api/studio-id`.

---

## 4. Stage 0 → Stage 1 Gate

Do **not** add Stage 1 Linux runtime dependencies (`tokio`, `zbus`, `rusqlite`, `sqlite-vec`) until **all** of the following pass on real Bazzite (`nvidia-open`) dual-boot hardware:
1. `os/scripts/bootstrap-bazzite-dualboot.sh` completes cleanly.
2. `benchmarks/bench_matrix.py --live` measures real tokens/sec, peak VRAM, and thermal behavior, and pins verified GGUF SHA256s in `benchmarks/models.manifest.json`.
3. `ai-hw-probe` emits accurate `hardware.json`, `gpu_preset.ini`, `cpu_preset.ini`, and affinity drop-ins on Tiger Lake split-SMT topology.
4. `POST /models/unload` releases GPU VRAM to baseline reliably.

Related ADRs:
- [001-kernel-and-os-base.md](adr/001-kernel-and-os-base.md)
- [002-hardware-and-model-matrix.md](adr/002-hardware-and-model-matrix.md)
- [003-taint-security-and-sandbox.md](adr/003-taint-security-and-sandbox.md)
