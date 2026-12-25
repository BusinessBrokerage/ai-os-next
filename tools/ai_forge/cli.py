"""Command-line interface for ai-forge."""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import sys
import time

from .backends import DryRunBackend, LocalGatewayBackend, probe_gateway_pair
from .engine import ForgeEngine
from .policy import (
    CPU_DEFAULT_ENDPOINT,
    GPU_DEFAULT_ENDPOINT,
    MAX_BATCH_SIZE,
    estimate_tokens,
    prompt_limit_for_tier,
    recommend_route_for_ticket,
    validate_endpoint,
    validate_ticket_for_local,
)
from .queue import TaskTicket

DEFAULT_GPU_MODEL = "qwen3.5-4b-mtp@q4_k_m"
DEFAULT_CPU_MODEL = "LFM3-1.7B-Q4_K_M"


def _load_saved_settings(repo_root: pathlib.Path) -> dict[str, str]:
    settings_path = repo_root / "tools" / "ai_forge" / "state" / "settings.json"
    if not settings_path.exists():
        return {}
    try:
        raw = json.loads(settings_path.read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def _resolve_gateway_config(
    args: argparse.Namespace, repo_root: pathlib.Path | None = None
) -> tuple[str, str, str, str]:
    root = repo_root or pathlib.Path(__file__).resolve().parents[2]
    saved = _load_saved_settings(root)
    gpu_endpoint = (
        args.endpoint
        or os.environ.get("AI_OS_LLM_ENDPOINT")
        or os.environ.get("AI_FORGE_ENDPOINT")
        or str(saved.get("endpoint") or "")
        or GPU_DEFAULT_ENDPOINT
    )
    gpu_model = (
        args.model
        or os.environ.get("AI_OS_LLM_MODEL")
        or os.environ.get("AI_FORGE_MODEL")
        or str(saved.get("model") or "")
        or DEFAULT_GPU_MODEL
    )
    cpu_endpoint = (
        getattr(args, "cpu_endpoint", "")
        or os.environ.get("AI_OS_CPU_ENDPOINT")
        or str(saved.get("cpu_endpoint") or "")
        or CPU_DEFAULT_ENDPOINT
    )
    cpu_model = (
        getattr(args, "cpu_model", "")
        or os.environ.get("AI_OS_CPU_MODEL")
        or str(saved.get("cpu_model") or "")
        or DEFAULT_CPU_MODEL
    )
    return gpu_endpoint, gpu_model, cpu_endpoint, cpu_model


def _build_backend(args: argparse.Namespace, route_override: str | None = None):
    if args.backend == "dry-run":
        return DryRunBackend(simulate_mode=args.dry_mode)
    gpu_ep, gpu_model, cpu_ep, cpu_model = _resolve_gateway_config(args)
    if route_override is None and getattr(args, "route", "gpu") == "auto":
        pair = probe_gateway_pair(gpu_ep, gpu_model, cpu_ep, cpu_model)
        gpu_healthy = bool(pair["gpu"]["healthy"])
        cpu_healthy = bool(pair["cpu"]["healthy"])
        route_override = "cpu" if (cpu_healthy and not gpu_healthy) else "gpu"
    route = route_override or getattr(args, "route", "gpu")
    if route == "cpu":
        return LocalGatewayBackend(endpoint=cpu_ep, model=cpu_model, role="cpu")
    return LocalGatewayBackend(endpoint=gpu_ep, model=gpu_model, role="gpu")


def main(argv: list[str] | None = None) -> int:
    repo_root = pathlib.Path(__file__).resolve().parents[2]
    parser = argparse.ArgumentParser(
        prog="ai-forge",
        description="Local-first AI task & build orchestration engine for AI-OS",
    )
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("list", help="List queued local/cloud tickets")

    p_add = sub.add_parser("add", help="Add a new ticket to tasks/queue.json")
    p_add.add_argument("--id", required=True)
    p_add.add_argument("--title", required=True)
    p_add.add_argument("--file", required=True, action="append", dest="files")
    p_add.add_argument("--goal", required=True)
    p_add.add_argument("--verify", required=True)
    p_add.add_argument("--tier", default="tier2_builder")
    p_add.add_argument("--constraint", action="append", default=[])

    p_chk = sub.add_parser("check-policy", help="Audit a ticket against local safety/token policy")
    p_chk.add_argument("ticket_id")

    p_run = sub.add_parser("run", help="Run a single ticket sequentially")
    p_run.add_argument("ticket_id")
    p_run.add_argument("--backend", choices=("dry-run", "local"), default="local")
    p_run.add_argument("--route", choices=("auto", "gpu", "cpu"), default="gpu")
    p_run.add_argument(
        "--dry-mode",
        choices=("pass", "fail_verify", "bad_output", "offline"),
        default="pass",
    )
    p_run.add_argument("--endpoint", default="")
    p_run.add_argument("--model", default="")
    p_run.add_argument("--cpu-endpoint", default="")
    p_run.add_argument("--cpu-model", default="")

    p_batch = sub.add_parser("batch", help=f"Run up to {MAX_BATCH_SIZE} pending local tickets")
    p_batch.add_argument("--limit", type=int, default=4)
    p_batch.add_argument("--backend", choices=("dry-run", "local"), default="local")
    p_batch.add_argument("--route", choices=("auto", "gpu", "cpu"), default="gpu")
    p_batch.add_argument(
        "--dry-mode",
        choices=("pass", "fail_verify", "bad_output", "offline"),
        default="pass",
    )
    p_batch.add_argument("--endpoint", default="")
    p_batch.add_argument("--model", default="")
    p_batch.add_argument("--cpu-endpoint", default="")
    p_batch.add_argument("--cpu-model", default="")

    p_rst = sub.add_parser("reset", help="Reset a ticket back to pending")
    p_rst.add_argument("ticket_id")

    sub.add_parser("report", help="Show SQLite run & cloud token-savings report")

    p_supervise = sub.add_parser("supervise", help="Run expert router supervisor on pending tickets")
    p_supervise.add_argument("--limit", type=int, default=3, help="Max tickets to process")
    p_supervise.add_argument("--dry-run", action="store_true", help="Classify only, do not execute")

    p_health = sub.add_parser("health", help="Check local gateway health (/health or /v1/models)")
    p_health.add_argument("--endpoint", default="")
    p_health.add_argument("--model", default="")

    p_serve = sub.add_parser("serve", help="Start offline loopback web control panel")
    p_serve.add_argument("--port", type=int, default=8795)
    p_serve.add_argument("--open", action="store_true", help="Open in default browser")
    p_serve.add_argument("--endpoint", default="")
    p_serve.add_argument("--model", default="")

    p_upgrade = sub.add_parser("upgrade", help="Run upgrade pipeline on pending tickets")
    p_upgrade.add_argument("--ticket-id", help="Specific ticket ID to upgrade")
    p_upgrade.add_argument("--limit", type=int, default=3, help="Max tickets to upgrade")

    p_heal = sub.add_parser("heal", help="Run health heal cycle")
    p_heal.add_argument("--once", action="store_true", help="Run one heal cycle and exit")

    p_research = sub.add_parser("research", help="Research a GitHub project (offline-first, Tier 3 escalation fallback)")
    p_research.add_argument("github_url", help="GitHub repository URL to research")
    p_research.add_argument("--force", action="store_true", help="Force refresh, ignore cache")

    p_guide = sub.add_parser("guide", help="Run guided interactive onboarding tour")

    p_judge = sub.add_parser("judge", help="Judge Expert approval gate (Tier 3 security)")
    p_judge.add_argument("judge_cmd", choices=("status", "evaluate", "strike", "reset"))
    p_judge.add_argument("--ticket-id", default="", help="Ticket ID for evaluation/strike/reset")
    p_judge.add_argument("--intent-verb", default="", help="Intent verb for evaluation")
    p_judge.add_argument("--taint-mask", type=int, default=0, help="Taint mask (0 = clean)")
    p_judge.add_argument("--mutating", action="store_true", help="Intent is mutating")
    p_judge.add_argument("--human-approved", action="store_true", help="Human has approved")
    p_judge.add_argument("--debug", action="store_true", help="Debug: show internal strike state")

    args = parser.parse_args(argv)
    engine = ForgeEngine(repo_root)

    if args.cmd == "list":
        tickets = engine.queue.list_tickets()
        if not tickets:
            print("(queue empty)")
            return 0
        print(f"{'ID':<8} {'TIER':<14} {'STATUS':<10} {'TRIES':<6} {'TARGET':<44} TITLE")
        for t in tickets:
            target = t.target_files[0] if t.target_files else "-"
            print(
                f"{t.id:<8} {t.tier:<14} {t.status:<10} "
                f"{t.attempts}/{t.max_attempts:<4} {target:<44} {t.title}"
            )
        return 0

    if args.cmd == "add":
        ticket = TaskTicket(
            id=args.id,
            title=args.title,
            tier=args.tier,
            target_files=args.files,
            goal=args.goal,
            constraints=args.constraint,
            verify_cmd=args.verify,
        )
        engine.queue.add(ticket)
        print(f"added ticket {ticket.id}")
        return 0

    if args.cmd == "check-policy":
        ticket = engine.queue.get(args.ticket_id)
        violations = validate_ticket_for_local(ticket.to_dict())
        prompt_tokens = 0
        budget_error = ""
        if not violations:
            try:
                prompt = engine.build_prompt(ticket)
                prompt_tokens = estimate_tokens(prompt)
            except ValueError as exc:
                budget_error = str(exc)
        status = "LOCAL_SAFE" if (not violations and not budget_error) else "ESCALATE_CLOUD"
        print(
            json.dumps(
                {
                    "ticket_id": ticket.id,
                    "status": status,
                    "tier": ticket.tier,
                    "estimated_prompt_tokens": prompt_tokens,
                    "tier_token_limit": prompt_limit_for_tier(ticket.tier),
                    "violations": violations + ([budget_error] if budget_error else []),
                },
                indent=2,
            )
        )
        return 0

    if args.cmd == "reset":
        t = engine.queue.reset(args.ticket_id)
        print(f"reset {t.id} -> {t.status} (attempts={t.attempts})")
        return 0

    if args.cmd == "report":
        print(json.dumps(engine.ledger.summary(), indent=2))
        return 0

    if args.cmd == "supervise":
        # Supervisor loop: classify tickets and run via per-task model assignment
        from .policy import score_task_complexity, classify_task_type, recommend_route_for_ticket
        root = pathlib.Path(__file__).resolve().parents[2]
        engine = ForgeEngine(root)
        pair = __import__('__main__').__dict__.get('_get_gateway_pair', lambda: {'gpu': {'healthy': True}, 'cpu': {'healthy': True}})()
        try:
            pair = __import__('__main__').__dict__['_get_gateway_pair'](timeout_s=0.3)
        except NameError:
            pair = {'gpu': {'healthy': True}, 'cpu': {'healthy': True}}
        route_stats = engine.ledger.learning_summary().get("route_stats")
        vram_cap_mb = 5300  # internal VRAM cap per AGENTS.md
        pending = engine.queue.next_local_pending(args.limit if hasattr(args, 'limit') else 3)
        if not pending:
            print("No pending tickets.")
            return 0
        for ticket in pending:
            complexity, est_tokens = score_task_complexity(ticket.to_dict())
            task_type = classify_task_type(ticket.to_dict())
            rec = recommend_route_for_ticket(
                ticket.to_dict(),
                gpu_healthy=bool(pair["gpu"]["healthy"]),
                cpu_healthy=bool(pair["cpu"]["healthy"]),
                route_stats=route_stats,
                vram_cap_mb=vram_cap_mb,
            )
            if not rec.get("available", True):
                print(f"SKIP {ticket.id}: {rec['reason']}")
                continue
            # Attach metadata
            ticket.complexity = complexity
            ticket.task_type = task_type
            ticket.model_preference = rec.get("model_id", "")
            ticket.vram_req_mb = rec.get("vram_mb", 0)
            ticket.estimated_tokens = est_tokens
            ticket.route_hint = rec.get("route", "")
            engine.queue.update(ticket)
            print(f"EXPERT {ticket.id}: {task_type}/{complexity} -> {rec['route']} ({rec['model_id']}, {rec['vram_mb']}MB VRAM)")
            if args.dry_run:
                continue
            from .backends import LocalGatewayBackend
            backend = LocalGatewayBackend(
                endpoint=rec["endpoint"],
                model=rec["model_id"],
                role="cpu" if rec["route"] == "cpu_router" else "gpu",
                reasoning_effort="none",
            )
            res = engine.run_ticket_optimized(ticket.id, rec, apply_changes=True, backend=backend)
            print(f"  RESULT: {res['status']} via {res['route']} ({res.get('cloud_tokens_saved', 0)} tokens saved)")
        return 0

    if args.cmd == "heal":
        from .heal import HealEngine

        heal_engine = HealEngine(repo_root)

        if args.once:
            result = heal_engine.heal_cycle()
            print(json.dumps(result, indent=2))
            return 0

        # Continuous healing loop
        print("Heal watchdog running. Press Ctrl+C to stop.")
        try:
            while True:
                result = heal_engine.heal_cycle()
                if result["actions"]:
                    for action in result["actions"]:
                        print(f"[{result['timestamp']:.0f}] {action['action']}: {action['detail']}")
                time.sleep(10)
        except KeyboardInterrupt:
            print("\nHeal watchdog stopped.")
            return 0

    if args.cmd == "research":
        from .research import cli_research

        return cli_research(args)

    if args.cmd == "guide":
        from .guide import cli_guide

        return cli_guide(args)

    if args.cmd == "judge":
        from .judge import cli_judge

        return cli_judge(args)

    if args.cmd == "health":
        endpoint, model, _, _ = _resolve_gateway_config(args, repo_root)
        try:
            gw = LocalGatewayBackend(endpoint=endpoint, model=model)
        except ValueError as exc:
            print(f"[POLICY ERROR] {exc}", file=sys.stderr)
            return 2
        healthy, detail = gw.health_check()
        print(
            json.dumps(
                {
                    "healthy": healthy,
                    "endpoint": endpoint,
                    "model": model,
                    "detail": detail,
                },
                indent=2,
            )
        )
        return 0 if healthy else 1

    if args.cmd == "serve":
        from .webapp import serve_forever

        return serve_forever(
            repo_root,
            port=args.port,
            open_browser=args.open,
            endpoint=args.endpoint,
            model=args.model,
        )

    if args.cmd == "upgrade":
        from .upgrade import UpgradeEngine

        upgrade_engine = UpgradeEngine(repo_root)

        if args.ticket_id:
            # Run a specific ticket
            result = upgrade_engine.run_upgrade(args.ticket_id)
            print(json.dumps(result, indent=2))
            return 0 if result["status"] == "passed" else 1

        # Run pending tickets up to limit
        pending = engine.queue.next_local_pending(args.limit)
        if not pending:
            print("No pending tickets to upgrade.")
            return 0

        results = []
        for ticket in pending:
            result = upgrade_engine.run_upgrade(ticket.id)
            results.append(result)
            print(
                f"{ticket.id}: {result['status']} via {result.get('route', 'N/A')} "
                f"({result.get('cloud_tokens_saved', 0)} tokens saved)"
            )

        all_passed = all(r["status"] == "passed" for r in results)
        return 0 if all_passed else 1

    if args.cmd == "run":
        try:
            if args.backend == "local" and args.route == "auto":
                gpu_ep, gpu_model, cpu_ep, cpu_model = _resolve_gateway_config(args)
                validate_endpoint(gpu_ep)
                validate_endpoint(cpu_ep)
                pair = probe_gateway_pair(gpu_ep, gpu_model, cpu_ep, cpu_model)
                ticket = engine.queue.get(args.ticket_id)
                rec = recommend_route_for_ticket(
                    ticket.to_dict(),
                    gpu_healthy=bool(pair["gpu"]["healthy"]),
                    cpu_healthy=bool(pair["cpu"]["healthy"]),
                    route_stats=engine.ledger.learning_summary().get("route_stats"),
                )
                chosen = "cpu" if rec["route"] == "cpu_router" else "gpu"
                backend = _build_backend(args, route_override=chosen)
            else:
                backend = _build_backend(args)
        except ValueError as exc:
            print(f"[POLICY ERROR] {exc}", file=sys.stderr)
            return 2
        result = engine.run_ticket(args.ticket_id, backend)
        print(json.dumps(result, indent=2))
        return 0 if result["status"] == "passed" else 1

    if args.cmd == "batch":
        try:
            if args.backend == "local" and args.route == "auto":
                if args.limit < 1 or args.limit > MAX_BATCH_SIZE:
                    raise ValueError(
                        f"batch limit must be between 1 and {MAX_BATCH_SIZE}, got {args.limit}"
                    )
                gpu_ep, gpu_model, cpu_ep, cpu_model = _resolve_gateway_config(args)
                gpu_gw = LocalGatewayBackend(endpoint=gpu_ep, model=gpu_model, role="gpu")
                cpu_gw = LocalGatewayBackend(endpoint=cpu_ep, model=cpu_model, role="cpu")
                pair = probe_gateway_pair(gpu_ep, gpu_model, cpu_ep, cpu_model)
                route_stats = engine.ledger.learning_summary().get("route_stats")
                results = []
                for t in engine.queue.next_local_pending(args.limit):
                    rec = recommend_route_for_ticket(
                        t.to_dict(),
                        gpu_healthy=bool(pair["gpu"]["healthy"]),
                        cpu_healthy=bool(pair["cpu"]["healthy"]),
                        route_stats=route_stats,
                    )
                    selected = cpu_gw if rec["route"] == "cpu_router" else gpu_gw
                    outcome = engine.run_ticket(t.id, selected)
                    results.append(outcome)
                    if outcome.get("status") == "backend_offline":
                        break
            else:
                backend = _build_backend(args)
                results = engine.run_batch(args.limit, backend)
        except ValueError as exc:
            print(f"[POLICY ERROR] {exc}", file=sys.stderr)
            return 2
        print(json.dumps(results, indent=2))
        return 0 if all(r.get("status") == "passed" for r in results) else 1

    return 2
