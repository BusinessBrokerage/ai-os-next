"""AI-OS Studio loopback-only REST + SSE server (pure Python stdlib, 0 external CDNs)."""

from __future__ import annotations

import json
import os
import pathlib
import re
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.request
import webbrowser
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlparse

from .backends import DryRunBackend, LocalGatewayBackend, is_gpu_lease_active, probe_gateway_pair
from .build_runner import JobManager, detect_host_capabilities
from .discovery import (
    RepoDiscovery,
    DEFAULT_PROJECT_SLUG,
    PROJECTS_DIR,
    PROJECT_MANIFEST,
    list_workspaces,
    load_project,
    write_project_manifest,
)
from .engine import ForgeEngine, choose_adaedit_mode, apply_adaedit_payload, slice_cargo_json_diagnostics
from .guide import explain_vram_budget, explain_scam_shield, explain_one_click_undo, explain_health_checks
from .layers import LayerSpec, ProfileManager, render_containerfile, validate_layers
from .model_manager import ModelManager
from .policy import (
    CPU_DEFAULT_ENDPOINT,
    estimate_tokens,
    prompt_limit_for_tier,
    recommend_route_for_ticket,
    validate_endpoint,
    validate_ticket_for_local,
)
from .queue import TaskTicket, TaskQueue, DEFAULT_PROJECT_SLUG as QUEUE_DEFAULT_SLUG
from .research_radar import ResearchRadar
from .self_upgrade import SelfUpgrader

_ALLOWED_ORIGIN_HOSTS = ("127.0.0.1", "localhost", "::1")
_UI_DIR = pathlib.Path(__file__).resolve().parent / "ui"
_STATIC_ASSETS = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/styles.css": ("styles.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "application/javascript; charset=utf-8"),
}

# In-memory cache for static UI assets (avoids disk I/O on every request)
_STATIC_ASSET_CACHE: dict[str, tuple[bytes, str, str]] = {}  # path -> (content, etag, content_type)


def _load_static_asset(fname: str) -> tuple[bytes, str, str]:
    """Load and cache a static UI asset. Returns (content, etag, content_type)."""
    asset = _UI_DIR / fname
    if not asset.exists():
        raise FileNotFoundError(f"missing UI asset: {fname}")
    cached = _STATIC_ASSET_CACHE.get(str(asset))
    if cached is not None:
        return cached
    content = asset.read_bytes()
    import hashlib

    etag = hashlib.sha256(content).hexdigest()[:16]
    ctype = _STATIC_ASSETS.get(f"/{fname}", ("", "application/octet-stream"))[1]
    _STATIC_ASSET_CACHE[str(asset)] = (content, etag, ctype)
    return content, etag, ctype


def _origin_allowed(origin: str | None) -> bool:
    if not origin:
        return True
    parsed = urlparse(origin)
    return (parsed.hostname or "").lower() in _ALLOWED_ORIGIN_HOSTS


_SPRINT_PIPELINE = ["scout", "builder", "supervisor", "escalation"]

_SPRINT_PRESETS: dict[str, list[dict[str, str]]] = {
    "os-layering": [
        {
            "title": "Audit bootc Containerfile COPY sources and Unix LF",
            "tier": "tier0_audit",
            "file": "tools/ai_forge/tests/test_layers.py",
            "goal": "Read-only Tier 0 check: verify every COPY source in os/Containerfile exists and all os/scripts/*.sh and os/nftables/*.nft use strict Unix LF.",
            "verify": "python -m unittest discover -s tools/ai_forge/tests -p test_layers.py",
        },
        {
            "title": "Audit layers.py parity with os/Containerfile",
            "tier": "tier0_audit",
            "file": "tools/ai_forge/layers.py",
            "goal": "Read-only Tier 0 check: verify render_containerfile keeps thermal guard, checkpoint, air-gap nftables, PipeWire AEC, and kv-cache in sync.",
            "verify": "python -m unittest discover -s tools/ai_forge/tests -p test_layers.py",
        },
    ],
    "safety-audit": [
        {
            "title": "Audit IntentGate secret-read exfiltration block",
            "tier": "tier0_audit",
            "file": "crates/ai-osd-core/src/intent.rs",
            "goal": "Read-only Tier 0 check: verify TAINT_SECRET_READ blocks network_connect with DenySecretExfiltration.",
            "verify": "cargo test -p ai-osd-core intent::tests",
        },
        {
            "title": "Audit PSI & thermal policy thresholds",
            "tier": "tier0_audit",
            "file": "crates/ai-osd-core/src/hardware.rs",
            "goal": "Read-only Tier 0 check: verify PSI eviction thresholds and thermal/battery D3cold governor policy pass all unit tests.",
            "verify": "cargo test -p ai-osd-core hardware::tests",
        },
    ],
    "phase3-build": [
        {
            "title": "Add hardened systemd unit for ai-os-thermal-guard",
            "tier": "tier2_builder",
            "file": "os/systemd/ai-os-thermal-guard.service",
            "goal": "Create a small hardened systemd Type=oneshot unit running /usr/bin/ai-os-thermal-guard inside Slice=ai-core.slice with ProtectSystem=strict, NoNewPrivileges=true, and FailureAction=none.",
            "verify": "python -c \"import pathlib; s=pathlib.Path('os/systemd/ai-os-thermal-guard.service').read_text(encoding='utf-8'); assert 'Type=oneshot' in s and '/usr/bin/ai-os-thermal-guard' in s and 'ai-core.slice' in s\"",
        },
        {
            "title": "Add systemd timer for ai-os-thermal-guard",
            "tier": "tier2_builder",
            "file": "os/systemd/ai-os-thermal-guard.timer",
            "goal": "Create a minimal systemd timer unit triggering ai-os-thermal-guard.service with OnBootSec=30s, OnUnitActiveSec=15s, and WantedBy=timers.target.",
            "verify": "python -c \"import pathlib; s=pathlib.Path('os/systemd/ai-os-thermal-guard.timer').read_text(encoding='utf-8'); assert 'OnBootSec=30s' in s and 'OnUnitActiveSec=15s' in s and 'timers.target' in s\"",
        },
        {
            "title": "Add offline Wayland HUD status JSON helper",
            "tier": "tier2_builder",
            "file": "hud/ai-os-status.sh",
            "goal": "Create a short bash script (#!/usr/bin/env bash, set -euo pipefail, zero network calls) that runs ai-ctl psi and ai-ctl thermal (with safe empty-JSON fallbacks) and prints one combined JSON line with psi and thermal keys.",
            "verify": "python -c \"import pathlib; p=pathlib.Path('hud/ai-os-status.sh'); b=p.read_bytes(); s=b.decode('utf-8'); assert b'\\r' not in b and 'ai-ctl psi' in s and 'ai-ctl thermal' in s\"",
        },
        {
            "title": "Add boot health verification script",
            "tier": "tier2_builder",
            "file": "os/scripts/ai-os-boot-verify.sh",
            "goal": "Create a short offline bash script (#!/usr/bin/env bash, set -euo pipefail) checking /proc/cmdline for intel_pstate=passive, psi=1, and bpf LSM, checking /run/ai-os/ai-osd.sock exists, and printing a compact JSON pass/warn summary.",
            "verify": "python -c \"import pathlib; p=pathlib.Path('os/scripts/ai-os-boot-verify.sh'); b=p.read_bytes(); s=b.decode('utf-8'); assert b'\\r' not in b and 'intel_pstate=passive' in s and 'psi=1' in s\"",
        },
        {
            "title": "Add nftables air-gap loader systemd service",
            "tier": "tier2_builder",
            "file": "os/systemd/ai-os-airgap.service",
            "goal": "Create a minimal systemd Type=oneshot unit (RemainAfterExit=yes, Before=ai-osd.service) that loads /etc/nftables/ai-os-airgap.nft using /usr/sbin/nft -f with ConditionPathExists=/etc/nftables/ai-os-airgap.nft.",
            "verify": "python -c \"import pathlib; s=pathlib.Path('os/systemd/ai-os-airgap.service').read_text(encoding='utf-8'); assert 'Type=oneshot' in s and 'ai-os-airgap.nft' in s and 'RemainAfterExit=yes' in s\"",
        },
        {
            "title": "Add C ABI header for libaios",
            "tier": "tier2_builder",
            "file": "sdk/c/libaios.h",
            "goal": "Create a concise, dependency-free C header (LIBAIOS_H include guard, extern C guards) defining AIOS_DEFAULT_SOCKET, aios_priority_t enum, and declarations for aios_rpc_call and aios_evaluate_intent.",
            "verify": "python -c \"import pathlib; s=pathlib.Path('sdk/c/libaios.h').read_text(encoding='utf-8'); assert 'LIBAIOS_H' in s and 'AIOS_DEFAULT_SOCKET' in s and 'aios_evaluate_intent' in s\"",
        },
        {
            "title": "Add Wayland HUD taint badge helper script",
            "tier": "tier2_builder",
            "file": "hud/ai-os-taint-badge.sh",
            "goal": "Create a short offline bash script (#!/usr/bin/env bash, set -euo pipefail) that prints a compact JSON Waybar/Quickshell badge object with text, tooltip, and class reflecting ai-ctl status.",
            "verify": "python -c \"import pathlib; p=pathlib.Path('hud/ai-os-taint-badge.sh'); b=p.read_bytes(); s=b.decode('utf-8'); assert b'\\r' not in b and 'tooltip' in s and 'ai-ctl' in s\"",
        },
        {
            "title": "Add BPF_LSM readiness check script",
            "tier": "tier2_builder",
            "file": "os/scripts/ai-os-ebpf-check.sh",
            "goal": "Create a short offline bash script (#!/usr/bin/env bash, set -euo pipefail) that checks /sys/kernel/security/lsm for bpf and selinux, checks /proc/sys/kernel/unprivileged_userfaultfd_sysctl if present, and prints JSON status.",
            "verify": "python -c \"import pathlib; p=pathlib.Path('os/scripts/ai-os-ebpf-check.sh'); b=p.read_bytes(); s=b.decode('utf-8'); assert b'\\r' not in b and '/sys/kernel/security/lsm' in s and 'bpf' in s\"",
        },
    ],
}


def _apply_online_ucb1(learning: dict[str, Any], pair: dict[str, Any]) -> dict[str, Any]:
    """Filters UCB1 recommendation strictly to currently healthy local routes."""
    health = {
        "gpu_gateway": bool((pair.get("gpu") or {}).get("healthy")),
        "cpu_router": bool((pair.get("cpu") or {}).get("healthy")),
    }
    learning["route_health"] = health
    scores = learning.get("ucb1_scores") or {}
    online = [r for r in ("gpu_gateway", "cpu_router") if health[r]]
    if online:
        learning["ucb1_recommended_route"] = max(
            online,
            key=lambda r: (float(scores.get(r, 0.0)), 1 if r == "gpu_gateway" else 0),
        )
    else:
        learning["ucb1_recommended_route"] = "gpu_gateway"
    return learning


def _next_ticket_id(tickets: list[TaskTicket]) -> str:
    max_num = 0
    for t in tickets:
        m = re.match(r"^L-(\d+)$", t.id.strip())
        if m:
            max_num = max(max_num, int(m.group(1)))
    return f"L-{max_num + 1:02d}"


def _supervisor_lf_audit(repo_root: pathlib.Path, target_files: list[str]) -> dict[str, Any]:
    """Tier 0 deterministic post-check verifying Unix LF line endings on shell/nftables targets."""
    checked: list[str] = []
    crlf_found: list[str] = []
    root_resolved = repo_root.resolve()
    for rel in target_files:
        if not rel.endswith((".sh", ".nft")):
            continue
        full = (root_resolved / rel).resolve()
        if root_resolved not in full.parents or not full.exists():
            continue
        checked.append(rel)
        if b"\r" in full.read_bytes():
            crlf_found.append(rel)
    return {
        "checked": checked,
        "crlf_found": crlf_found,
        "ok": len(crlf_found) == 0,
    }


def _read_git_status(repo_root: pathlib.Path) -> dict[str, Any]:
    """Offline-safe read-only git repository status summary."""
    def _git(*args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["git", *args],
            cwd=repo_root,
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )

    branch_proc = _git("rev-parse", "--abbrev-ref", "HEAD")
    branch = branch_proc.stdout.strip() if branch_proc.returncode == 0 else "unknown"

    ahead = 0
    ahead_proc = _git("rev-list", "--count", "@{u}..HEAD")
    if ahead_proc.returncode == 0:
        try:
            ahead = int(ahead_proc.stdout.strip() or "0")
        except ValueError:
            ahead = 0

    status_proc = _git("status", "--short")
    dirty_files = [
        ln.strip() for ln in (status_proc.stdout or "").splitlines() if ln.strip()
    ] if status_proc.returncode == 0 else []

    log_proc = _git("log", "-5", "--oneline")
    recent_commits = [
        ln.strip() for ln in (log_proc.stdout or "").splitlines() if ln.strip()
    ] if log_proc.returncode == 0 else []

    return {
        "ok": branch_proc.returncode == 0,
        "branch": branch,
        "ahead": ahead,
        "dirty_count": len(dirty_files),
        "dirty_files": dirty_files,
        "recent_commits": recent_commits,
    }


def _find_gh_bin() -> str | None:
    which = shutil.which("gh")
    if which:
        return which
    plugin_gh = (
        pathlib.Path.home()
        / ".gemini"
        / "config"
        / "plugins"
        / "github"
        / "skills"
        / "github"
        / "scripts"
        / "gh.cmd"
    )
    if plugin_gh.exists():
        return str(plugin_gh)
    return None


def _autodetect_local_llm() -> tuple[str, str]:
    """Probes clean llama-server (:8080) then leased local gateway (:12349) with short timeout."""
    candidates = (
        ("http://127.0.0.1:8080/health", "http://127.0.0.1:8080/v1/chat/completions", "daily-flow"),
        ("http://127.0.0.1:12349/health", "http://127.0.0.1:12349/v1/chat/completions", "qwen3.5-4b-mtp@q4_k_m"),
    )
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for health_url, chat_url, model_id in candidates:
        try:
            with opener.open(health_url, timeout=0.25) as resp:
                if 200 <= resp.status < 300:
                    return chat_url, model_id
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                return chat_url, model_id
        except (urllib.error.URLError, TimeoutError, OSError):
            continue
    return "http://127.0.0.1:8080/v1/chat/completions", "daily-flow"


def _autodetect_cpu_llm(timeout_s: float = 0.25) -> tuple[str, str]:
    """Probes local CPU router (:8081) `/health` then `/v1/models` with short timeout."""
    base = "http://127.0.0.1:8081"
    default_model = "LFM3-1.7B-Q4_K_M"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for path in ("/health", "/v1/models"):
        url = f"{base}{path}"
        try:
            with opener.open(url, timeout=timeout_s) as resp:
                if 200 <= resp.status < 300:
                    if path == "/v1/models":
                        try:
                            payload = json.loads(resp.read().decode("utf-8"))
                            data = payload.get("data") or []
                            if isinstance(data, list) and data and isinstance(data[0], dict):
                                mid = str(data[0].get("id") or "").strip()
                                if mid:
                                    return CPU_DEFAULT_ENDPOINT, mid
                        except (OSError, ValueError, json.JSONDecodeError):
                            pass
                    return CPU_DEFAULT_ENDPOINT, default_model
        except urllib.error.HTTPError:
            continue
        except (urllib.error.URLError, TimeoutError, OSError):
            break
    return CPU_DEFAULT_ENDPOINT, default_model


