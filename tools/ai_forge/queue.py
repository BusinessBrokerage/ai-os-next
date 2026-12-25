"""Atomic JSON task queue storage for ai-forge tickets."""

from __future__ import annotations

import json
import pathlib
from dataclasses import asdict, dataclass, field
from typing import Any

from .policy import MAX_LOCAL_ATTEMPTS

DEFAULT_PROJECT_SLUG = "default"


@dataclass
class TaskTicket:
    id: str
    title: str
    tier: str
    target_files: list[str]
    goal: str
    constraints: list[str] = field(default_factory=list)
    verify_cmd: str = ""
    status: str = "pending"  # pending | passed | failed | escalated
    attempts: int = 0
    max_attempts: int = MAX_LOCAL_ATTEMPTS
    last_error: str = ""
    # Smart routing metadata
    complexity: str = ""            # simple | moderate | complex | critical
    task_type: str = ""             # coding | audit | analysis | config | build
    model_preference: str = ""      # preferred model_id or route
    vram_req_mb: int = 0            # VRAM requirement hint
    estimated_tokens: int = 0       # pre-computed token estimate
    route_hint: str = ""            # gpu_gateway | cpu_router | tier0_local | tier3_cloud

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> TaskTicket:
        return cls(
            id=str(data["id"]),
            title=str(data["title"]),
            tier=str(data.get("tier", "tier2_builder")),
            target_files=[str(p) for p in data.get("target_files", [])],
            goal=str(data.get("goal", "")),
            constraints=[str(c) for c in data.get("constraints", [])],
            verify_cmd=str(data.get("verify_cmd", "")),
            status=str(data.get("status", "pending")),
            attempts=int(data.get("attempts", 0)),
            max_attempts=int(data.get("max_attempts", MAX_LOCAL_ATTEMPTS)),
            last_error=str(data.get("last_error", "")),
            complexity=str(data.get("complexity", "")),
            task_type=str(data.get("task_type", "")),
            model_preference=str(data.get("model_preference", "")),
            vram_req_mb=int(data.get("vram_req_mb", 0)),
            estimated_tokens=int(data.get("estimated_tokens", 0)),
            route_hint=str(data.get("route_hint", "")),
        )


class TaskQueue:
    def __init__(self, path: pathlib.Path) -> None:
        self.path = path
        self.schema_version = "1.0"
        self.tickets: list[TaskTicket] = []
        if self.path.exists():
            self.load()

    @classmethod
    def for_project(
        cls, repo_root: pathlib.Path, slug: str = DEFAULT_PROJECT_SLUG
    ) -> "TaskQueue":
        """Create a TaskQueue scoped to a project slug.

        Uses ``projects/<slug>/tasks/queue.json`` when present, falling back to
        the legacy ``tasks/queue.json`` at the repo root for backward
        compatibility (all existing unit tests use the legacy path).
        """
        root = repo_root.resolve()
        project_queue = root / "projects" / slug / "tasks" / "queue.json"
        legacy_queue = root / "tasks" / "queue.json"
        path = project_queue if project_queue.exists() else legacy_queue
        return cls(path)

    def load(self) -> None:
        raw = json.loads(self.path.read_text(encoding="utf-8"))
        self.schema_version = str(raw.get("schema_version", "1.0"))
        self.tickets = [TaskTicket.from_dict(item) for item in raw.get("tickets", [])]

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "schema_version": self.schema_version,
            "tickets": [t.to_dict() for t in self.tickets],
        }
        tmp = self.path.with_suffix(self.path.suffix + ".tmp")
        tmp.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        tmp.replace(self.path)

    def list_tickets(self) -> list[TaskTicket]:
        return list(self.tickets)

    def get(self, ticket_id: str) -> TaskTicket:
        for t in self.tickets:
            if t.id == ticket_id:
                return t
        raise KeyError(f"ticket not found: {ticket_id}")

    def add(self, ticket: TaskTicket) -> None:
        if any(t.id == ticket.id for t in self.tickets):
            raise ValueError(f"duplicate ticket id: {ticket.id}")
        self.tickets.append(ticket)
        self.save()

    def update(self, ticket: TaskTicket) -> None:
        for idx, existing in enumerate(self.tickets):
            if existing.id == ticket.id:
                self.tickets[idx] = ticket
                self.save()
                return
        raise KeyError(f"ticket not found: {ticket.id}")

    def reset(self, ticket_id: str) -> TaskTicket:
        ticket = self.get(ticket_id)
        ticket.status = "pending"
        ticket.attempts = 0
        ticket.last_error = ""
        self.save()
        return ticket

    def next_local_pending(self, limit: int) -> list[TaskTicket]:
        return [
            t
            for t in self.tickets
            if t.status == "pending" and t.tier in ("tier0_audit", "tier1_scout", "tier2_builder")
        ][:limit]