def _detect_github_repo(root: pathlib.Path) -> str | None:
    """Extracts `owner/repo` from the git `origin` remote URL, if it points to GitHub."""
    try:
        res = subprocess.run(
            ["git", "remote", "get-url", "origin"],
            cwd=str(root),
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if res.returncode != 0:
        return None
    url = res.stdout.strip()
    m = re.search(r"github\.com[:/]([^/\s]+/[^/\s]+?)(?:\.git)?/?$", url)
    return m.group(1) if m else None


_CI_TTL_SECONDS = 45.0
_CI_ETAG_CACHE: dict[str, tuple[str, dict[str, Any]]] = {}
_CI_STATUS_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_GH_RATE_LIMITED_UNTIL = 0.0
# Cache ForgeEngine instance to avoid recreating on every request
_ENGINE_CACHE: dict[pathlib.Path, ForgeEngine] = {}
_ENGINE_CACHE_LOCK = threading.Lock()


def _get_engine(root: pathlib.Path) -> ForgeEngine:
    """Cache ForgeEngine instance per repo_root to avoid recreating on every request."""
    with _ENGINE_CACHE_LOCK:
        engine = _ENGINE_CACHE.get(root)
        if engine is None:
            engine = ForgeEngine(root)
            _ENGINE_CACHE[root] = engine
        return engine


# Response cache for frequently accessed API endpoints (short TTL for freshness)
_API_RESPONSE_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_API_RESPONSE_TTL_S = 2.0  # 2-second TTL for API responses


def _get_cached_response(cache_key: str) -> dict[str, Any] | None:
    """Get cached API response if not expired."""
    with _ENGINE_CACHE_LOCK:
        cached = _API_RESPONSE_CACHE.get(cache_key)
        if cached is not None and (time.monotonic() - cached[0]) < _API_RESPONSE_TTL_S:
            return cached[1]
        if cached is not None:
            del _API_RESPONSE_CACHE[cache_key]
        return None


def _set_cached_response(cache_key: str, payload: dict[str, Any]) -> None:
    """Cache API response payload."""
    with _ENGINE_CACHE_LOCK:
        _API_RESPONSE_CACHE[cache_key] = (time.monotonic(), payload)


def _invalidate_cache(root: pathlib.Path) -> None:
    """Invalidate all cached API responses for a given repo root."""
    prefix = f":{root}"
    with _ENGINE_CACHE_LOCK:
        keys_to_del = [k for k in _API_RESPONSE_CACHE if prefix in k]
        for k in keys_to_del:
            del _API_RESPONSE_CACHE[k]


def _gh_cli_get_json(api_path: str, timeout: float = 10.0) -> dict[str, Any] | None:
    """Fallback to local authenticated `gh api` (never reads or logs tokens) on HTTP 403."""
    plugin_gh = pathlib.Path.home() / ".gemini" / "config" / "plugins" / "github" / "skills" / "github" / "scripts" / "gh.cmd"
    gh_bin = str(plugin_gh) if plugin_gh.exists() else (shutil.which("gh") or "")
    if not gh_bin:
        return None
    try:
        res = subprocess.run(
            [gh_bin, "api", api_path],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if res.returncode != 0 or not res.stdout.strip():
        return None
    try:
        data = json.loads(res.stdout)
        return data if isinstance(data, dict) else None
    except json.JSONDecodeError:
        return None


def _gh_get_json(url: str, timeout: float = 5.0) -> dict[str, Any]:
    global _GH_RATE_LIMITED_UNTIL
    if time.monotonic() < _GH_RATE_LIMITED_UNTIL and url.startswith("https://api.github.com/"):
        fallback = _gh_cli_get_json(url.removeprefix("https://api.github.com/"))
        if fallback is not None:
            _CI_ETAG_CACHE[url] = ("", fallback)
            return fallback
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "ai-os-studio",
    }
    cached = _CI_ETAG_CACHE.get(url)
    if cached and cached[0]:
        headers["If-None-Match"] = cached[0]
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            etag = resp.headers.get("ETag") or ""
            _CI_ETAG_CACHE[url] = (etag, data)
            return data
    except urllib.error.HTTPError as exc:
        if exc.code == 304 and cached:
            return cached[1]
        if exc.code == 403 and url.startswith("https://api.github.com/"):
            _GH_RATE_LIMITED_UNTIL = time.monotonic() + 600.0
            fallback = _gh_cli_get_json(url.removeprefix("https://api.github.com/"))
            if fallback is not None:
                _CI_ETAG_CACHE[url] = ("", fallback)
                return fallback
        raise


def _iso_duration_s(started_at: str | None, completed_at: str | None) -> int | None:
    if not started_at:
        return None
    try:
        t0 = datetime.fromisoformat(str(started_at).replace("Z", "+00:00"))
        t1 = (
            datetime.fromisoformat(str(completed_at).replace("Z", "+00:00"))
            if completed_at
            else datetime.now(t0.tzinfo)
        )
        return max(0, int((t1 - t0).total_seconds()))
    except ValueError:
        return None


def _fetch_ci_logs(root: pathlib.Path, job_id: str, tail: int = 60) -> dict[str, Any]:
    if not job_id or not job_id.isdigit():
        return {"ok": False, "error": "invalid job_id", "lines": []}
    repo = _detect_github_repo(root)
    if not repo:
        return {"ok": False, "error": "no GitHub origin remote configured", "lines": []}
    plugin_gh = pathlib.Path.home() / ".gemini" / "config" / "plugins" / "github" / "skills" / "github" / "scripts" / "gh.cmd"
    gh_bin = str(plugin_gh) if plugin_gh.exists() else (shutil.which("gh") or "")
    if not gh_bin:
        return {"ok": False, "error": "gh CLI not available for job logs", "lines": []}
    try:
        res = subprocess.run(
            [gh_bin, "api", f"repos/{repo}/actions/jobs/{job_id}/logs"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10.0,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return {"ok": False, "error": str(exc), "lines": []}
    if res.returncode != 0 or not res.stdout.strip():
        return {
            "ok": False,
            "pending": True,
            "error": "Job is still running — GitHub releases job logs once the job finishes.",
            "lines": [],
        }
    lines = res.stdout.splitlines()[-max(1, min(tail, 200)):]
    return {"ok": True, "job_id": job_id, "lines": lines}


def _find_gh_bin() -> str:
    plugin_gh = (
        pathlib.Path.home()
        / ".gemini"
        / "config"
        / "plugins"
        / "github"
        / "skills"
        / "github"
        / "scripts"
        / "gh.cmd"
    )
    return str(plugin_gh) if plugin_gh.exists() else (shutil.which("gh") or "")


def _trigger_ci_build(root: pathlib.Path) -> dict[str, Any]:
    repo = _detect_github_repo(root)
    if not repo:
        return {"ok": False, "error": "no GitHub origin remote configured"}
    gh_bin = _find_gh_bin()
    if not gh_bin:
        return {"ok": False, "error": "gh CLI not available to trigger workflow"}
    try:
        res = subprocess.run(
            [gh_bin, "workflow", "run", "ci-bootc.yml", "--repo", repo],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10.0,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return {"ok": False, "error": str(exc)}
    if res.returncode != 0:
        return {"ok": False, "error": (res.stderr or res.stdout or "workflow run failed").strip()}
    _CI_STATUS_CACHE.pop(repo, None)
    _CI_ETAG_CACHE.clear()
    return {"ok": True, "repo": repo, "message": "Triggered ci-bootc.yml cloud build"}


def _read_md_title(path: pathlib.Path, text: str) -> str:
    for line in text.splitlines():
        s = line.strip()
        if s.startswith("# "):
            return s[2:].strip()
    return path.stem.replace("-", " ").replace("_", " ").title()


def _collect_knowledge(root: pathlib.Path, profiles: ProfileManager, profile: str) -> dict[str, Any]:
    try:
        layers = profiles.load_layers(profile)
    except (KeyError, ValueError):
        layers = []
    installed_layers = [l.to_dict() for l in layers if l.enabled]
    available_layers = [l.to_dict() for l in layers if not l.enabled]

    research_packets: list[dict[str, str]] = []
    research_dir = root / "docs" / "research"
    if research_dir.exists():
        for md in sorted(research_dir.glob("*.md"), key=lambda p: p.name, reverse=True):
            try:
                text = md.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            preview_lines = [
                ln.strip()
                for ln in text.splitlines()
                if ln.strip() and not ln.strip().startswith("#") and not ln.strip().startswith("```")
            ]
            research_packets.append(
                {
                    "name": md.name,
                    "title": _read_md_title(md, text),
                    "preview": " ".join(preview_lines[:2])[:180],
                    "content": text[:8000],
                }
            )

    docs: list[dict[str, str]] = []
    doc_paths: list[pathlib.Path] = []
    arch = root / "docs" / "ARCHITECTURE.md"
    if arch.exists():
        doc_paths.append(arch)
    roadmap = root / "docs" / "ROADMAP.md"
    if roadmap.exists():
        doc_paths.append(roadmap)
    adr_dir = root / "docs" / "adr"
    if adr_dir.exists():
        doc_paths.extend(sorted(adr_dir.glob("*.md")))
    for md in doc_paths:
        try:
            text = md.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        rel = md.relative_to(root).as_posix()
        docs.append(
            {
                "name": rel,
                "title": _read_md_title(md, text),
                "preview": rel,
                "content": text[:8000],
            }
        )

    return {
        "ok": True,
        "profile": profile,
        "installed_layers": installed_layers,
        "available_layers": available_layers,
        "research_packets": research_packets,
        "docs": docs,
    }


def _fetch_ci_status(root: pathlib.Path) -> dict[str, Any]:
    """Fetches latest GitHub Actions runs + live job/step progress with ETag + TTL caching."""
    repo = _detect_github_repo(root)
    if not repo:
        return {"ok": False, "repo": None, "error": "no GitHub origin remote configured", "runs": []}
    now = time.monotonic()
    cached_status = _CI_STATUS_CACHE.get(repo)
    if cached_status and (now - cached_status[0]) < _CI_TTL_SECONDS:
        return cached_status[1]
    try:
        runs_data = _gh_get_json(f"https://api.github.com/repos/{repo}/actions/runs?per_page=3")
        raw_runs = runs_data.get("workflow_runs") or []
        runs = [
            {
                "id": r.get("id"),
                "name": r.get("name"),
                "display_title": r.get("display_title"),
                "head_branch": r.get("head_branch"),
                "head_sha": str(r.get("head_sha") or "")[:7],
                "status": r.get("status"),
                "conclusion": r.get("conclusion"),
                "created_at": r.get("created_at"),
                "updated_at": r.get("updated_at"),
                "html_url": r.get("html_url"),
            }
            for r in raw_runs
        ]
        jobs: list[dict[str, Any]] = []
        if runs and runs[0].get("id"):
            jobs_data = _gh_get_json(
                f"https://api.github.com/repos/{repo}/actions/runs/{runs[0]['id']}/jobs?per_page=20"
            )
            for j in jobs_data.get("jobs") or []:
                steps = [
                    {
                        "name": s.get("name"),
                        "status": s.get("status"),
                        "conclusion": s.get("conclusion"),
                        "started_at": s.get("started_at"),
                        "completed_at": s.get("completed_at"),
                        "duration_s": _iso_duration_s(s.get("started_at"), s.get("completed_at")),
                    }
                    for s in (j.get("steps") or [])
                ]
                active_step = next((s["name"] for s in steps if s.get("status") == "in_progress"), None)
                jobs.append(
                    {
                        "id": j.get("id"),
                        "name": j.get("name"),
                        "status": j.get("status"),
                        "conclusion": j.get("conclusion"),
                        "started_at": j.get("started_at"),
                        "completed_at": j.get("completed_at"),
                        "duration_s": _iso_duration_s(j.get("started_at"), j.get("completed_at")),
                        "active_step": active_step,
                        "steps": steps,
                    }
                )
        payload: dict[str, Any] = {"ok": True, "repo": repo, "runs": runs, "jobs": jobs}
        _CI_STATUS_CACHE[repo] = (now, payload)
        return payload
    except urllib.error.HTTPError as exc:
        if exc.code == 403 and cached_status:
            stale = dict(cached_status[1])
            stale["stale"] = True
            stale["warning"] = "GitHub API rate limit reached; showing last cached status"
            return stale
        return {"ok": False, "repo": repo, "error": str(exc), "runs": [], "jobs": []}
    except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
        return {"ok": False, "repo": repo, "error": str(exc), "runs": [], "jobs": []}


def _load_saved_settings(settings_path: pathlib.Path) -> dict[str, str]:
    if not settings_path.exists():
        return {}
    try:
        raw = json.loads(settings_path.read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _save_settings(
    settings_path: pathlib.Path,
    endpoint: str,
    model: str,
    cpu_endpoint: str = CPU_DEFAULT_ENDPOINT,
    cpu_model: str = "LFM3-1.7B-Q4_K_M",
) -> None:
    settings_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = settings_path.with_suffix(".json.tmp")
    payload = {
        "endpoint": endpoint,
        "model": model,
        "cpu_endpoint": cpu_endpoint,
        "cpu_model": cpu_model,
    }
    tmp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    tmp.replace(settings_path)


_GATEWAY_CACHE_TTL_S = 4.0
_ACTIVE_PULSE_WINDOW_S = 10.0


def _build_telemetry(
    *,
    root: pathlib.Path,
    host_info: dict[str, Any],
    ledger_summary: dict[str, Any],
    learning: dict[str, Any],
    tickets: list[dict[str, Any]],
    radar_meta: dict[str, Any],
    radar_state: list[dict[str, Any]],
    models_runtime: dict[str, Any],
    all_jobs: list[dict[str, Any]],
    recommendations: list[dict[str, Any]],
    tracker_snapshot: dict[str, Any],
) -> dict[str, Any]:
    """Builds the deterministic 14-node, 4-layer neural telemetry topology."""
    now_mono = time.monotonic()
    now_wall = time.time()
    active_exec = int(tracker_snapshot.get("active_executions", 0))
    last_event_ts = float(tracker_snapshot.get("last_event_ts", 0.0))
    last_route = str(tracker_snapshot.get("last_route", ""))
    last_status = str(tracker_snapshot.get("last_status", ""))
    last_ticket_id = str(tracker_snapshot.get("last_ticket_id", ""))

    running_jobs = [j for j in all_jobs if j.get("status") == "running"]
    running_jobs_count = len(running_jobs)
    recent_pulse = last_event_ts > 0.0 and (now_mono - last_event_ts) < _ACTIVE_PULSE_WINDOW_S
    is_active = active_exec > 0 or running_jobs_count > 0 or recent_pulse
    mode = "active" if is_active else "ambient"

    if active_exec > 0 or running_jobs_count > 0:
        activity_level = round(min(1.0, 0.7 + 0.15 * (active_exec + running_jobs_count)), 3)
    elif recent_pulse:
        elapsed = max(0.0, now_mono - last_event_ts)
        activity_level = round(max(0.25, 0.85 - 0.06 * elapsed), 3)
    else:
        activity_level = 0.15

    pending_cnt = sum(1 for t in tickets if t.get("status") == "pending")
    passed_cnt = sum(1 for t in tickets if t.get("status") == "passed")
    failed_cnt = sum(1 for t in tickets if t.get("status") == "failed")
    escalated_cnt = sum(1 for t in tickets if t.get("status") == "escalated")

    updates_cnt = sum(1 for r in radar_state if r.get("status") == "UPDATE_AVAILABLE")
    scan_due = bool(radar_meta.get("scan_due", True))

    repo_name = _detect_github_repo(root)
    cached_ci = _CI_STATUS_CACHE.get(repo_name) if repo_name else None
    ci_runs = (cached_ci[1].get("runs") or []) if cached_ci else []
    ci_status_str = (
        str(ci_runs[0].get("conclusion") or ci_runs[0].get("status") or "unknown")
        if ci_runs
        else "unknown"
    )

    total_signals = int(learning.get("total_signals", 0) or 0)
    failure_tax = learning.get("failure_taxonomy") or {}
    recent_episodes = learning.get("recent_episodes") or []
    latest_ep = recent_episodes[0] if recent_episodes else None
    policy_blocks = int(failure_tax.get("policy_blocked", 0) or 0)
    budget_exceeded_cnt = int(failure_tax.get("budget_exceeded", 0) or 0)

    gpu_rt = models_runtime.get("gpu") or {}
    cpu_rt = models_runtime.get("cpu") or {}
    gpu_healthy = bool(gpu_rt.get("healthy", False))
    gpu_busy = bool(gpu_rt.get("busy", False))
    cpu_healthy = bool(cpu_rt.get("healthy", False))
    gpu_port = urlparse(str(gpu_rt.get("endpoint", ""))).port or 12349
    cpu_port = urlparse(str(cpu_rt.get("endpoint", ""))).port or 8081

    rec_fitting = sum(1 for r in recommendations if str(r.get("fit", "")).startswith("FITS_"))
    rec_gated = sum(1 for r in recommendations if r.get("fit") == "GATED_RAM")
    rec_over = sum(1 for r in recommendations if r.get("fit") == "OVER_VRAM_CAP")

    gpu_route_active = is_active and last_route in ("gpu_gateway", "gpu", "local")
    cpu_route_active = is_active and last_route in ("cpu_router", "cpu")
    cloud_route_active = is_active and last_route == "tier3_cloud"
    plan_route_active = is_active and (last_route == "plan" or bool(active_exec and last_route == "plan"))
    dry_route_active = is_active and last_route == "dry_run"

    nodes = [
        # Layer 0 — Telemetry Sensors
        {
            "id": "sensor-hw",
            "label": "Host Hardware",
            "layer": 0,
            "status": "ok",
            "activation": round(0.55 + (0.2 if is_active else 0.0), 3),
            "metrics": {
                "ram_mb": host_info.get("ram_mb", 16384),
                "vram_mb": host_info.get("vram_mb", 6144),
                "cpu_threads": host_info.get("cpu_threads", 1),
                "gpu_name": host_info.get("gpu_name", "unknown"),
            },
        },
        {
            "id": "sensor-queue",
            "label": "Task Queue",
            "layer": 0,
            "status": "active" if (is_active and pending_cnt > 0) else ("escalated" if escalated_cnt > 0 else "ok"),
            "activation": round(min(1.0, 0.35 + 0.1 * min(pending_cnt, 5) + (0.25 if is_active else 0.0)), 3),
            "metrics": {
                "total": len(tickets),
                "pending": pending_cnt,
                "passed": passed_cnt,
                "failed": failed_cnt,
                "escalated": escalated_cnt,
            },
        },
        {
            "id": "sensor-radar",
            "label": "Research Radar",
            "layer": 0,
            "status": "warn" if (updates_cnt > 0 or scan_due) else "ok",
            "activation": round(0.65 if updates_cnt > 0 else (0.35 if scan_due else 0.5), 3),
            "metrics": {
                "scan_due": scan_due,
                "updates_available": updates_cnt,
                "last_scan_ts": radar_meta.get("last_scan_ts", 0.0),
            },
        },
        {
            "id": "sensor-jobs",
            "label": "Build & CI State",
            "layer": 0,
            "status": "active" if running_jobs_count > 0 else ("warn" if ci_status_str == "failure" else "ok"),
            "activation": round(0.9 if running_jobs_count > 0 else (0.5 if all_jobs else 0.25), 3),
            "metrics": {
                "active_jobs": running_jobs_count,
                "total_jobs": len(all_jobs),
                "ci_status": ci_status_str,
            },
        },
        # Layer 1 — Learning & Planning Engine (R3)
        {
            "id": "plan-graph",
            "label": "Planning Graph",
            "layer": 1,
            "status": "active" if plan_route_active else ("ok" if latest_ep else "standby"),
            "activation": round(0.9 if plan_route_active else (0.65 if latest_ep else 0.3), 3),
            "metrics": {
                "episodes": len(recent_episodes),
                "latest_ticket": latest_ep.get("ticket_id") if latest_ep else None,
                "latest_steps": len(latest_ep.get("steps") or []) if latest_ep else 0,
                "confidence": latest_ep.get("confidence", 0.0) if latest_ep else 0.0,
            },
        },
        {
            "id": "policy-gate",
            "label": "Policy & Taint Gate",
            "layer": 1,
            "status": "warn" if (policy_blocks > 0 or escalated_cnt > 0) else "ok",
            "activation": round(0.75 if is_active else 0.5, 3),
            "metrics": {
                "policy_mode": "LOCAL_SAFE" if escalated_cnt == 0 else "ESCALATE_CLOUD",
                "escalated_tickets": escalated_cnt,
                "policy_blocks": policy_blocks,
                "budget_exceeded": budget_exceeded_cnt,
            },
        },
        {
            "id": "learn-adapter",
            "label": "Adaptive Learner",
            "layer": 1,
            "status": "active" if is_active else ("ok" if total_signals > 0 else "standby"),
            "activation": round(0.85 if is_active else (0.6 if total_signals > 0 else 0.3), 3),
            "metrics": {
                "total_signals": total_signals,
                "first_pass_rate": learning.get("first_pass_rate", 0.0),
                "ema_reward": learning.get("ema_reward", 0.0),
                "preferred_route": learning.get("preferred_route", "gpu_gateway"),
            },
        },
        {
            "id": "ledger-mem",
            "label": "SQLite Ledger",
            "layer": 1,
            "status": "ok" if int(ledger_summary.get("total_runs", 0) or 0) > 0 else "standby",
            "activation": round(0.75 if is_active else (0.55 if int(ledger_summary.get("total_runs", 0) or 0) > 0 else 0.25), 3),
            "metrics": {
                "total_runs": int(ledger_summary.get("total_runs", 0) or 0),
                "passed": int(ledger_summary.get("passed", 0) or 0),
                "total_local_tokens": int(ledger_summary.get("total_local_tokens", 0) or 0),
                "total_cloud_tokens_saved": int(ledger_summary.get("total_cloud_tokens_saved", 0) or 0),
            },
        },
        # Layer 2 — Model & Compute Routing (R4)
        {
            "id": "gw-gpu",
            "label": f"GPU Gateway :{gpu_port}",
            "layer": 2,
            "status": "active" if (gpu_busy or gpu_route_active) else ("ok" if gpu_healthy else "standby"),
            "activation": round(0.95 if (gpu_busy or gpu_route_active) else (0.75 if gpu_healthy else 0.2), 3),
            "metrics": {
                "healthy": gpu_healthy,
                "busy": gpu_busy,
                "endpoint": gpu_rt.get("endpoint", ""),
                "model": gpu_rt.get("model", ""),
                "resident_max": 1,
            },
        },
        {
            "id": "gw-cpu",
            "label": f"CPU Router :{cpu_port}",
            "layer": 2,
            "status": "active" if cpu_route_active else ("ok" if cpu_healthy else "standby"),
            "activation": round(0.9 if cpu_route_active else (0.65 if cpu_healthy else 0.2), 3),
            "metrics": {
                "healthy": cpu_healthy,
                "endpoint": cpu_rt.get("endpoint", ""),
                "model": cpu_rt.get("model", ""),
                "vram_mb": 0,
            },
        },
        {
            "id": "tier3-esc",
            "label": "Cloud Escalation",
            "layer": 2,
            "status": "escalated" if (cloud_route_active or escalated_cnt > 0) else "standby",
            "activation": round(0.85 if cloud_route_active else (0.45 if escalated_cnt > 0 else 0.15), 3),
            "metrics": {
                "escalated": escalated_cnt,
                "max_pack_tokens": 1500,
                "last_route": last_route or "none",
            },
        },
        # Layer 3 — Execution & Verification
        {
            "id": "exec-forge",
            "label": "Forge Execution",
            "layer": 3,
            "status": "active" if (active_exec > 0 or dry_route_active or gpu_route_active or cpu_route_active) else ("ok" if int(ledger_summary.get("total_runs", 0) or 0) > 0 else "standby"),
            "activation": round(0.92 if active_exec > 0 else (0.78 if is_active else 0.35), 3),
            "metrics": {
                "active_executions": active_exec,
                "last_ticket_id": last_ticket_id or None,
                "last_status": last_status or "idle",
                "last_route": last_route or "none",
            },
        },
        {
            "id": "verify-t0",
            "label": "Tier 0 Verifier",
            "layer": 3,
            "status": "active" if (running_jobs_count > 0 or is_active) else ("ok" if int(ledger_summary.get("passed", 0) or 0) > 0 else "standby"),
            "activation": round(0.9 if running_jobs_count > 0 else (0.72 if is_active else 0.4), 3),
            "metrics": {
                "passed": int(ledger_summary.get("passed", 0) or 0),
                "failed": int(ledger_summary.get("failed", 0) or 0),
                "running_jobs": running_jobs_count,
            },
        },
        {
            "id": "model-rec",
            "label": "Hardware-Fit Recommender",
            "layer": 3,
            "status": "ok",
            "activation": round(0.6 if rec_fitting > 0 else 0.35, 3),
            "metrics": {
                "total_recommendations": len(recommendations),
                "fitting": rec_fitting,
                "gated": rec_gated,
                "over_vram": rec_over,
                "auto_download": False,
            },
        },
    ]

    idle_flow = 0.2
    edges = [
        {"source": "sensor-hw", "target": "policy-gate", "weight": 0.7, "active": is_active, "flow": 0.75 if is_active else idle_flow},
        {"source": "sensor-hw", "target": "model-rec", "weight": 0.75, "active": False, "flow": 0.35 if is_active else idle_flow},
        {"source": "sensor-queue", "target": "plan-graph", "weight": 0.85, "active": is_active, "flow": 0.85 if is_active else idle_flow},
        {"source": "sensor-queue", "target": "policy-gate", "weight": 0.8, "active": is_active, "flow": 0.8 if is_active else idle_flow},
        {"source": "sensor-radar", "target": "plan-graph", "weight": 0.55, "active": updates_cnt > 0 and is_active, "flow": 0.55 if updates_cnt > 0 else 0.15},
        {"source": "sensor-jobs", "target": "verify-t0", "weight": 0.8, "active": running_jobs_count > 0, "flow": 0.9 if running_jobs_count > 0 else idle_flow},
        {"source": "sensor-jobs", "target": "ledger-mem", "weight": 0.6, "active": running_jobs_count > 0, "flow": 0.65 if running_jobs_count > 0 else 0.15},
        {"source": "plan-graph", "target": "policy-gate", "weight": 0.85, "active": is_active, "flow": 0.85 if is_active else idle_flow},
        {"source": "policy-gate", "target": "learn-adapter", "weight": 0.85, "active": is_active, "flow": 0.85 if is_active else idle_flow},
        {"source": "ledger-mem", "target": "learn-adapter", "weight": 0.8, "active": is_active, "flow": 0.75 if is_active else idle_flow},
        {"source": "learn-adapter", "target": "gw-gpu", "weight": 0.85, "active": gpu_route_active or gpu_busy, "flow": 0.9 if (gpu_route_active or gpu_busy) else (0.35 if gpu_healthy else 0.12)},
        {"source": "learn-adapter", "target": "gw-cpu", "weight": 0.8, "active": cpu_route_active, "flow": 0.9 if cpu_route_active else (0.35 if cpu_healthy else 0.12)},
        {"source": "policy-gate", "target": "tier3-esc", "weight": 0.65, "active": cloud_route_active, "flow": 0.85 if cloud_route_active else (0.3 if escalated_cnt > 0 else 0.1)},
        {"source": "gw-gpu", "target": "exec-forge", "weight": 0.9, "active": gpu_route_active or gpu_busy, "flow": 0.92 if (gpu_route_active or gpu_busy) else idle_flow},
        {"source": "gw-cpu", "target": "exec-forge", "weight": 0.85, "active": cpu_route_active, "flow": 0.9 if cpu_route_active else idle_flow},
        {"source": "tier3-esc", "target": "exec-forge", "weight": 0.6, "active": cloud_route_active, "flow": 0.8 if cloud_route_active else 0.1},
        {"source": "gw-gpu", "target": "model-rec", "weight": 0.65, "active": False, "flow": 0.3 if gpu_healthy else 0.15},
        {"source": "gw-cpu", "target": "model-rec", "weight": 0.6, "active": False, "flow": 0.3 if cpu_healthy else 0.15},
        {"source": "exec-forge", "target": "verify-t0", "weight": 0.9, "active": is_active, "flow": 0.88 if is_active else idle_flow},
        {"source": "verify-t0", "target": "ledger-mem", "weight": 0.85, "active": is_active, "flow": 0.82 if is_active else idle_flow},
    ]

    return {
        "mode": mode,
        "activity_level": activity_level,
        "timestamp": round(now_wall, 3),
        "nodes": nodes,
        "edges": edges,
    }


def _build_doctor_report(root: pathlib.Path, pair: dict[str, Any] | None = None) -> dict[str, Any]:
    """Beginner System Doctor — plain-English health checks with 1-click fix commands."""
    checks: list[dict[str, Any]] = []

    # 1. Git / GitHub
    git_ok = False
    git_detail = "Not configured"
    try:
        res = subprocess.run(
            ["git", "rev-parse", "--is-inside-work-tree"],
            cwd=root,
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        git_ok = res.returncode == 0
        git_detail = "Git repository detected" if git_ok else "Not a Git repository"
    except (OSError, subprocess.SubprocessError):
        git_detail = "Git not available"
    checks.append(
        {
            "id": "git",
            "title": "Git & GitHub",
            "ok": git_ok,
            "summary": git_detail,
            "fix_command": 'git config --global user.name "Your Name" && git config --global user.email "you@example.com"',
            "plain_english": "Git tracks your changes locally. GitHub backs them up to the cloud so you never lose work.",
        }
    )

    # 2. Rust / Python CI
    ci_ok = False
    ci_detail = "Not run yet"
    try:
        if os.name == "nt":
            res = subprocess.run(
                ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
                 str(root / "scripts" / "local-ci.ps1")],
                cwd=root,
                capture_output=True,
                text=True,
                timeout=180,
                check=False,
            )
        else:
            res = subprocess.run(
                ["sh", str(root / "scripts" / "local-ci.sh")],
                cwd=root,
                capture_output=True,
                text=True,
                timeout=180,
                check=False,
            )
        ci_ok = res.returncode == 0
        ci_detail = "All local CI checks passed" if ci_ok else f"CI failed (exit {res.returncode})"
    except (OSError, subprocess.SubprocessError, subprocess.TimeoutExpired) as exc:
        ci_detail = f"CI could not run: {exc}"
    checks.append(
        {
            "id": "rust-ci",
            "title": "Rust / Python CI",
            "ok": ci_ok,
            "summary": ci_detail,
            "fix_command": "powershell -ExecutionPolicy Bypass -File scripts\\local-ci.ps1",
            "plain_english": "Local CI compiles the Rust engine and runs Python tests using zero cloud tokens.",
        }
    )

    # 3. VRAM & RAM budgets
    host_info = detect_host_capabilities() or {}
    vram_mb = int(host_info.get("vram_mb", 6144))
    ram_mb = int(host_info.get("ram_mb", 16384))
    vram_ok = vram_mb <= 6144  # RTX 3060 6 GB
    ram_ok = ram_mb <= 13500   # 13.5 GB ceiling
    checks.append(
        {
            "id": "vram",
            "title": "VRAM & RAM Budgets",
            "ok": vram_ok and ram_ok,
            "summary": f"{vram_mb} MB VRAM detected (cap: 5,300 MB internal / 4,800 MB external); {ram_mb} MB RAM (ceiling: 13.5 GB)",
            "fix_command": None,
            "plain_english": "Your RTX 3060 has 6 GB graphics memory. AI-OS keeps the GPU model under 5,300 MB and total system memory under 13.5 GB — only one GPU model runs at a time.",
        }
    )

    # 4. Local AI routers (:8080 / :8081)
    if pair is None:
        pair = probe_gateway_pair(timeout_s=0.3)
    gpu_healthy = bool(pair["gpu"]["healthy"])
    cpu_healthy = bool(pair["cpu"]["healthy"])
    checks.append(
        {
            "id": "routers",
            "title": "Local AI Routers (:8080 / :8081)",
            "ok": gpu_healthy or cpu_healthy,
            "summary": f"GPU router :8080 {'healthy' if gpu_healthy else 'offline'}; CPU router :8081 {'healthy' if cpu_healthy else 'offline'}",
            "fix_command": "Start llama-server on :8080 and :8081, then click Auto-Detect in Studio.",
            "plain_english": "The GPU router (:8080) runs Qwen3.5-4B for complex tasks. The CPU router (:8081) runs LFM3-1.7B using 0 MB VRAM for simple tasks.",
        }
    )

    # 5. Podman / Docling reports
    docling_ok = False
    docling_detail = "Not checked"
    try:
        ctl_script = root / "workstation" / "ai-os-workstation-ctl.sh"
        if ctl_script.exists():
            docling_ok = True
            docling_detail = "workstation ctl script present"
        else:
            docling_detail = "workstation ctl script missing"
    except (OSError,):
        docling_detail = "workstation check failed"
    checks.append(
        {
            "id": "docling",
            "title": "Docling & Reports (:5001 / :3000)",
            "ok": docling_ok,
            "summary": docling_detail,
            "fix_command": "workstation\\ai-os-workstation-ctl.sh --dry-run",
            "plain_english": "Docling converts PDFs to structured reports on port :5001. Open WebUI serves report rooms on :3000, saving to /var/lib/ai-os/reports.",
        }
    )

    all_ok = all(c["ok"] for c in checks)
    return {
        "ok": all_ok,
        "checks": checks,
        "vram_cap_internal_mb": 5300,
        "vram_cap_external_mb": 4800,
        "ram_ceiling_mb": 13500,
        "plain_summary": "System is healthy." if all_ok else "Some checks need attention — click each fix command to resolve.",
    }



def _build_pipeline_report(root: pathlib.Path) -> dict[str, Any]:
    """Local-First + MCP Pipeline Advisor report."""
    pair = {"gpu": {"healthy": False, "detail": "offline"}, "cpu": {"healthy": False, "detail": "offline"}}
    try:
        from .backends import probe_gateway_pair
        pair = probe_gateway_pair(
            gpu_endpoint="http://127.0.0.1:12349/v1/chat/completions",
            gpu_model="qwen3.5-4b-mtp@q4_k_m",
            cpu_endpoint="http://127.0.0.1:8081/v1/chat/completions",
            cpu_model="LFM3-1.7B-Q4_K_M",
            timeout_s=0.3,
        )
    except Exception:
        pass
    gpu_healthy = bool(pair.get("gpu", {}).get("healthy", False))
    cpu_healthy = bool(pair.get("cpu", {}).get("healthy", False))
    if gpu_healthy and cpu_healthy:
        recommended = "gpu_gateway"
        reason = "Both GPU (:8080) and CPU (:8081) routers healthy; GPU preferred for complex tasks."
    elif cpu_healthy:
        recommended = "cpu_router"
        reason = "CPU router (:8081) healthy; GPU offline. Use CPU for simple tasks."
    elif gpu_healthy:
        recommended = "gpu_gateway"
        reason = "GPU router (:8080) healthy; CPU offline."
    else:
        recommended = "dry_run"
        reason = "No local AI routers available; use dry-run mode."
    return {
        "ok": True,
        "recommended_pipeline": recommended,
        "reason": reason,
        "routers": {
            "gpu_gateway": {"port": 8080, "healthy": gpu_healthy, "endpoint": "http://127.0.0.1:8080/v1"},
            "cpu_router": {"port": 8081, "healthy": cpu_healthy, "endpoint": "http://127.0.0.1:8081/v1"},
        },
        "mcp_toggles": {
            "local_first": True,
            "cloud_escalation": False,
            "knowledge_packs": True,
        },
        "plain_summary": reason,
    }
def _run_workstation_reports(root: pathlib.Path) -> dict[str, Any]:
    """Invoke workstation/ai-os-workstation-ctl.sh with Windows --dry-run JSON fallback."""
    ctl_script = root / "workstation" / "ai-os-workstation-ctl.sh"
    if not ctl_script.exists():
        return {
            "ok": False,
            "error": "workstation/ai-os-workstation-ctl.sh not found",
            "dry_run": True,
            "report": {
                "aios_docling": {"port": 5001, "status": "not_configured", "cpu_pinned": True},
                "aios_reports": {"port": 3000, "status": "not_configured", "reports_dir": "/var/lib/ai-os/reports"},
            },
        }

    try:
        if os.name == "nt":
            proc = subprocess.run(
                ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass",
                 "-File", str(ctl_script), "--dry-run"],
                cwd=root,
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
        else:
            proc = subprocess.run(
                ["bash", str(ctl_script), "--dry-run"],
                cwd=root,
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
        output = (proc.stdout + "\n" + proc.stderr).strip()
        try:
            report = json.loads(output)
            return {"ok": proc.returncode == 0, "dry_run": True, "report": report}
        except json.JSONDecodeError:
            return {
                "ok": proc.returncode == 0,
                "dry_run": True,
                "report": {"raw": output, "exit_code": proc.returncode},
            }
    except (OSError, subprocess.SubprocessError, subprocess.TimeoutExpired) as exc:
        return {
            "ok": False,
            "error": str(exc),
            "dry_run": True,
            "report": {
                "aios_docling": {"port": 5001, "status": "error", "cpu_pinned": True},
                "aios_reports": {"port": 3000, "status": "error", "reports_dir": "/var/lib/ai-os/reports"},
            },
        }


def create_server(
    repo_root: pathlib.Path,
    host: str = "127.0.0.1",
    port: int = 8795,
    endpoint: str = "",
    model: str = "",
    cpu_endpoint: str = "",
    cpu_model: str = "",
) -> ThreadingHTTPServer:
    root = repo_root.resolve()
    settings_path = root / "tools" / "ai_forge" / "state" / "settings.json"
    saved = _load_saved_settings(settings_path)
    env_ep = os.environ.get("AI_OS_LLM_ENDPOINT") or os.environ.get("AI_FORGE_ENDPOINT")
    env_model = os.environ.get("AI_OS_LLM_MODEL") or os.environ.get("AI_FORGE_MODEL")
    env_cpu_ep = os.environ.get("AI_OS_CPU_ENDPOINT")
    env_cpu_model = os.environ.get("AI_OS_CPU_MODEL")

    if endpoint or env_ep or saved.get("endpoint"):
        init_ep = endpoint or env_ep or str(saved["endpoint"])
        init_model = model or env_model or str(saved.get("model") or "daily-flow")
    else:
        init_ep, init_model = _autodetect_local_llm()
        if model or env_model:
            init_model = model or str(env_model)

    if cpu_endpoint or env_cpu_ep or saved.get("cpu_endpoint"):
        init_cpu_ep = cpu_endpoint or env_cpu_ep or str(saved["cpu_endpoint"])
        init_cpu_model = cpu_model or env_cpu_model or str(saved.get("cpu_model") or "LFM3-1.7B-Q4_K_M")
    else:
        init_cpu_ep, det_cpu_model = _autodetect_cpu_llm()
        init_cpu_model = cpu_model or env_cpu_model or str(saved.get("cpu_model") or det_cpu_model)

    settings_lock = threading.Lock()
    state = {
        "endpoint": init_ep,
        "model": init_model,
        "cpu_endpoint": init_cpu_ep,
        "cpu_model": init_cpu_model,
    }

    sprint_live_lock = threading.Lock()
    sprint_live: dict[str, Any] = {
        "running": False,
        "started_at": 0.0,
        "stage": "idle",
        "current_ticket_id": "",
        "current_title": "",
        "current_file": "",
        "current_route": "",
        "completed_count": 0,
        "total_count": 0,
        "passed_count": 0,
        "failed_count": 0,
        "tokens_saved_run": 0,
        "pr_preview": None,
        "pr_url": "",
        "summary": "Ready — pick a 1-click action above or click Run on any task.",
        "events": [],
    }

    schedule_path = root / "tools" / "ai_forge" / "state" / "sprint_schedule.json"
    schedule_lock = threading.Lock()
    sched_stop = threading.Event()

    def _default_schedule() -> dict[str, Any]:
        return {
            "enabled": False,
            "interval_min": 60,
            "auto_pr": False,
            "backend": "auto",
            "last_run_at": 0.0,
        }

    def _load_schedule() -> dict[str, Any]:
        data = _default_schedule()
        if schedule_path.exists():
            try:
                raw = json.loads(schedule_path.read_text(encoding="utf-8"))
                data["enabled"] = bool(raw.get("enabled", False))
                data["interval_min"] = max(15, min(1440, int(raw.get("interval_min", 60))))
                data["auto_pr"] = bool(raw.get("auto_pr", False))
                b = str(raw.get("backend", "auto")).strip().lower()
                data["backend"] = b if b in ("auto", "gpu", "cpu", "dry-run") else "auto"
                data["last_run_at"] = float(raw.get("last_run_at", 0.0) or 0.0)
            except (ValueError, TypeError, json.JSONDecodeError):
                pass
        return data

    def _save_schedule(cfg_sched: dict[str, Any]) -> None:
        schedule_path.parent.mkdir(parents=True, exist_ok=True)
        schedule_path.write_text(json.dumps(cfg_sched, indent=2) + "\n", encoding="utf-8", newline="\n")

    def _schedule_snapshot() -> dict[str, Any]:
        with schedule_lock:
            s = _load_schedule()
        if s["enabled"]:
            interval_s = s["interval_min"] * 60
            elapsed = max(0.0, time.time() - s["last_run_at"]) if s["last_run_at"] else interval_s
            s["next_run_in_s"] = max(0, int(interval_s - elapsed))
        else:
            s["next_run_in_s"] = 0
        return s

    def _run_local_ci_cmd() -> subprocess.CompletedProcess[str]:
        if os.name == "nt":
            cmd = [
                "powershell.exe",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(root / "scripts" / "local-ci.ps1"),
            ]
        else:
            cmd = ["sh", str(root / "scripts" / "local-ci.sh")]
        return subprocess.run(
            cmd,
            cwd=root,
            capture_output=True,
            text=True,
            timeout=180,
            check=False,
        )

    def _generate_auto_sprint(gen_engine: ForgeEngine, limit: int = 3) -> dict[str, Any]:
        created: list[dict[str, Any]] = []
        reused: list[dict[str, Any]] = []
        cap = max(1, min(5, int(limit)))
        candidates = list(_SPRINT_PRESETS["phase3-build"])

        # ── Learning-driven task generation from failure signals ──
        learning = gen_engine.ledger.learning_summary()
        failure_tax = learning.get("failure_taxonomy") or {}
        route_stats = learning.get("route_stats") or {}

        # If verify failures are common, add a task to strengthen verify_cmds
        if failure_tax.get("verify_failed", 0) >= 2:
            candidates.append(
                {
                    "title": "Harden verify commands across OS scripts",
                    "tier": "tier2_builder",
                    "file": "os/scripts/ai-os-boot-verify.sh",
                    "goal": "Add stricter exit-code checks and LF validation to all boot verify scripts",
                    "verify": "python -m unittest discover -s tools/ai_forge/tests -p test_layers.py",
                }
            )

        # If budget exceeded is common, add a task to optimize prompt construction
        if failure_tax.get("budget_exceeded", 0) >= 1:
            candidates.append(
                {
                    "title": "Optimize prompt token budget for complex tasks",
                    "tier": "tier1_scout",
                    "file": "tools/ai_forge/engine.py",
                    "goal": "Add prompt caching and complexity-aware token budgeting to reduce recomputation",
                    "verify": "python -c \"import pathlib; s=pathlib.Path('tools/ai_forge/engine.py').read_text(); assert '_prompt_cache' in s\"",
                }
            )

        # If backend errors are common, add a task to check gateway health
        if failure_tax.get("backend_error", 0) >= 1:
            candidates.append(
                {
                    "title": "Add GPU/CPU gateway health pre-check before task dispatch",
                    "tier": "tier1_scout",
                    "file": "tools/ai_forge/webapp.py",
                    "goal": "Pre-validate gateway health before assigning tasks to avoid backend_error escalation",
                    "verify": "python -c \"import pathlib; s=pathlib.Path('tools/ai_forge/webapp.py').read_text(); assert '_get_gateway_pair' in s\"",
                }
            )

        # If policy_blocked is common, add a task to review protected paths
        if failure_tax.get("policy_blocked", 0) >= 1:
            candidates.append(
                {
                    "title": "Review protected path policy for tier2_builder tasks",
                    "tier": "tier0_audit",
                    "file": "tools/ai_forge/policy.py",
                    "goal": "Audit PROTECTED_PREFIXES and validate no over-blocking of legitimate builder tasks",
                    "verify": "python -c \"import pathlib; s=pathlib.Path('tools/ai_forge/policy.py').read_text(); assert 'PROTECTED_PREFIXES' in s\"",
                }
            )

        # Route-degradation driven task: if GPU is degraded but CPU healthy, shift simple tasks
        if route_stats.get("gpu_gateway", {}).get("recent_pass_rate", 1.0) < 0.5:
            candidates.append(
                {
                    "title": "Shift simple tier2_builder tasks to CPU router",
                    "tier": "tier1_scout",
                    "file": "tools/ai_forge/policy.py",
                    "goal": "Add complexity-based routing so simple tasks use CPU (0 MB VRAM) when GPU is degraded",
                    "verify": "python -c \"import pathlib; s=pathlib.Path('tools/ai_forge/policy.py').read_text(); assert 'score_task_complexity' in s\"",
                }
            )

        # Auto-detect wiring gaps in os/Containerfile for newly built OS files.
        cf_path = root / "os" / "Containerfile"
        if cf_path.exists():
            cf_text = cf_path.read_text(encoding="utf-8")
            wiring_checks = [
                ("os/scripts/ai-os-boot-verify.sh", "ai-os-boot-verify"),
                ("os/scripts/ai-os-ebpf-check.sh", "ai-os-ebpf-check"),
                ("hud/ai-os-taint-badge.sh", "ai-os-taint-badge"),
            ]
            for rel_src, dest_name in wiring_checks:
                if (root / rel_src).exists() and rel_src not in cf_text:
                    candidates.append(
                        {
                            "title": f"Wire {dest_name} into os/Containerfile",
                            "tier": "tier2_builder",
                            "file": "os/Containerfile",
                            "goal": f"Add COPY {rel_src} /usr/bin/{dest_name} and include /usr/bin/{dest_name} in chmod 0755.",
                            "verify": f"python -c \"import pathlib; s=pathlib.Path('os/Containerfile').read_text(encoding='utf-8'); assert '{dest_name}' in s\"",
                        }
                    )

        for item in candidates:
            if len(created) + len(reused) >= cap:
                break
            existing_tickets = gen_engine.queue.list_tickets()
            dup = next(
                (
                    t
                    for t in existing_tickets
                    if t.status == "pending"
                    and t.title == item["title"]
                    and t.target_files == [item["file"]]
                ),
                None,
            )
            if dup is not None:
                reused.append(dup.to_dict())
                continue
            done_match = any(
                t.status == "passed"
                and t.title == item["title"]
                and t.target_files == [item["file"]]
                for t in existing_tickets
            )
            if done_match or (item["file"] != "os/Containerfile" and (root / item["file"]).exists()):
                continue
            tid = _next_ticket_id(existing_tickets)
            ticket = TaskTicket(
                id=tid,
                title=item["title"],
                tier=item["tier"],
                target_files=[item["file"]],
                goal=item["goal"],
                verify_cmd=item["verify"],
            )
            gen_engine.queue.add(ticket)
            created.append(ticket.to_dict())

        already_done = len(created) == 0 and len(reused) == 0
        detail_msg = (
            "All built-in OS backlog tasks are already done — click + Custom Task or run a free check!"
            if already_done
            else f"Generated {len(created)} new task(s) ({len(reused)} already waiting)."
        )
        return {
            "ok": True,
            "preset": "auto",
            "source": "backlog+containerfile+learning-signals",
            "created": created,
            "reused": reused,
            "already_done": already_done,
            "detail": detail_msg,
            "queue": [t.to_dict() for t in gen_engine.queue.list_tickets()],
        }

    def _sprint_live_snapshot() -> dict[str, Any]:
        with sprint_live_lock:
            snap = dict(sprint_live)
            snap["events"] = list(sprint_live["events"])
        if snap["running"] and snap["started_at"]:
            snap["elapsed_s"] = round(max(0.0, time.time() - float(snap["started_at"])), 1)
        else:
            snap["elapsed_s"] = float(snap.get("elapsed_s", 0.0))
        return snap

    def _sprint_push_event(text: str, kind: str = "info") -> None:
        stamp = datetime.now().strftime("%H:%M:%S")
        with sprint_live_lock:
            sprint_live["events"].insert(0, {"time": stamp, "kind": kind, "text": text})
            if len(sprint_live["events"]) > 25:
                sprint_live["events"] = sprint_live["events"][:25]

    def _sprint_set(**updates: Any) -> None:
        with sprint_live_lock:
            sprint_live.update(updates)

    def _execute_sprint_batch(
        pending_tickets: list[TaskTicket],
        mode: str,
        dry_mode: str,
        cfg: dict[str, str],
    ) -> tuple[list[dict[str, Any]], dict[str, Any]]:
        run_engine = _get_engine(root)
        pair = _get_gateway_pair(timeout_s=0.3)
        route_stats = run_engine.ledger.learning_summary().get("route_stats")
        total = len(pending_tickets)
        t_batch_start = time.time()
        _sprint_set(
            running=True,
            started_at=t_batch_start,
            elapsed_s=0.0,
            stage="scout",
            completed_count=0,
            total_count=total,
            passed_count=0,
            failed_count=0,
            tokens_saved_run=0,
            summary=f"Starting {total} task{'s' if total != 1 else ''}…",
        )
        _sprint_push_event(f"Started {total} task{'s' if total != 1 else ''} ({mode} mode)", "info")
        results: list[dict[str, Any]] = []
        passed_n = 0
        failed_n = 0
        saved_total = 0

        try:
            host_info = detect_host_capabilities()
            vram_cap_mb = None
            if host_info:
                vram_cap_mb = int(host_info.get("vram_mb", 6144)) - 800

            gpu_healthy = bool(pair["gpu"]["healthy"])
            cpu_healthy = bool(pair["cpu"]["healthy"])

            # Split tickets by execution class for optimized batch processing
            tier0_tickets: list[TaskTicket] = []
            local_tickets: list[TaskTicket] = []
            skipped_tickets: list[TaskTicket] = []

            for ticket in pending_tickets:
                target_file = (ticket.target_files or [""])[0]
                rec = recommend_route_for_ticket(
                    ticket.to_dict(),
                    gpu_healthy=gpu_healthy,
                    cpu_healthy=cpu_healthy,
                    route_stats=route_stats,
                    vram_cap_mb=vram_cap_mb,
                )
                # Attach routing metadata to ticket for observability
                ticket.complexity = rec.get("complexity", "")
                ticket.task_type = rec.get("task_type", "")
                ticket.model_preference = rec.get("model_id", "")
                ticket.vram_req_mb = rec.get("vram_mb", 0)
                ticket.estimated_tokens = rec.get("estimated_tokens", 0)
                ticket.route_hint = rec.get("route", "")
                run_engine.queue.update(ticket)

                if ticket.tier == "tier0_audit":
                    tier0_tickets.append(ticket)
                elif rec.get("route") == "tier3_cloud" and not rec.get("available", True):
                    skipped_tickets.append(ticket)
                else:
                    local_tickets.append(ticket)

            # ── Phase 1: Process tickets in original order ──
            # tier0_audit tickets run deterministically (0 AI tokens)
            # Local tickets use per-task optimal model assignment (run_batch_optimized)
            # Dry-run mode processes all tickets sequentially to preserve order
            if mode == "dry-run":
                # Dry-run: sequential processing preserving original ticket order
                dry_backend: Any = DryRunBackend(simulate_mode=dry_mode)
                for idx, ticket in enumerate(pending_tickets, 1):
                    target_file = (ticket.target_files or [""])[0]
                    _sprint_set(
                        stage="scout",
                        current_ticket_id=ticket.id,
                        current_title=ticket.title,
                        current_file=target_file,
                        summary=f"Dry-run {ticket.id} ({idx}/{total}): {ticket.title}",
                    )

                    if ticket.tier == "tier0_audit":
                        _sprint_set(
                            stage="supervisor",
                            current_route="tier0_local",
                            summary=f"Running free check for {ticket.id}: {ticket.title}",
                        )
                        t0 = time.monotonic()
                        proc = subprocess.run(
                            ticket.verify_cmd,
                            cwd=root,
                            shell=True,
                            capture_output=True,
                            text=True,
                            timeout=120,
                            check=False,
                        )
                        dur_ms = int((time.monotonic() - t0) * 1000)
                        supervisor = _supervisor_lf_audit(root, ticket.target_files)
                        ok = proc.returncode == 0 and bool(supervisor["ok"])
                        ticket.attempts += 1
                        ticket.status = "passed" if ok else "failed"
                        if ok:
                            ticket.last_error = ""
                            passed_n += 1
                        else:
                            failed_n += 1
                            err_txt = ((proc.stderr or "") + "\n" + (proc.stdout or "")).strip()
                            if not supervisor["ok"]:
                                err_txt = f"CR bytes detected in: {supervisor['crlf_found']}\n{err_txt}".strip()
                            ticket.last_error = err_txt[-400:]
                        run_engine.queue.update(ticket)
                        saved = 1500 if ok else 0
                        saved_total += saved
                        run_engine.ledger.record_run(
                            ticket_id=ticket.id,
                            tier="tier0_audit",
                            backend="tier0_local",
                            model="deterministic",
                            attempt=ticket.attempts,
                            status=ticket.status,
                            prompt_tokens=0,
                            output_tokens=0,
                            cloud_tokens_saved=saved,
                            duration_ms=dur_ms,
                        )
                        secs = dur_ms / 1000.0
                        if ok:
                            _sprint_push_event(
                                f"✓ {ticket.id} passed in {secs:.1f}s (0 AI tokens • {saved:,} cloud tokens saved)",
                                "ok",
                            )
                        else:
                            _sprint_push_event(
                                f"⚠ {ticket.id} failed check in {secs:.1f}s — open Technical Details to inspect",
                                "warn",
                            )
                        _sprint_set(
                            completed_count=idx,
                            passed_count=passed_n,
                            failed_count=failed_n,
                            tokens_saved_run=saved_total,
                        )
                        results.append(
                            {
                                "ticket_id": ticket.id,
                                "status": ticket.status,
                                "attempts": ticket.attempts,
                                "route": "tier0_local",
                                "exit_code": proc.returncode,
                                "duration_ms": dur_ms,
                                "cloud_tokens_saved": saved,
                                "supervisor": supervisor,
                                "detail": (proc.stdout or proc.stderr or "").strip()[-400:],
                                "complexity": ticket.complexity,
                                "task_type": ticket.task_type,
                            }
                        )
                    else:
                        _begin_execution("dry_run")
                        run_status = "error"
                        try:
                            res = run_engine.run_ticket(ticket.id, dry_backend)
                            run_status = str(res.get("status", ""))
                            final_route = str(res.get("route", "dry_run"))
                            saved = int(res.get("cloud_tokens_saved", 0) or 0)
                            saved_total += saved
                            # Add supervisor check for consistency with tier0_audit path
                            supervisor = _supervisor_lf_audit(root, ticket.target_files)
                            res["supervisor"] = supervisor
                            if run_status == "passed":
                                passed_n += 1
                                _sprint_push_event(
                                    f"✓ {ticket.id} passed via dry_run ({saved:,} cloud tokens saved)",
                                    "ok",
                                )
                            else:
                                failed_n += 1
                                reason = str(res.get("reason") or res.get("error_kind") or run_status)
                                _sprint_push_event(
                                    f"⚠ {ticket.id} needs review ({reason})",
                                    "warn",
                                )
                            _sprint_set(
                                completed_count=idx,
                                passed_count=passed_n,
                                failed_count=failed_n,
                                tokens_saved_run=saved_total,
                            )
                            results.append(res)
                        finally:
                            _end_execution(route=final_route, status=run_status, ticket_id=ticket.id)
            else:
                # Non-dry-run: optimized batch processing with per-task model assignment
                # Split by execution class
                tier0_tickets: list[TaskTicket] = []
                local_tickets: list[TaskTicket] = []
                skipped_tickets: list[TaskTicket] = []

                for ticket in pending_tickets:
                    if ticket.tier == "tier0_audit":
                        tier0_tickets.append(ticket)
                    elif ticket.route_hint == "tier3_cloud" and not ticket.route_hint:
                        # route_hint already set by recommend_route_for_ticket above
                        skipped_tickets.append(ticket)
                    else:
                        local_tickets.append(ticket)

                # Phase 1a: Tier 0 deterministic audits
                for idx, ticket in enumerate(tier0_tickets, 1):
                    target_file = (ticket.target_files or [""])[0]
                    _sprint_set(
                        stage="scout",
                        current_ticket_id=ticket.id,
                        current_title=ticket.title,
                        current_file=target_file,
                        summary=f"Tier-0 audit {ticket.id} ({idx}/{len(tier0_tickets)}): {ticket.title}",
                    )
                    _sprint_set(
                        stage="supervisor",
                        current_route="tier0_local",
                        summary=f"Running free check for {ticket.id}: {ticket.title}",
                    )
                    t0 = time.monotonic()
                    proc = subprocess.run(
                        ticket.verify_cmd,
                        cwd=root,
                        shell=True,
                        capture_output=True,
                        text=True,
                        timeout=120,
                        check=False,
                    )
                    dur_ms = int((time.monotonic() - t0) * 1000)
                    supervisor = _supervisor_lf_audit(root, ticket.target_files)
                    ok = proc.returncode == 0 and bool(supervisor["ok"])
                    ticket.attempts += 1
                    ticket.status = "passed" if ok else "failed"
                    if ok:
                        ticket.last_error = ""
                        passed_n += 1
                    else:
                        failed_n += 1
                        err_txt = ((proc.stderr or "") + "\n" + (proc.stdout or "")).strip()
                        if not supervisor["ok"]:
                            err_txt = f"CR bytes detected in: {supervisor['crlf_found']}\n{err_txt}".strip()
                        ticket.last_error = err_txt[-400:]
                    run_engine.queue.update(ticket)
                    saved = 1500 if ok else 0
                    saved_total += saved
                    run_engine.ledger.record_run(
                        ticket_id=ticket.id,
                        tier="tier0_audit",
                        backend="tier0_local",
                        model="deterministic",
                        attempt=ticket.attempts,
                        status=ticket.status,
                        prompt_tokens=0,
                        output_tokens=0,
                        cloud_tokens_saved=saved,
                        duration_ms=dur_ms,
                    )
                    secs = dur_ms / 1000.0
                    if ok:
                        _sprint_push_event(
                            f"✓ {ticket.id} passed in {secs:.1f}s (0 AI tokens • {saved:,} cloud tokens saved)",
                            "ok",
                        )
                    else:
                        _sprint_push_event(
                            f"⚠ {ticket.id} failed check in {secs:.1f}s — open Technical Details to inspect",
                            "warn",
                        )
                    _sprint_set(
                        completed_count=idx,
                        passed_count=passed_n,
                        failed_count=failed_n,
                        tokens_saved_run=saved_total,
                    )
                    results.append(
                        {
                            "ticket_id": ticket.id,
                            "status": ticket.status,
                            "attempts": ticket.attempts,
                            "route": "tier0_local",
                            "exit_code": proc.returncode,
                            "duration_ms": dur_ms,
                            "cloud_tokens_saved": saved,
                            "supervisor": supervisor,
                            "detail": (proc.stdout or proc.stderr or "").strip()[-400:],
                            "complexity": ticket.complexity,
                            "task_type": ticket.task_type,
                        }
                    )

                # Phase 1b: Skipped tickets (no local route)
                for ticket in skipped_tickets:
                    failed_n += 1
                    _sprint_push_event(
                        f"⚠ {ticket.id} skipped — {ticket.route_hint or 'no local route available'}",
                        "warn",
                    )
                    results.append(
                        {
                            "ticket_id": ticket.id,
                            "status": "backend_offline",
                            "route": ticket.route_hint or "tier3_cloud",
                            "reason": ticket.model_preference or "no local route available",
                            "complexity": ticket.complexity,
                            "task_type": ticket.task_type,
                        }
                    )

                # Phase 2: Local execution with per-task optimal model assignment
                if local_tickets:
                    _sprint_set(
                        stage="builder",
                        summary=f"Executing {len(local_tickets)} local task(s) with optimal model assignment…",
                    )

                    batch_results = run_engine.run_batch_optimized(
                        limit=len(local_tickets),
                        gpu_healthy=gpu_healthy,
                        cpu_healthy=cpu_healthy,
                        route_stats=route_stats,
                        vram_cap_mb=vram_cap_mb,
                        apply_changes=True,
                    )

                    for res in batch_results:
                        ticket_id = res.get("ticket_id", "")
                        run_status = str(res.get("status", ""))
                        saved = int(res.get("cloud_tokens_saved", 0) or 0)
                        saved_total += saved
                        route = str(res.get("route", ""))

                        if run_status == "passed":
                            passed_n += 1
                            _sprint_push_event(
                                f"✓ {ticket_id} passed via {route} ({saved:,} cloud tokens saved)",
                                "ok",
                            )
                        elif run_status == "backend_offline":
                            failed_n += 1
                            reason = str(res.get("reason", "backend offline"))
                            _sprint_push_event(
                                f"⚠ {ticket_id} skipped — {reason}",
                                "warn",
                            )
                        else:
                            failed_n += 1
                            reason = str(res.get("reason") or res.get("error_kind") or run_status)
                            _sprint_push_event(
                                f"⚠ {ticket_id} needs review ({reason})",
                                "warn",
                            )

                        results.append(res)

            # ── Phase 4: Finalize ──
            processed = len(tier0_tickets) + len(skipped_tickets) + len(local_tickets)
            elapsed = round(max(0.0, time.time() - t_batch_start), 1)
            done_stage = "done" if failed_n == 0 else "escalation"
            summary_msg = (
                f"Done! {passed_n}/{processed} tasks passed in {elapsed:.1f}s ({saved_total:,} cloud tokens saved)."
                if failed_n == 0
                else f"Finished {processed} tasks in {elapsed:.1f}s: {passed_n} passed, {failed_n} need review."
            )
            _sprint_set(
                running=False,
                elapsed_s=elapsed,
                stage=done_stage,
                current_ticket_id="",
                current_title="",
                current_file="",
                summary=summary_msg,
            )
        except Exception as exc:  # pragma: no cover - defensive guard
            elapsed = round(max(0.0, time.time() - t_batch_start), 1)
            _sprint_push_event(f"⚠ Sprint interrupted: {exc}", "warn")
            _sprint_set(
                running=False,
                elapsed_s=elapsed,
                stage="escalation",
                summary=f"Sprint interrupted: {exc}",
            )
        return results, _apply_online_ucb1(run_engine.get_learning_state(), pair)

    def _run_sprint_autopilot(
        mode: str,
        dry_mode: str,
        limit: int,
        auto_pr: bool,
        skip_ci: bool,
        cfg: dict[str, str],
    ) -> dict[str, Any]:
        ap_engine = _get_engine(root)
        t_start = time.time()
        _sprint_set(
            running=True,
            started_at=t_start,
            elapsed_s=0.0,
            stage="scout",
            completed_count=0,
            total_count=0,
            passed_count=0,
            failed_count=0,
            tokens_saved_run=0,
            pr_preview=None,
            pr_url="",
            summary="Auto-Pilot: scanning OS backlog for next unbuilt tasks…",
        )
        _sprint_push_event("Auto-Pilot started: generating next sprint tasks", "info")

        gen = _generate_auto_sprint(ap_engine, limit=limit)
        pending_tickets = ap_engine.queue.next_local_pending(limit)
        if not pending_tickets:
            elapsed = round(max(0.0, time.time() - t_start), 1)
            msg = gen.get("detail") or "All built-in OS backlog tasks are already complete."
            _sprint_push_event(f"✓ {msg}", "ok")
            _sprint_set(
                running=False,
                elapsed_s=elapsed,
                stage="done",
                summary=msg,
            )
            pair = _get_gateway_pair(timeout_s=0.3)
            return {
                "ok": True,
                "already_done": True,
                "generated": gen,
                "results": [],
                "ci_ok": None,
                "pr_preview": None,
                "pr_url": "",
                "live": _sprint_live_snapshot(),
                "learning": _apply_online_ucb1(ap_engine.get_learning_state(), pair),
            }

        results, learning_after = _execute_sprint_batch(pending_tickets, mode, dry_mode, cfg)
        passed_results = [r for r in results if r.get("status") == "passed"]
        passed_ids = {str(r.get("ticket_id")) for r in passed_results}
        touched_files = sorted(
            {
                rel
                for t in pending_tickets
                if t.id in passed_ids
                for rel in t.target_files
            }
        )
        saved_run = sum(int(r.get("cloud_tokens_saved", 0) or 0) for r in passed_results)

        if not passed_results:
            elapsed = round(max(0.0, time.time() - t_start), 1)
            _sprint_set(
                running=False,
                elapsed_s=elapsed,
                stage="escalation",
                summary=f"Auto-Pilot paused: 0/{len(results)} tasks passed — PR skipped.",
            )
            return {
                "ok": True,
                "generated": gen,
                "results": results,
                "ci_ok": False,
                "pr_preview": None,
                "pr_url": "",
                "live": _sprint_live_snapshot(),
                "learning": learning_after,
            }

        # Stage 3: Full Local CI Gate (never commit or open a PR if CI fails)
        _sprint_set(
            running=True,
            started_at=t_start,
            stage="supervisor",
            summary="Auto-Pilot: running full local CI gate before preparing PR…",
        )
        ci_ok = True
        ci_detail = "CI skipped (test mode)"
        if not skip_ci:
            ci_proc = _run_local_ci_cmd()
            ci_ok = ci_proc.returncode == 0
            ci_detail = (ci_proc.stdout + "\n" + ci_proc.stderr).strip()[-400:]
            if ci_ok:
                _sprint_push_event("✓ Local CI gate passed (0 cloud tokens)", "ok")
            else:
                _sprint_push_event("⚠ Local CI gate failed — PR blocked for safety", "warn")

        if not ci_ok:
            elapsed = round(max(0.0, time.time() - t_start), 1)
            _sprint_set(
                running=False,
                elapsed_s=elapsed,
                stage="escalation",
                summary="Auto-Pilot halted: local CI failed — PR was NOT opened.",
            )
            return {
                "ok": False,
                "generated": gen,
                "results": results,
                "ci_ok": False,
                "ci_detail": ci_detail,
                "pr_preview": None,
                "pr_url": "",
                "live": _sprint_live_snapshot(),
                "learning": learning_after,
            }

        # Stage 4: Draft PR Preview or Auto-Commit + Push + Draft PR
        _sprint_set(
            running=True,
            started_at=t_start,
            stage="pr",
            summary="Auto-Pilot: preparing CI-gated Draft PR…",
        )
        gs = _read_git_status(root)
        cur_branch = str(gs.get("branch", "unknown"))
        target_branch = (
            f"sprint/{datetime.now().strftime('%Y%m%d-%H%M%S')}"
            if cur_branch in ("master", "main")
            else cur_branch
        )
        ids_label = ", ".join(sorted(passed_ids))
        pr_title = f"feat(os): auto-sprint {ids_label}"
        files_md = "\n".join(f"- `{f}`" for f in touched_files) or "- (none)"
        pr_body = (
            "CI-gated draft PR generated automatically by **AI-OS Studio Auto-Pilot**.\n\n"
            f"### Tasks Completed\n- {ids_label}\n\n"
            f"### Files Updated\n{files_md}\n\n"
            f"### Efficiency\n- Cloud tokens saved this sprint: **{saved_run:,}**\n"
            f"- Local CI gate: **PASS**\n"
        )
        planned_cmds: list[str] = []
        if target_branch != cur_branch:
            planned_cmds.append(f"git checkout -b {target_branch}")
        if touched_files:
            planned_cmds.append("git add " + " ".join(touched_files))
            planned_cmds.append(f'git commit -m "{pr_title}"')
        planned_cmds.append(f"git push -u origin {target_branch}")
        planned_cmds.append(f'gh pr create --draft --title "{pr_title}" --body "..."')
        pr_preview = {
            "branch": target_branch,
            "current_branch": cur_branch,
            "title": pr_title,
            "body": pr_body,
            "files": touched_files,
            "draft": True,
            "commands": planned_cmds,
            "tokens_saved": saved_run,
        }
        pr_url = ""
        if auto_pr:
            gh_bin = _find_gh_bin()
            if not gh_bin:
                _sprint_push_event("⚠ gh CLI not found — saved Draft PR preview instead", "warn")
            else:
                ok_git = True
                if target_branch != cur_branch:
                    co = subprocess.run(
                        ["git", "checkout", "-b", target_branch],
                        cwd=root,
                        capture_output=True,
                        text=True,
                        timeout=15,
                        check=False,
                    )
                    ok_git = co.returncode == 0
                    if not ok_git:
                        _sprint_push_event(f"⚠ Branch create failed: {(co.stderr or co.stdout).strip()[:120]}", "warn")
                if ok_git and touched_files:
                    subprocess.run(["git", "add", *touched_files], cwd=root, capture_output=True, timeout=15, check=False)
                    subprocess.run(["git", "commit", "-m", pr_title], cwd=root, capture_output=True, timeout=15, check=False)
                if ok_git:
                    push = subprocess.run(
                        ["git", "push", "-u", "origin", target_branch],
                        cwd=root,
                        capture_output=True,
                        text=True,
                        timeout=60,
                        check=False,
                    )
                    ok_git = push.returncode == 0
                    if not ok_git:
                        _sprint_push_event(f"⚠ Push failed: {(push.stderr or push.stdout).strip()[:120]}", "warn")
                if ok_git:
                    pr_proc = subprocess.run(
                        [gh_bin, "pr", "create", "--draft", "--title", pr_title, "--body", pr_body],
                        cwd=root,
                        capture_output=True,
                        text=True,
                        timeout=60,
                        check=False,
                    )
                    out = (pr_proc.stdout or "").strip()
                    pr_url = next((ln.strip() for ln in out.splitlines() if ln.strip().startswith("https://")), "")
                    if pr_proc.returncode == 0:
                        _sprint_push_event(f"✓ Draft PR opened: {pr_url or target_branch}", "ok")
                    else:
                        _sprint_push_event(f"⚠ Draft PR create failed: {(pr_proc.stderr or out)[:120]}", "warn")
        else:
            _sprint_push_event(
                f"✓ CI green! Draft PR preview ready for {target_branch} ({len(touched_files)} file(s))",
                "ok",
            )

        elapsed = round(max(0.0, time.time() - t_start), 1)
        final_summary = (
            f"Auto-Pilot complete in {elapsed:.1f}s! {len(passed_results)}/{len(results)} passed • Draft PR opened."
            if pr_url
            else f"Auto-Pilot complete in {elapsed:.1f}s! {len(passed_results)}/{len(results)} passed • Draft PR preview ready."
        )
        _sprint_set(
            running=False,
            elapsed_s=elapsed,
            stage="done",
            pr_preview=pr_preview,
            pr_url=pr_url,
            summary=final_summary,
        )
        return {
            "ok": True,
            "generated": gen,
            "results": results,
            "ci_ok": True,
            "pr_preview": pr_preview,
            "pr_url": pr_url,
            "live": _sprint_live_snapshot(),
            "learning": learning_after,
        }

    def _scheduler_loop() -> None:
        while not sched_stop.wait(15.0):
            try:
                with schedule_lock:
                    sched = _load_schedule()
                if not sched["enabled"]:
                    continue
                if _sprint_live_snapshot().get("running"):
                    continue
                now = time.time()
                if sched["last_run_at"] and (now - sched["last_run_at"]) < sched["interval_min"] * 60:
                    continue
                pair = _get_gateway_pair(timeout_s=0.3)
                mode = str(sched["backend"])
                if mode in ("auto", "gpu") and not (pair["gpu"]["healthy"] or pair["cpu"]["healthy"]):
                    continue
                with schedule_lock:
                    sched["last_run_at"] = now
                    _save_schedule(sched)
                cfg = dict(state)
                res = _run_sprint_autopilot(
                    mode=mode,
                    dry_mode="pass",
                    limit=3,
                    auto_pr=bool(sched["auto_pr"]),
                    skip_ci=False,
                    cfg=cfg,
                )
                if res.get("already_done"):
                    with schedule_lock:
                        sched = _load_schedule()
                        sched["enabled"] = False
                        _save_schedule(sched)
            except Exception:  # pragma: no cover - defensive background loop
                continue

    sched_thread = threading.Thread(target=_scheduler_loop, daemon=True)
    sched_thread.start()

    health_lock = threading.Lock()
    health_cache: dict[str, Any] = {
        "checked_at": 0.0,
        "generation": 0,
        "pair": None,
    }

    telemetry_lock = threading.Lock()
    telemetry_tracker: dict[str, Any] = {
        "active_executions": 0,
        "last_event_ts": 0.0,
        "last_route": "",
        "last_status": "",
        "last_ticket_id": "",
    }

    def _invalidate_health_cache() -> None:
        with health_lock:
            health_cache["checked_at"] = 0.0
            health_cache["pair"] = None
            health_cache["generation"] += 1

    def _get_gateway_pair(force: bool = False, timeout_s: float = 0.3) -> dict[str, Any]:
        now = time.monotonic()
        with settings_lock:
            cur_ep = state["endpoint"]
            cur_model = state["model"]
            cur_cpu_ep = state["cpu_endpoint"]
            cur_cpu_model = state["cpu_model"]

        with health_lock:
            cached_pair = health_cache.get("pair")
            checked_at = float(health_cache.get("checked_at", 0.0))
            gen = int(health_cache.get("generation", 0))
            if not force and cached_pair is not None and (now - checked_at) < _GATEWAY_CACHE_TTL_S:
                snap = {
                    "gpu": {**cached_pair["gpu"], "busy": is_gpu_lease_active()},
                    "cpu": dict(cached_pair["cpu"]),
                }
                return snap

        fresh = probe_gateway_pair(
            gpu_endpoint=cur_ep,
            gpu_model=cur_model,
            cpu_endpoint=cur_cpu_ep,
            cpu_model=cur_cpu_model,
            timeout_s=timeout_s,
            force=force,
        )
        with health_lock:
            if health_cache["generation"] == gen:
                health_cache["checked_at"] = time.monotonic()
                health_cache["pair"] = fresh
        return {
            "gpu": {**fresh["gpu"], "busy": is_gpu_lease_active()},
            "cpu": dict(fresh["cpu"]),
        }

    def _begin_execution(route: str = "") -> None:
        with telemetry_lock:
            telemetry_tracker["active_executions"] += 1
            if route:
                telemetry_tracker["last_route"] = route

    def _end_execution(route: str = "", status: str = "", ticket_id: str = "") -> None:
        with telemetry_lock:
            telemetry_tracker["active_executions"] = max(0, int(telemetry_tracker["active_executions"]) - 1)
            telemetry_tracker["last_event_ts"] = time.monotonic()
            if route:
                telemetry_tracker["last_route"] = route
            if status:
                telemetry_tracker["last_status"] = status
            if ticket_id:
                telemetry_tracker["last_ticket_id"] = ticket_id

    def _pulse_event(route: str = "", status: str = "", ticket_id: str = "") -> None:
        with telemetry_lock:
            telemetry_tracker["last_event_ts"] = time.monotonic()
            if route:
                telemetry_tracker["last_route"] = route
            if status:
                telemetry_tracker["last_status"] = status
            if ticket_id:
                telemetry_tracker["last_ticket_id"] = ticket_id

    def _telemetry_snapshot() -> dict[str, Any]:
        with telemetry_lock:
            return dict(telemetry_tracker)

    profiles = ProfileManager(root)
    jobs = JobManager(root)
    models = ModelManager(root)

    class StudioHandler(BaseHTTPRequestHandler):
        def log_message(self, *args: Any) -> None:  # noqa: A002
            pass

        def _send_json(self, code: int, payload: dict[str, Any]) -> None:
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)

        def _read_json(self) -> dict[str, Any]:
            n = int(self.headers.get("Content-Length", 0))
            if n <= 0 or n > 200_000:
                return {}
            return json.loads(self.rfile.read(n).decode("utf-8"))

        def _guard_origin(self) -> bool:
            if not _origin_allowed(self.headers.get("Origin")):
                self._send_json(403, {"ok": False, "error": "cross-origin request blocked"})
                return False
            return True

        def _gateway(self) -> tuple[bool, str]:
            pair = _get_gateway_pair(timeout_s=0.3)
            gpu = pair["gpu"]
            return bool(gpu["healthy"]), str(gpu["detail"])

        def _current_settings(self) -> dict[str, str]:
            with settings_lock:
                return dict(state)

        def do_GET(self) -> None:  # noqa: N802
            if not self._guard_origin():
                return
            parsed = urlparse(self.path)
            path = parsed.path
            qs = parse_qs(parsed.query)
            profile = str((qs.get("profile") or ["default"])[0])

            if path in _STATIC_ASSETS:
                fname, ctype = _STATIC_ASSETS[path]
                try:
                    raw, etag, ctype = _load_static_asset(fname)
                except FileNotFoundError:
                    self._send_json(404, {"ok": False, "error": f"missing UI asset: {fname}"})
                    return
                # ETag / conditional GET support
                client_etag = self.headers.get("If-None-Match")
                if client_etag == etag:
                    self.send_response(304)
                    self.send_header("ETag", etag)
                    self.send_header("Cache-Control", "public, max-age=3600")
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("ETag", etag)
                self.send_header("Cache-Control", "public, max-age=3600")
                self.end_headers()
                self.wfile.write(raw)
                return

            if path == "/api/studio-id":
                self._send_json(
                    200,
                    {
                        "service": "ai-os-studio",
                        "version": "2.4.0",
                        "port": self.server.server_address[1],
                    },
                )
                return

            if path == "/api/ticket-stats":
                cache_key = f"/api/ticket-stats:{root}"
                cached = _get_cached_response(cache_key)
                if cached is not None:
                    self._send_json(200, cached)
                    return
                engine = _get_engine(root)
                tickets = [t.to_dict() for t in engine.queue.list_tickets()]
                passed = sum(1 for t in tickets if t.get("status") == "passed")
                pending = sum(1 for t in tickets if t.get("status") == "pending")
                running = sum(1 for t in tickets if t.get("status") == "running")
                failed = sum(1 for t in tickets if t.get("status") == "failed")
                escalated = sum(1 for t in tickets if t.get("status") == "escalated")
                payload = {
                    "passed": passed,
                    "pending": pending,
                    "running": running,
                    "failed": failed,
                    "escalated": escalated,
                    "total": len(tickets),
                }
                _set_cached_response(cache_key, payload)
                self._send_json(200, payload)
                return

            if path == "/api/varlink-status":
                self._send_json(
                    200,
                    {
                        "endpoints": [
                            {
                                "name": "/studio/dashboard",
                                "status": "active",
                                "description": "Real-time dashboard telemetry",
                            },
                            {
                                "name": "/studio/research_updated",
                                "status": "active",
                                "description": "Research digest notifications",
                            },
                            {
                                "name": "/studio/upgrade_status",
                                "status": "active",
                                "description": "Ticket upgrade lifecycle events",
                            },
                            {
                                "name": "/studio/heal_alert",
                                "status": "active",
                                "description": "Health heal cycle alerts",
                            },
                        ]
                    },
                )
                return

            if path == "/api/onboarding-state":
                state_path = root / "tools" / "ai_forge" / "state" / "onboarding.json"
                if not state_path.exists():
                    # First visit: mark as not onboarded
                    state_path.parent.mkdir(parents=True, exist_ok=True)
                    state_path.write_text(
                        json.dumps({"onboarded": False, "first_visit": time.time()}, indent=2) + "\n",
                        encoding="utf-8",
                        newline="\n",
                    )
                    self._send_json(200, {"onboarded": False})
                    return
                try:
                    data = json.loads(state_path.read_text(encoding="utf-8"))
                    self._send_json(200, {"onboarded": bool(data.get("onboarded", False))})
                except (json.JSONDecodeError, OSError):
                    self._send_json(200, {"onboarded": False})
                return

            if path == "/api/onboarding-complete":
                state_path = root / "tools" / "ai_forge" / "state" / "onboarding.json"
                state_path.parent.mkdir(parents=True, exist_ok=True)
                state_path.write_text(
                    json.dumps({"onboarded": True, "completed_at": time.time()}, indent=2) + "\n",
                    encoding="utf-8",
                    newline="\n",
                )
                self._send_json(200, {"ok": True})
                return

            if path == "/api/health-summary":
                cache_key = f"/api/health-summary:{root}"
                cached = _get_cached_response(cache_key)
                if cached is not None:
                    self._send_json(200, cached)
                    return
                engine = _get_engine(root)
                pair = _get_gateway_pair(timeout_s=0.3)
                gpu_info = pair["gpu"]
                cpu_info = pair["cpu"]
                payload = {
                    "gpu_healthy": bool(gpu_info["healthy"]),
                    "gpu_detail": str(gpu_info["detail"]),
                    "cpu_healthy": bool(cpu_info["healthy"]),
                    "cpu_detail": str(cpu_info["detail"]),
                    "vram_cap_mb": 5300,
                    "vram_external_cap_mb": 4800,
                }
                _set_cached_response(cache_key, payload)
                self._send_json(200, payload)
                return

            if path == "/api/performance":
                with _ENGINE_CACHE_LOCK:
                    cache_entries = len(_API_RESPONSE_CACHE)
                    cache_keys = list(_API_RESPONSE_CACHE.keys())
                engine = _get_engine(root)
                ticket_count = len(engine.queue.list_tickets())
                payload = {
                    "api_cache_entries": cache_entries,
                    "api_cache_keys": cache_keys,
                    "ticket_count": ticket_count,
                    "engine_cached": root in _ENGINE_CACHE,
                    "static_asset_cache_entries": len(_STATIC_ASSET_CACHE),
                    "ttl_seconds": _API_RESPONSE_TTL_S,
                }
                self._send_json(200, payload)
                return

            if path == "/api/circuit-status":
                cache_key = f"/api/circuit-status:{root}"
                cached = _get_cached_response(cache_key)
                if cached is not None:
                    self._send_json(200, cached)
                    return
                engine = _get_engine(root)
                tickets = [t.to_dict() for t in engine.queue.list_tickets()]
                failed_count = sum(1 for t in tickets if t.get("status") == "failed")
                escalated_count = sum(1 for t in tickets if t.get("status") == "escalated")
                locked = failed_count >= 3
                payload = {
                    "locked": locked,
                    "failed_count": failed_count,
                    "escalated_count": escalated_count,
                    "strike_limit": 3,
                    "remaining_strikes": max(0, 3 - failed_count),
                }
                _set_cached_response(cache_key, payload)
                self._send_json(200, payload)
                return

            if path == "/api/tasks-by-project":
                project = str((qs.get("project") or ["all"])[0])
                status_filter = str((qs.get("status") or ["all"])[0])
                cache_key = f"/api/tasks-by-project:{root}:{project}:{status_filter}"
                cached = _get_cached_response(cache_key)
                if cached is not None:
                    self._send_json(200, cached)
                    return
                engine = _get_engine(root)
                tickets = [t.to_dict() for t in engine.queue.list_tickets()]
                result = []
                for t in tickets:
                    target = (t.get("target_files") or [""])[0] if t.get("target_files") else ""
                    # Classify project by target file prefix
                    if target.startswith(("os/", "crates/", "benchmarks/", "sdk/")):
                        tp = "ai-os-iso"
                    elif target.startswith(("tools/ai_forge/", "hud/")):
                        tp = "ai-studio"
                    else:
                        tp = "shared"
                    if project != "all" and tp != project:
                        continue
                    if status_filter != "all" and t.get("status") != status_filter:
                        continue
                    result.append(
                        {
                            "id": t.get("id", ""),
                            "title": t.get("title", ""),
                            "tier": t.get("tier", ""),
                            "status": t.get("status", ""),
                            "project": tp,
                            "target_file": target,
                            "attempts": t.get("attempts", 0),
                            "max_attempts": t.get("max_attempts", 0),
                            "last_error": t.get("last_error", "") or "",
                        }
                    )
                payload = {"project": project, "status": status_filter, "tickets": result, "count": len(result)}
                _set_cached_response(cache_key, payload)
                self._send_json(200, payload)
                return

            if path.startswith("/api/task-summary/"):
                ticket_id = path.split("/")[3]
                cache_key = f"/api/task-summary/{ticket_id}:{root}"
                cached = _get_cached_response(cache_key)
                if cached is not None:
                    self._send_json(200, cached)
                    return
                engine = _get_engine(root)
                ticket = engine.queue.get(ticket_id)
                if not ticket:
                    self._send_json(404, {"ok": False, "error": f"ticket not found: {ticket_id}"})
                    return
                t = ticket.to_dict()
                target = (t.get("target_files") or [""])[0] if t.get("target_files") else ""
                # Classify project by target file prefix
                if target.startswith(("os/", "crates/", "benchmarks/", "sdk/")):
                    tp = "ai-os-iso"
                elif target.startswith(("tools/ai_forge/", "hud/")):
                    tp = "ai-studio"
                else:
                    tp = "shared"
                # Generate a plain-language summary
                goal = t.get("goal", "")
                summary = goal[:200] + ("..." if len(goal) > 200 else "")
                payload = {
                    "id": t.get("id", ""),
                    "title": t.get("title", ""),
                    "tier": t.get("tier", ""),
                    "status": t.get("status", ""),
                    "project": tp,
                    "target_file": target,
                    "goal": t.get("goal", ""),
                    "summary": summary,
                    "verify_cmd": t.get("verify_cmd", ""),
                    "attempts": t.get("attempts", 0),
                    "max_attempts": t.get("max_attempts", 0),
                    "last_error": t.get("last_error", "") or "",
                    "constraints": t.get("constraints", []),
                }
                _set_cached_response(cache_key, payload)
                self._send_json(200, payload)
                return

            if path == "/api/state":
                cache_key = f"/api/state:{root}"
                cached = _get_cached_response(cache_key)
                if cached is not None:
                    self._send_json(200, cached)
                    return
                engine = _get_engine(root)
                radar = ResearchRadar(root)
                host_info = detect_host_capabilities()
                cfg = self._current_settings()
                pair = _get_gateway_pair(timeout_s=0.3)
                gpu_info = pair["gpu"]
                ledger_summary = engine.ledger.summary()
                learning = _apply_online_ucb1(engine.get_learning_state(), pair)
                tickets = [t.to_dict() for t in engine.queue.list_tickets()]
                all_jobs = jobs.list_jobs()
                active_jobs = [j for j in all_jobs if j.get("status") == "running"]
                recs = models.recommend_upgrades(
                    vram_mb=host_info["vram_mb"],
                    ram_mb=host_info["ram_mb"],
                    cpu_threads=host_info["cpu_threads"],
                )
                telemetry = _build_telemetry(
                    root=root,
                    host_info=host_info,
                    ledger_summary=ledger_summary,
                    learning=learning,
                    tickets=tickets,
                    radar_meta=radar.get_meta(),
                    radar_state=radar.list_state(),
                    models_runtime=pair,
                    all_jobs=all_jobs,
                    recommendations=recs,
                    tracker_snapshot=_telemetry_snapshot(),
                )
                payload = {
                    "health": {"healthy": bool(gpu_info["healthy"]), "detail": str(gpu_info["detail"])},
                    "endpoint": cfg["endpoint"],
                    "model": cfg["model"],
                    "cpu_endpoint": cfg["cpu_endpoint"],
                    "cpu_model": cfg["cpu_model"],
                    "ledger": ledger_summary,
                    "tickets": tickets,
                    "telemetry": telemetry,
                    "learning": learning,
                    "models_runtime": pair,
                    "active_jobs": active_jobs,
                }
                _set_cached_response(cache_key, payload)
                self._send_json(200, payload)
                return

            if path == "/api/overview":
                cache_key = f"/api/overview:{root}:{profile}:{qs.get('external', ['0'])[0]}"
                cached = _get_cached_response(cache_key)
                if cached is not None:
                    self._send_json(200, cached)
                    return
                engine = _get_engine(root)
                radar = ResearchRadar(root)
                host_info = detect_host_capabilities()
                cfg = self._current_settings()
                pair = _get_gateway_pair(timeout_s=0.3)
                gpu_info = pair["gpu"]
                try:
                    layers = profiles.load_layers(profile)
                except (KeyError, ValueError):
                    layers = []
                ext = str((qs.get("external") or ["0"])[0]) == "1"
                update_priorities = radar.prioritize_updates(layers)
                recs = models.recommend_upgrades(
                    vram_mb=host_info["vram_mb"],
                    ram_mb=host_info["ram_mb"],
                    cpu_threads=host_info["cpu_threads"],
                    external_monitor=ext,
                )
                recommendations_summary = {
                    "total": len(recs),
                    "fitting": sum(1 for r in recs if str(r.get("fit", "")).startswith("FITS_")),
                    "gated": sum(1 for r in recs if r.get("fit") == "GATED_RAM"),
                    "over_vram": sum(1 for r in recs if r.get("fit") == "OVER_VRAM_CAP"),
                    "installed": sum(1 for r in recs if r.get("installed")),
                    "auto_download": False,
                }
                payload = {
                    "profiles": profiles.list_profiles(),
                    "host": host_info,
                    "health": {"healthy": bool(gpu_info["healthy"]), "detail": str(gpu_info["detail"])},
                    "endpoint": cfg["endpoint"],
                    "model": cfg["model"],
                    "cpu_endpoint": cfg["cpu_endpoint"],
                    "cpu_model": cfg["cpu_model"],
                    "ledger": engine.ledger.summary(),
                    "radar": radar.get_meta(),
                    "learning": _apply_online_ucb1(engine.get_learning_state(), pair),
                    "models_runtime": pair,
                    "update_priorities": update_priorities,
                    "recommendations_summary": recommendations_summary,
                }
                _set_cached_response(cache_key, payload)
                self._send_json(200, payload)
                return

            if path == "/api/learning":
                # Check response cache first (short TTL for freshness)
                cache_key = f"/api/learning:{str(root)}"
                cached_resp = _get_cached_response(cache_key)
                if cached_resp is not None:
                    self._send_json(200, cached_resp)
                    return

                engine = _get_engine(root)
                pair = _get_gateway_pair(timeout_s=0.3)
                learning_payload = _apply_online_ucb1(engine.get_learning_state(), pair)
                # Cache the response for short TTL
                _set_cached_response(cache_key, learning_payload)
                self._send_json(200, learning_payload)
                return

            if path == "/api/sprint/live":
                self._send_json(200, _sprint_live_snapshot())
                return

            if path == "/api/sprint/schedule":
                self._send_json(200, _schedule_snapshot())
                return

            if path == "/api/git/status":
                self._send_json(200, _read_git_status(root))
                return

            if path == "/api/layers":
                try:
                    layers = profiles.load_layers(profile)
                    self._send_json(
                        200,
                        {
                            "profile": profile,
                            "layers": [l.to_dict() for l in layers],
                            "warnings": validate_layers(layers),
                        },
                    )
                except (KeyError, ValueError) as exc:
                    self._send_json(400, {"ok": False, "error": str(exc)})
                return

            if path == "/api/layers/containerfile":
                try:
                    layers = profiles.load_layers(profile)
                    self._send_json(
                        200,
                        {"ok": True, "profile": profile, "containerfile": render_containerfile(profile, layers)},
                    )
                except (KeyError, ValueError) as exc:
                    self._send_json(400, {"ok": False, "error": str(exc)})
                return

            if path == "/api/research":
                radar = ResearchRadar(root)
                try:
                    layers = profiles.load_layers(profile)
                except (KeyError, ValueError):
                    layers = []
                self._send_json(
                    200,
                    {
                        "meta": radar.get_meta(),
                        "state": radar.list_state(),
                        "layers": [l.to_dict() for l in layers],
                        "packets": radar.list_packets(),
                    },
                )
                return

            if path == "/api/research/scheduler":
                radar = ResearchRadar(root)
                self._send_json(
                    200,
                    {
                        "windows": radar.render_scheduler_script("windows"),
                        "linux": radar.render_scheduler_script("linux"),
                    },
                )
                return

            if path == "/api/models":
                ext = str((qs.get("external") or ["0"])[0]) == "1"
                host_info = detect_host_capabilities()
                self._send_json(
                    200,
                    {
                        "models": models.list_catalog(
                            vram_mb=host_info["vram_mb"],
                            ram_mb=host_info["ram_mb"],
                            external_monitor=ext,
                        ),
                        "recommendations": models.recommend_upgrades(
                            vram_mb=host_info["vram_mb"],
                            ram_mb=host_info["ram_mb"],
                            cpu_threads=host_info["cpu_threads"],
                            external_monitor=ext,
                        ),
                        "auto_download": False,
                    },
                )
                return

            if path == "/api/models/recommendations":
                ext = str((qs.get("external") or ["0"])[0]) == "1"
                host_info = detect_host_capabilities()
                self._send_json(
                    200,
                    {
                        "recommendations": models.recommend_upgrades(
                            vram_mb=host_info["vram_mb"],
                            ram_mb=host_info["ram_mb"],
                            cpu_threads=host_info["cpu_threads"],
                            external_monitor=ext,
                        ),
                        "auto_download": False,
                    },
                )
                return

            if path == "/api/self-upgrade/status":
                self._send_json(200, SelfUpgrader(root).check_studio_status())
                return

            if path == "/api/knowledge":
                self._send_json(200, _collect_knowledge(root, profiles, profile))
                return

            if path == "/api/pipeline":
                self._send_json(200, _build_pipeline_report(root))
                return

            if path == "/api/ci-status":
                self._send_json(200, _fetch_ci_status(root))
                return

            if path == "/api/ci-logs":
                job_id = str((qs.get("job_id") or [""])[0]).strip()
                self._send_json(200, _fetch_ci_logs(root, job_id))
                return

            if path == "/api/projects":
                workspaces = list_workspaces(root)
                self._send_json(200, {"ok": True, "projects": workspaces, "default": DEFAULT_PROJECT_SLUG})
                return

            if path == "/api/doctor":
                pair = _get_gateway_pair(timeout_s=0.3)
                self._send_json(200, _build_doctor_report(root, pair))
                return

            if path == "/api/jobs":
                self._send_json(200, {"jobs": jobs.list_jobs()})
                return

            if path.startswith("/api/jobs/") and path.endswith("/stream"):
                job_id = path.split("/")[3]
                try:
                    stream = jobs.subscribe(job_id)
                except KeyError as exc:
                    self._send_json(404, {"ok": False, "error": str(exc)})
                    return
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "keep-alive")
                self.end_headers()
                try:
                    for line in stream:
                        payload = f"data: {line}\n\n".encode("utf-8")
                        self.wfile.write(payload)
                        self.wfile.flush()
                    summary = json.dumps(jobs.get_job(job_id).to_summary())
                    self.wfile.write(f"event: done\ndata: {summary}\n\n".encode("utf-8"))
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, OSError):
                    pass
                return

            self._send_json(404, {"ok": False, "error": "not found"})

        def do_POST(self) -> None:  # noqa: N802
            if not self._guard_origin():
                return
            try:
                body = self._read_json()
            except json.JSONDecodeError:
                self._send_json(400, {"ok": False, "error": "invalid json"})
                return

            path = urlparse(self.path).path
            engine = _get_engine(root)
            try:
                if path == "/api/ci-trigger":
                    self._send_json(200, _trigger_ci_build(root))
                    return

                if path == "/api/ci-diagnose":
                    job_id = str(body.get("job_id", "")).strip()
                    logs = _fetch_ci_logs(root, job_id, tail=60)
                    if not logs.get("ok"):
                        self._send_json(200, {"ok": False, "error": logs.get("error", "logs unavailable")})
                        return
                    cfg = self._current_settings()
                    gw = LocalGatewayBackend(endpoint=cfg["endpoint"], model=cfg["model"])
                    healthy, detail = gw.health_check()
                    if not healthy:
                        self._send_json(
                            200,
                            {
                                "ok": False,
                                "error": f"Local AI is offline ({detail}). Start your local model server to diagnose for 0 cloud tokens.",
                            },
                        )
                        return
                    snippet = "\n".join(logs.get("lines") or [])
                    prompt = (
                        "Analyze this GitHub Actions bootc build log tail and reply in 3 concise bullets:\n"
                        "1) Root cause\n2) Exact file/line or package involved\n3) Minimal fix\n\n"
                        f"```text\n{snippet}\n```"
                    )
                    result = gw.generate(prompt)
                    if not result.ok:
                        self._send_json(200, {"ok": False, "error": result.error or "Local AI diagnosis failed"})
                        return
                    self._send_json(
                        200,
                        {"ok": True, "model": result.model, "diagnosis": result.content.strip()},
                    )
                    return

                if path == "/api/discover":
                    query = str(body.get("query", "")).strip()
                    source = str(body.get("source", "github")).strip().lower()
                    use_ai = bool(body.get("use_ai", False))
                    disc = RepoDiscovery()
                    items = (
                        disc.search_crates(query)
                        if source == "crates"
                        else disc.search_github(query)
                    )
                    rec = None
                    if use_ai and items:
                        cfg = self._current_settings()
                        gw = LocalGatewayBackend(endpoint=cfg["endpoint"], model=cfg["model"])
                        rec = disc.recommend_with_local_ai(query, items, gw)
                    self._send_json(200, {"ok": True, "source": source, "items": items, "recommendation": rec})
                    return

                if path == "/api/layers/upgrade-pin":
                    res = SelfUpgrader(root).upgrade_layer_pin(
                        profile=str(body.get("profile", "default")),
                        layer_id=str(body.get("layer_id", "")),
                        new_ref=str(body.get("new_ref", "")),
                    )
                    self._send_json(200, res)
                    return

                if path == "/api/research/smart-refresh":
                    profile = str(body.get("profile", "default"))
                    layers = profiles.load_layers(profile)
                    radar = ResearchRadar(root)
                    scanned = radar.scan_layers(layers)
                    distilled: list[dict[str, Any]] = []
                    cfg = self._current_settings()
                    gw = LocalGatewayBackend(endpoint=cfg["endpoint"], model=cfg["model"])
                    healthy, _ = gw.health_check()
                    if healthy:
                        by_id = {l.id: l for l in layers}
                        st_map = {s["layer_id"]: s for s in radar.list_state()}
                        updates = [r for r in scanned if r.get("status") == "UPDATE_AVAILABLE"][:2]
                        for u in updates:
                            lid = u["layer_id"]
                            if lid in by_id:
                                d = radar.distill_update(
                                    by_id[lid],
                                    latest_ref=u.get("latest_ref", ""),
                                    release_notes=st_map.get(lid, {}).get("latest_notes", ""),
                                    backend=gw,
                                )
                                distilled.append({"layer_id": lid, **d})
                    self._send_json(
                        200,
                        {"ok": True, "scanned": len(scanned), "distilled": distilled, "results": scanned},
                    )
                    return

                if path == "/api/self-upgrade/apply":
                    self._send_json(200, SelfUpgrader(root).apply_studio_upgrade(run_ci=True))
                    return

                if path == "/api/settings":
                    new_ep = str(body.get("endpoint", "")).strip()
                    new_model = str(body.get("model", "")).strip()
                    new_cpu_ep = str(body.get("cpu_endpoint", "")).strip()
                    new_cpu_model = str(body.get("cpu_model", "")).strip()

                    if new_ep and "://" not in new_ep:
                        new_ep = "http://" + new_ep
                    if new_ep:
                        validate_endpoint(new_ep)

                    if new_cpu_ep and "://" not in new_cpu_ep:
                        new_cpu_ep = "http://" + new_cpu_ep
                    if new_cpu_ep:
                        validate_endpoint(new_cpu_ep)

                    with settings_lock:
                        if new_ep:
                            state["endpoint"] = new_ep
                        if new_model:
                            state["model"] = new_model
                        if new_cpu_ep:
                            state["cpu_endpoint"] = new_cpu_ep
                        if new_cpu_model:
                            state["cpu_model"] = new_cpu_model
                        cfg = dict(state)

                    _save_settings(
                        settings_path,
                        cfg["endpoint"],
                        cfg["model"],
                        cpu_endpoint=cfg["cpu_endpoint"],
                        cpu_model=cfg["cpu_model"],
                    )
                    _invalidate_health_cache()
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "endpoint": cfg["endpoint"],
                            "model": cfg["model"],
                            "cpu_endpoint": cfg["cpu_endpoint"],
                            "cpu_model": cfg["cpu_model"],
                        },
                    )
                    return

                if path == "/api/settings/autodetect":
                    det_ep, det_model = _autodetect_local_llm()
                    det_cpu_ep, det_cpu_model = _autodetect_cpu_llm()
                    with settings_lock:
                        state["endpoint"] = det_ep
                        state["model"] = det_model
                        state["cpu_endpoint"] = det_cpu_ep
                        state["cpu_model"] = det_cpu_model
                    _save_settings(
                        settings_path,
                        det_ep,
                        det_model,
                        cpu_endpoint=det_cpu_ep,
                        cpu_model=det_cpu_model,
                    )
                    _invalidate_health_cache()
                    pair = _get_gateway_pair(force=True, timeout_s=0.75)
                    gpu_info = pair["gpu"]
                    cpu_info = pair["cpu"]
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "healthy": bool(gpu_info["healthy"]),
                            "detail": str(gpu_info["detail"]),
                            "endpoint": det_ep,
                            "model": det_model,
                            "cpu_endpoint": det_cpu_ep,
                            "cpu_model": det_cpu_model,
                            "cpu_healthy": bool(cpu_info["healthy"]),
                            "cpu_detail": str(cpu_info["detail"]),
                            "models_runtime": pair,
                        },
                    )
                    return

                if path == "/api/profiles":
                    name = str(body.get("name", ""))
                    base = str(body.get("base_profile", "default"))
                    created = profiles.create_profile(name, base_profile=base)
                    self._send_json(200, {"ok": True, "profile": created.name})
                    return

                if path == "/api/layers/toggle":
                    profile = str(body.get("profile", "default"))
                    lid = str(body.get("layer_id", ""))
                    if "ref" in body:
                        layers = profiles.update_ref(profile, lid, str(body["ref"]))
                    else:
                        layers = profiles.toggle_layer(profile, lid, bool(body.get("enabled", True)))
                    self._send_json(
                        200,
                        {"ok": True, "layers": [l.to_dict() for l in layers], "warnings": validate_layers(layers)},
                    )
                    _invalidate_cache(root)
                    return

                if path == "/api/layers/add":
                    profile = str(body.get("profile", "default"))
                    spec = LayerSpec.from_dict(body)
                    layers = profiles.add_layer(profile, spec)
                    self._send_json(
                        200,
                        {"ok": True, "layers": [l.to_dict() for l in layers], "warnings": validate_layers(layers)},
                    )
                    _invalidate_cache(root)
                    return

                if path == "/api/research/scan":
                    profile = str(body.get("profile", "default"))
                    radar = ResearchRadar(root)
                    scanned = radar.scan_layers(profiles.load_layers(profile))
                    self._send_json(200, {"ok": True, "results": scanned})
                    return

                if path == "/api/research/distill":
                    profile = str(body.get("profile", "default"))
                    lid = str(body.get("layer_id", ""))
                    layers = profiles.load_layers(profile)
                    match = next((l for l in layers if l.id == lid), None)
                    if not match:
                        self._send_json(404, {"ok": False, "error": f"layer not found: {lid}"})
                        return
                    radar = ResearchRadar(root)
                    st = next((s for s in radar.list_state() if s["layer_id"] == lid), {})
                    cfg = self._current_settings()
                    gw = LocalGatewayBackend(endpoint=cfg["endpoint"], model=cfg["model"])
                    res = radar.distill_update(
                        match,
                        latest_ref=st.get("latest_ref") or match.ref,
                        release_notes=st.get("latest_notes", ""),
                        backend=gw,
                    )
                    self._send_json(200, res)
                    return

                if path == "/api/models/verify":
                    res = models.verify_local_file(
                        str(body.get("filename", "")), str(body.get("sha256", ""))
                    )
                    self._send_json(200, res)
                    return

                if path == "/api/models/download":
                    res = models.download_model(
                        url=str(body.get("url", "")),
                        filename=str(body.get("filename", "")),
                        expected_sha256=str(body.get("sha256", "")),
                    )
                    self._send_json(200, res)
                    return

                if path == "/api/jobs/start":
                    recipe = str(body.get("recipe", ""))
                    profile = str(body.get("profile", "default"))
                    job = jobs.start_job(recipe=recipe, profile=profile)
                    _pulse_event(route="build_job", status="running")
                    self._send_json(200, {"ok": True, "job": job.to_summary()})
                    return

                if path.startswith("/api/jobs/") and path.endswith("/cancel"):
                    job_id = path.split("/")[3]
                    self._send_json(200, jobs.cancel(job_id))
                    return

                if path.startswith("/api/jobs/") and path.endswith("/diagnose"):
                    job_id = path.split("/")[3]
                    cfg = self._current_settings()
                    gw = LocalGatewayBackend(endpoint=cfg["endpoint"], model=cfg["model"])
                    self._send_json(200, jobs.diagnose_failure(job_id, gw))
                    return

                if path == "/api/check-policy":
                    ticket = engine.queue.get(str(body.get("ticket_id", "")))
                    violations = validate_ticket_for_local(ticket.to_dict())
                    est_tok = 0
                    budget_err = ""
                    if not violations:
                        try:
                            est_tok = estimate_tokens(engine.build_prompt(ticket))
                        except ValueError as exc:
                            budget_err = str(exc)
                    self._send_json(
                        200,
                        {
                            "ticket_id": ticket.id,
                            "status": "LOCAL_SAFE" if (not violations and not budget_err) else "ESCALATE_CLOUD",
                            "estimated_prompt_tokens": est_tok,
                            "tier_token_limit": prompt_limit_for_tier(ticket.tier),
                            "violations": violations + ([budget_err] if budget_err else []),
                        },
                    )
                    return

                if path == "/api/learning/plan":
                    ticket_id = str(body.get("ticket_id", "")).strip()
                    if not ticket_id:
                        self._send_json(400, {"ok": False, "error": "missing ticket_id"})
                        return
                    _begin_execution("plan")
                    plan_status = "error"
                    final_route = "plan"
                    try:
                        pair = _get_gateway_pair(timeout_s=0.3)
                        plan = engine.plan_ticket(
                            ticket_id,
                            gpu_healthy=bool(pair["gpu"]["healthy"]),
                            cpu_healthy=bool(pair["cpu"]["healthy"]),
                        )
                        plan_status = str(plan.get("status", "planned"))
                        final_route = str(plan.get("route_chosen", "plan"))
                        self._send_json(
                            200,
                            {
                                "ok": True,
                                "plan": plan,
                                "learning": engine.get_learning_state(),
                            },
                        )
                    except KeyError as exc:
                        self._send_json(404, {"ok": False, "error": str(exc)})
                    finally:
                        _end_execution(route=final_route, status=plan_status, ticket_id=ticket_id)
                    _invalidate_cache(root)
                    return

                if path == "/api/run":
                    ticket_id = str(body.get("ticket_id", "")).strip()
                    if not ticket_id:
                        self._send_json(400, {"ok": False, "error": "missing ticket_id"})
                        return
                    mode = str(body.get("backend", "auto")).strip().lower()
                    if mode not in ("local", "gpu", "cpu", "auto", "dry-run"):
                        raise ValueError(f"unsupported backend: {mode!r}")

                    cfg = self._current_settings()
                    pair = _get_gateway_pair(timeout_s=0.3)
                    ticket = engine.queue.get(ticket_id)
                    route_stats = engine.ledger.learning_summary().get("route_stats")
                    vram_cap_mb = None
                    host_info = detect_host_capabilities()
                    if host_info:
                        vram_cap_mb = int(host_info.get("vram_mb", 6144)) - 800

                    # Pre-compute optimal route with model assignment
                    route_rec = recommend_route_for_ticket(
                        ticket.to_dict(),
                        gpu_healthy=bool(pair["gpu"]["healthy"]),
                        cpu_healthy=bool(pair["cpu"]["healthy"]),
                        route_stats=route_stats,
                        vram_cap_mb=vram_cap_mb,
                    )
                    active_route = str(route_rec["route"])

                    if mode == "dry-run":
                        dry_mode = str(body.get("dry_mode", "pass")).strip() or "pass"
                        backend: Any = DryRunBackend(simulate_mode=dry_mode)
                        active_route = "dry_run"
                    elif mode in ("local", "gpu", "cpu", "auto") and active_route != "tier3_cloud":
                        # Respect explicit mode selection over tier preferences.
                        # When mode="cpu" or mode="gpu", force that route.
                        # When mode="auto" or "local", use route_rec from policy.
                        if mode == "cpu":
                            active_route = "cpu_router"
                            route_rec["route"] = "cpu_router"
                        elif mode == "gpu":
                            active_route = "gpu_gateway"
                            route_rec["route"] = "gpu_gateway"
                        # mode="auto"/"local": keep route_rec's route

                        # Use per-task model assignment from route_rec.
                        # Prefer explicitly configured endpoints (may point to mock/test servers)
                        # over capability matrix defaults.
                        model_id = str(route_rec.get("model_id", cfg["model"]))
                        role = "cpu" if active_route == "cpu_router" else "gpu"
                        if role == "cpu" and cfg.get("cpu_endpoint"):
                            endpoint = str(cfg["cpu_endpoint"])
                            # Only override model_id if route_rec didn't explicitly select a CPU model
                            if not route_rec.get("model_id") or route_rec["model_id"] == "LFM3-1.7B-Q4_K_M":
                                model_id = str(cfg.get("cpu_model", model_id))
                        else:
                            endpoint = str(cfg["endpoint"])
                            model_id = str(cfg.get("model", model_id))
                        backend = LocalGatewayBackend(
                            endpoint=endpoint,
                            model=model_id,
                            role=role,
                            reasoning_effort="none",
                        )
                    else:
                        # tier3_cloud or no local route available
                        if not route_rec.get("available", True):
                            _pulse_event(
                                route=active_route,
                                status="backend_offline",
                                ticket_id=ticket.id,
                            )
                            self._send_json(
                                200,
                                {
                                    "ticket_id": ticket.id,
                                    "status": "backend_offline",
                                    "reason": route_rec.get("reason", "no local route available"),
                                    "route": active_route,
                                    "route_recommendation": route_rec,
                                    "complexity": route_rec.get("complexity", ""),
                                    "task_type": route_rec.get("task_type", ""),
                                    "estimated_tokens": route_rec.get("estimated_tokens", 0),
                                },
                            )
                            return
                        # Fallback to configured endpoint
                        role = "cpu" if mode == "cpu" else "gpu"
                        backend = LocalGatewayBackend(
                            endpoint=cfg["cpu_endpoint" if role == "cpu" else "endpoint"],
                            model=cfg["cpu_model" if role == "cpu" else "model"],
                            role=role,
                        )

                    _begin_execution(active_route)
                    run_status = "error"
                    final_route = active_route
                    try:
                        res = engine.run_ticket_optimized(
                            ticket_id, route_rec, apply_changes=True, backend=backend
                        )
                        run_status = str(res.get("status", ""))
                        final_route = str(res.get("route", active_route))
                        res["route_recommendation"] = route_rec
                        res["complexity"] = route_rec.get("complexity", "")
                        res["task_type"] = route_rec.get("task_type", "")
                        res["estimated_tokens"] = route_rec.get("estimated_tokens", 0)
                        self._send_json(200, res)
                    finally:
                        _end_execution(route=final_route, status=run_status, ticket_id=ticket_id)
                    _invalidate_cache(root)
                    return

                if path == "/api/reset":
                    t = engine.queue.reset(str(body.get("ticket_id", "")))
                    self._send_json(200, {"ok": True, "ticket_id": t.id, "status": t.status})
                    _invalidate_cache(root)
                    return

                if path == "/api/add":
                    ticket = TaskTicket(
                        id=str(body["id"]).strip(),
                        title=str(body["title"]).strip(),
                        tier=str(body.get("tier", "tier2_builder")).strip(),
                        target_files=[str(body["file"]).strip()],
                        goal=str(body["goal"]).strip(),
                        verify_cmd=str(body["verify"]).strip(),
                    )
                    engine.queue.add(ticket)
                    self._send_json(200, {"ok": True, "ticket_id": ticket.id})
                    _invalidate_cache(root)
                    return

                if path == "/api/projects/select":
                    slug = str(body.get("slug", "")).strip() or DEFAULT_PROJECT_SLUG
                    project = load_project(root, slug)
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "slug": slug,
                            "project": project,
                            "queue_path": f"projects/{slug}/tasks/queue.json",
                        },
                    )
                    return

                if path == "/api/projects/create":
                    slug = str(body.get("slug", "")).strip()
                    name = str(body.get("name", "")).strip() or slug
                    description = str(body.get("description", "")).strip()
                    create_github_remote = bool(body.get("create_github_remote", False))

                    if not slug:
                        self._send_json(
                            400, {"ok": False, "error": "slug is required"}
                        )
                        return

                    # Validate slug format
                    if not re.match(r"^[a-z0-9_-]+$", slug):
                        self._send_json(
                            400,
                            {"ok": False, "error": "slug must contain only lowercase letters, digits, hyphens, and underscores"},
                        )
                        return

                    manifest = {
                        "schema_version": "1.0",
                        "name": name,
                        "slug": slug,
                        "description": description,
                        "created_at": time.time(),
                    }
                    manifest_path = write_project_manifest(root, slug, manifest)

                    # Scaffold starter files
                    project_dir = root / PROJECTS_DIR / slug
                    (project_dir / "tasks").mkdir(parents=True, exist_ok=True)
                    queue_path = project_dir / "tasks" / "queue.json"
                    if not queue_path.exists():
                        queue_path.write_text(
                            json.dumps(
                                {"schema_version": "1.0", "tickets": []},
                                indent=2,
                            )
                            + "\n",
                            encoding="utf-8",
                            newline="\n",
                        )

                    agents_md = project_dir / "AGENTS.md"
                    if not agents_md.exists():
                        agents_md.write_text(
                            f"# {name}\n\n{description}\n\nProject slug: `{slug}`\n",
                            encoding="utf-8",
                            newline="\n",
                        )

                    llms_txt = project_dir / "llms.txt"
                    if not llms_txt.exists():
                        llms_txt.write_text(
                            f"# {name} — Agent-Readable Index\n\nPROJECT: {name}\nSLUG: {slug}\n",
                            encoding="utf-8",
                            newline="\n",
                        )

                    result = {
                        "ok": True,
                        "slug": slug,
                        "name": name,
                        "manifest": str(manifest_path.relative_to(root)),
                        "queue": str(queue_path.relative_to(root)),
                        "project_dir": str(project_dir.relative_to(root)),
                    }

                    if create_github_remote:
                        # Optional: wire up a GitHub remote (best-effort, offline-safe)
                        result["github_remote"] = None
                        result["github_remote_note"] = (
                            "GitHub remote creation requires gh CLI auth. "
                            "Run: gh auth login && gh repo create BusinessBrokerage/ai-os-next"
                        )

                    self._send_json(200, result)
                    _invalidate_cache(root)
                    return

                if path == "/api/workstation/reports":
                    self._send_json(200, _run_workstation_reports(root))
                    return

                if path == "/api/sprint/create":
                    preset = str(body.get("preset", "custom")).strip().lower()
                    created: list[dict[str, Any]] = []
                    reused: list[dict[str, Any]] = []
                    already_done = False
                    detail_msg = ""
                    if preset in _SPRINT_PRESETS:
                        is_build_backlog = preset == "phase3-build"
                        batch_cap = 3 if is_build_backlog else len(_SPRINT_PRESETS[preset])
                        for item in _SPRINT_PRESETS[preset]:
                            if len(created) + len(reused) >= batch_cap:
                                break
                            existing_tickets = engine.queue.list_tickets()
                            dup = next(
                                (
                                    t
                                    for t in existing_tickets
                                    if t.status == "pending"
                                    and t.title == item["title"]
                                    and t.target_files == [item["file"]]
                                ),
                                None,
                            )
                            if dup is not None:
                                reused.append(dup.to_dict())
                                continue
                            if is_build_backlog:
                                done_match = any(
                                    t.status == "passed"
                                    and t.title == item["title"]
                                    and t.target_files == [item["file"]]
                                    for t in existing_tickets
                                )
                                if done_match or (root / item["file"]).exists():
                                    continue
                            tid = _next_ticket_id(existing_tickets)
                            ticket = TaskTicket(
                                id=tid,
                                title=item["title"],
                                tier=item["tier"],
                                target_files=[item["file"]],
                                goal=item["goal"],
                                verify_cmd=item["verify"],
                            )
                            engine.queue.add(ticket)
                            created.append(ticket.to_dict())
                        if is_build_backlog and not created and not reused:
                            already_done = True
                            detail_msg = "All built-in OS backlog tasks are already done — click + Custom Task or run a free check!"
                    elif preset == "custom":
                        title = str(body.get("title", "")).strip()
                        rel_file = str(body.get("file", "")).strip()
                        goal = str(body.get("goal", "")).strip()
                        if not title or not rel_file or not goal:
                            self._send_json(
                                400,
                                {"ok": False, "error": "title, file, and goal are required"},
                            )
                            return
                        tier = str(body.get("tier", "tier2_builder")).strip() or "tier2_builder"
                        verify = str(body.get("verify", "")).strip()
                        if not verify:
                            if rel_file.endswith(".rs"):
                                verify = "cargo test --workspace"
                            elif rel_file.endswith(".py"):
                                verify = "python -m unittest discover -s tools/ai_forge/tests"
                            else:
                                verify = "python -c \"import pathlib; assert pathlib.Path('" + rel_file.replace("\\", "/") + "').exists()\""
                        existing_tickets = engine.queue.list_tickets()
                        dup = next(
                            (
                                t
                                for t in existing_tickets
                                if t.status == "pending"
                                and t.title == title
                                and t.target_files == [rel_file]
                            ),
                            None,
                        )
                        if dup is not None:
                            reused.append(dup.to_dict())
                        else:
                            tid = _next_ticket_id(existing_tickets)
                            ticket = TaskTicket(
                                id=tid,
                                title=title,
                                tier=tier,
                                target_files=[rel_file],
                                goal=goal,
                                verify_cmd=verify,
                            )
                            engine.queue.add(ticket)
                            created.append(ticket.to_dict())
                    else:
                        self._send_json(400, {"ok": False, "error": f"unknown sprint preset: {preset!r}"})
                        return
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "preset": preset,
                            "created": created,
                            "reused": reused,
                            "already_done": already_done,
                            "detail": detail_msg,
                            "queue": [t.to_dict() for t in engine.queue.list_tickets()],
                        },
                    )
                    return

                if path == "/api/sprint/auto-generate":
                    raw_limit = body.get("limit", 3)
                    try:
                        limit = max(1, min(5, int(raw_limit)))
                    except (TypeError, ValueError):
                        limit = 3
                    self._send_json(200, _generate_auto_sprint(engine, limit=limit))
                    return

                if path == "/api/sprint/schedule":
                    with schedule_lock:
                        sched = _load_schedule()
                        if "enabled" in body:
                            sched["enabled"] = bool(body["enabled"])
                        if "interval_min" in body:
                            try:
                                sched["interval_min"] = max(15, min(1440, int(body["interval_min"])))
                            except (TypeError, ValueError):
                                pass
                        if "auto_pr" in body:
                            sched["auto_pr"] = bool(body["auto_pr"])
                        if "backend" in body:
                            b = str(body["backend"]).strip().lower()
                            if b in ("auto", "gpu", "cpu", "dry-run"):
                                sched["backend"] = b
                        if body.get("reset_timer"):
                            sched["last_run_at"] = 0.0
                        _save_schedule(sched)
                    self._send_json(200, {"ok": True, **_schedule_snapshot()})
                    return

                if path == "/api/sprint/autopilot":
                    raw_limit = body.get("limit", 3)
                    try:
                        limit = max(1, min(5, int(raw_limit)))
                    except (TypeError, ValueError):
                        limit = 3
                    mode = str(body.get("backend", "auto")).strip().lower()
                    if mode not in ("local", "gpu", "cpu", "auto", "dry-run"):
                        raise ValueError(f"unsupported backend: {mode!r}")
                    dry_mode = str(body.get("dry_mode", "pass")).strip() or "pass"
                    auto_pr = bool(body.get("auto_pr", False))
                    skip_ci = bool(body.get("skip_ci", False))
                    run_async = bool(body.get("async", True))
                    if run_async and _sprint_live_snapshot().get("running"):
                        self._send_json(
                            200,
                            {
                                "ok": True,
                                "already_running": True,
                                "live": _sprint_live_snapshot(),
                            },
                        )
                        return
                    cfg = self._current_settings()
                    if run_async:
                        _sprint_set(
                            running=True,
                            started_at=time.time(),
                            elapsed_s=0.0,
                            stage="scout",
                            summary="Auto-Pilot starting…",
                        )
                        t = threading.Thread(
                            target=_run_sprint_autopilot,
                            args=(mode, dry_mode, limit, auto_pr, skip_ci, cfg),
                            daemon=True,
                        )
                        t.start()
                        self._send_json(
                            200,
                            {
                                "ok": True,
                                "started": True,
                                "pipeline": ["scout", "builder", "supervisor", "pr", "escalation"],
                                "live": _sprint_live_snapshot(),
                            },
                        )
                        return
                    ap_res = _run_sprint_autopilot(mode, dry_mode, limit, auto_pr, skip_ci, cfg)
                    self._send_json(200, ap_res)
                    return

                if path == "/api/sprint/retry-failed":
                    reset_ids: list[str] = []
                    for t in list(engine.queue.list_tickets()):
                        if t.status in ("failed", "escalated"):
                            engine.queue.reset(t.id)
                            reset_ids.append(t.id)
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "reset_ids": reset_ids,
                            "queue": [t.to_dict() for t in engine.queue.list_tickets()],
                        },
                    )
                    return

                if path == "/api/sprint/run":
                    raw_limit = body.get("limit", 3)
                    try:
                        limit = max(1, min(5, int(raw_limit)))
                    except (TypeError, ValueError):
                        limit = 3
                    mode = str(body.get("backend", "auto")).strip().lower()
                    if mode not in ("local", "gpu", "cpu", "auto", "dry-run"):
                        raise ValueError(f"unsupported backend: {mode!r}")
                    dry_mode = str(body.get("dry_mode", "pass")).strip() or "pass"
                    run_async = bool(body.get("async", False))

                    if run_async and _sprint_live_snapshot().get("running"):
                        self._send_json(
                            200,
                            {
                                "ok": True,
                                "already_running": True,
                                "live": _sprint_live_snapshot(),
                            },
                        )
                        return

                    pending = engine.queue.next_local_pending(limit)
                    if not pending:
                        pair = _get_gateway_pair(timeout_s=0.3)
                        self._send_json(
                            200,
                            {
                                "ok": True,
                                "results": [],
                                "pipeline": list(_SPRINT_PIPELINE),
                                "detail": "no pending local tickets",
                                "live": _sprint_live_snapshot(),
                                "learning": _apply_online_ucb1(engine.get_learning_state(), pair),
                            },
                        )
                        return

                    cfg = self._current_settings()
                    if run_async:
                        _sprint_set(
                            running=True,
                            started_at=time.time(),
                            elapsed_s=0.0,
                            stage="scout",
                            completed_count=0,
                            total_count=len(pending),
                            passed_count=0,
                            failed_count=0,
                            tokens_saved_run=0,
                            summary=f"Queued {len(pending)} task{'s' if len(pending) != 1 else ''}…",
                        )
                        t = threading.Thread(
                            target=_execute_sprint_batch,
                            args=(pending, mode, dry_mode, cfg),
                            daemon=True,
                        )
                        t.start()
                        self._send_json(
                            200,
                            {
                                "ok": True,
                                "started": True,
                                "pipeline": list(_SPRINT_PIPELINE),
                                "live": _sprint_live_snapshot(),
                            },
                        )
                        return

                    results, learning_after = _execute_sprint_batch(pending, mode, dry_mode, cfg)
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "results": results,
                            "pipeline": list(_SPRINT_PIPELINE),
                            "live": _sprint_live_snapshot(),
                            "learning": learning_after,
                        },
                    )
                    return

                if path == "/api/git/pr":
                    gs = _read_git_status(root)
                    draft = bool(body.get("draft", True))
                    dry_run = bool(body.get("dry_run", False))
                    current_branch = str(gs.get("branch", "unknown"))
                    target_branch = (
                        f"sprint/{datetime.now().strftime('%Y%m%d-%H%M%S')}"
                        if current_branch in ("master", "main")
                        else current_branch
                    )
                    default_title = f"feat(ai-os): sprint update ({target_branch})"
                    title = str(body.get("title", "")).strip() or default_title
                    recent_lines = "\n".join(f"- {c}" for c in gs.get("recent_commits", []))
                    default_body = (
                        "Automated draft PR created from AI-OS Studio.\n\n"
                        f"### Recent Commits\n{recent_lines or '- (none)'}\n"
                    )
                    pr_body = str(body.get("body", "")).strip() or default_body
                    draft_flag = ["--draft"] if draft else []
                    planned_cmds: list[str] = []
                    if target_branch != current_branch:
                        planned_cmds.append(f"git checkout -b {target_branch}")
                    planned_cmds.append(f"git push -u origin {target_branch}")
                    planned_cmds.append(
                        "gh pr create "
                        + " ".join(draft_flag)
                        + f" --title \"{title}\" --body \"...\""
                    )
                    if dry_run:
                        self._send_json(
                            200,
                            {
                                "ok": True,
                                "dry_run": True,
                                "branch": target_branch,
                                "current_branch": current_branch,
                                "ahead": gs.get("ahead", 0),
                                "draft": draft,
                                "title": title,
                                "commands": planned_cmds,
                                "url": "",
                                "detail": "dry-run preview (no git or network changes made)",
                            },
                        )
                        return

                    gh_bin = _find_gh_bin()
                    if not gh_bin:
                        self._send_json(
                            400,
                            {
                                "ok": False,
                                "dry_run": False,
                                "branch": target_branch,
                                "url": "",
                                "detail": "gh CLI not found in PATH or GitHub plugin",
                            },
                        )
                        return

                    if target_branch != current_branch:
                        co = subprocess.run(
                            ["git", "checkout", "-b", target_branch],
                            cwd=root,
                            capture_output=True,
                            text=True,
                            timeout=15,
                            check=False,
                        )
                        if co.returncode != 0:
                            self._send_json(
                                400,
                                {
                                    "ok": False,
                                    "dry_run": False,
                                    "branch": target_branch,
                                    "url": "",
                                    "detail": (co.stderr or co.stdout).strip(),
                                },
                            )
                            return

                    push = subprocess.run(
                        ["git", "push", "-u", "origin", target_branch],
                        cwd=root,
                        capture_output=True,
                        text=True,
                        timeout=60,
                        check=False,
                    )
                    if push.returncode != 0:
                        self._send_json(
                            400,
                            {
                                "ok": False,
                                "dry_run": False,
                                "branch": target_branch,
                                "url": "",
                                "detail": (push.stderr or push.stdout).strip(),
                            },
                        )
                        return

                    pr_cmd = [
                        gh_bin,
                        "pr",
                        "create",
                        *draft_flag,
                        "--title",
                        title,
                        "--body",
                        pr_body,
                    ]
                    pr_proc = subprocess.run(
                        pr_cmd,
                        cwd=root,
                        capture_output=True,
                        text=True,
                        timeout=60,
                        check=False,
                    )
                    out = (pr_proc.stdout or "").strip()
                    err = (pr_proc.stderr or "").strip()
                    url = next((ln.strip() for ln in out.splitlines() if ln.strip().startswith("https://")), "")
                    self._send_json(
                        200 if pr_proc.returncode == 0 else 400,
                        {
                            "ok": pr_proc.returncode == 0,
                            "dry_run": False,
                            "branch": target_branch,
                            "draft": draft,
                            "title": title,
                            "url": url,
                            "detail": out or err,
                        },
                    )
                    return

                if path == "/api/local-ci":
                    proc = _run_local_ci_cmd()
                    self._send_json(
                        200,
                        {
                            "ok": proc.returncode == 0,
                            "exit_code": proc.returncode,
                            "output": (proc.stdout + "\n" + proc.stderr).strip(),
                        },
                    )
                    return

                if path == "/api/github/trigger":
                    """Trigger a GitHub Actions workflow_dispatch."""
                    workflow_id = str(body.get("workflow_id", "ci-candidate.yml"))
                    ref = str(body.get("ref", "sprint/20261224-030012"))
                    inputs = body.get("inputs", {}) or {}
                    gh_bin = _find_gh_bin()
                    if not gh_bin:
                        self._send_json(
                            400,
                            {"ok": False, "error": "gh CLI not available"},
                        )
                        return
                    try:
                        res = subprocess.run(
                            [
                                gh_bin,
                                "workflow",
                                "run",
                                workflow_id,
                                "--repo",
                                "BusinessBrokerage/ai-os",
                                "--ref",
                                ref,
                                "--field",
                                "ref=" + ref,
                            ]
                            + sum(
                                [
                                    ["--field", f"{k}={v}"]
                                    for k, v in inputs.items()
                                ],
                                [],
                            ),
                            capture_output=True,
                            text=True,
                            encoding="utf-8",
                            errors="replace",
                            timeout=15,
                            check=False,
                        )
                        if res.returncode != 0:
                            self._send_json(
                                400,
                                {
                                    "ok": False,
                                    "error": (res.stderr or res.stdout or "workflow dispatch failed").strip(),
                                },
                            )
                            return
                        out = res.stdout.strip()
                        self._send_json(
                            200,
                            {
                                "ok": True,
                                "workflow": workflow_id,
                                "ref": ref,
                                "detail": out or "workflow dispatched",
                            },
                        )
                    except (subprocess.TimeoutExpired, OSError) as exc:
                        self._send_json(
                            400,
                            {"ok": False, "error": str(exc)},
                        )
                    return

                if path == "/api/github/runs":
                    """List recent GitHub Actions workflow runs."""
                    gh_bin = _find_gh_bin()
                    if not gh_bin:
                        self._send_json(
                            400,
                            {"ok": False, "error": "gh CLI not available"},
                        )
                        return
                    try:
                        res = subprocess.run(
                            [
                                gh_bin,
                                "run",
                                "list",
                                "--repo",
                                "BusinessBrokerage/ai-os",
                                "--limit",
                                "10",
                                "--json",
                                "status,conclusion,workflow_name,head_branch,head_sha,created_at,url",
                            ],
                            capture_output=True,
                            text=True,
                            encoding="utf-8",
                            errors="replace",
                            timeout=15,
                            check=False,
                        )
                        if res.returncode != 0:
                            self._send_json(
                                400,
                                {"ok": False, "error": (res.stderr or res.stdout).strip()},
                            )
                            return
                        try:
                            runs = json.loads(res.stdout or "[]")
                        except json.JSONDecodeError:
                            runs = []
                        self._send_json(200, {"ok": True, "runs": runs})
                    except (subprocess.TimeoutExpired, OSError) as exc:
                        self._send_json(
                            400,
                            {"ok": False, "error": str(exc)},
                        )
                    return

                if path == "/api/github/ready":
                    """List tickets that are ready for GitHub (passed local checks, not yet pushed)."""
                    cache_key = f"/api/github/ready:{root}"
                    cached = _get_cached_response(cache_key)
                    if cached is not None:
                        self._send_json(200, cached)
                        return
                    engine = _get_engine(root)
                    tickets = [t.to_dict() for t in engine.queue.list_tickets()]
                    ready = []
                    for t in tickets:
                        status = t.get("status", "")
                        tier = t.get("tier", "")
                        target = (t.get("target_files") or [""])[0] if t.get("target_files") else ""
                        # Ready if: passed local (status=passed) OR tier0_audit passed OR
                        # tier2_builder passed but not yet reflected in CI
                        if status == "passed":
                            ready.append(
                                {
                                    "id": t.get("id", ""),
                                    "title": t.get("title", ""),
                                    "tier": tier,
                                    "target_file": target,
                                    "status": "ready_for_github",
                                    "reason": "passed local verification - ready for GitHub Actions",
                                }
                            )
                        elif status == "failed" and tier == "tier3_cloud":
                            ready.append(
                                {
                                    "id": t.get("id", ""),
                                    "title": t.get("title", ""),
                                    "tier": tier,
                                    "target_file": target,
                                    "status": "needs_cloud_ci",
                                    "reason": "tier3_cloud - requires GitHub Actions runner",
                                }
                            )
                        elif status == "escalated":
                            ready.append(
                                {
                                    "id": t.get("id", ""),
                                    "title": t.get("title", ""),
                                    "tier": tier,
                                    "target_file": target,
                                    "status": "blocked_human_review",
                                    "reason": "escalated - requires independent human review",
                                }
                            )
                    payload = {
                        "ready": ready,
                        "ready_count": len(ready),
                        "ready_for_github_count": sum(1 for r in ready if r["status"] == "ready_for_github"),
                    }
                    _set_cached_response(cache_key, payload)
                    self._send_json(200, payload)
                    return

                self._send_json(404, {"ok": False, "error": "not found"})
            except (KeyError, ValueError, RuntimeError) as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})

    class _StudioServer(ThreadingHTTPServer):
        def server_close(self) -> None:
            sched_stop.set()
            super().server_close()

    return _StudioServer((host, port), StudioHandler)


def serve_forever(
    repo_root: pathlib.Path,
    port: int = 8795,
    open_browser: bool = False,
    endpoint: str = "",
    model: str = "",
) -> int:
    server = create_server(repo_root, "127.0.0.1", port, endpoint=endpoint, model=model)
    url = f"http://127.0.0.1:{server.server_address[1]}"
    print(f"AI-OS Studio running at {url}")
    if open_browser:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
    return 0
