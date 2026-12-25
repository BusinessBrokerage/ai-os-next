"""libaios — Zero-dependency Python SDK client for the AI-OS v2.4 control plane daemon."""

from __future__ import annotations

import json
import pathlib
import socket
import subprocess
from typing import Any

DEFAULT_SOCKET_PATH = "/run/ai-os/ai-osd.sock"

METHOD_GET_STATUS = "org.aios.Engine.GetStatus"
METHOD_PROBE_HARDWARE = "org.aios.Engine.ProbeHardware"
METHOD_EVALUATE_INTENT = "org.aios.Engine.EvaluateIntent"
METHOD_YIELD_VRAM = "org.aios.Engine.YieldVramForGame"
METHOD_SELECT_INFERENCE_PLAN = "org.aios.Engine.SelectInferencePlan"
METHOD_SYSTEM_STATUS = "org.aios.Engine.SystemStatus"
METHOD_CONTROL_SERVICE = "org.aios.Engine.ControlService"
METHOD_LIST_CONTAINERS = "org.aios.Engine.ListContainers"
METHOD_SCOPED_READ_FILE = "org.aios.Engine.ScopedReadFile"
METHOD_SCOPED_WRITE_FILE = "org.aios.Engine.ScopedWriteFile"
METHOD_UPGRADE_BOOTC = "org.aios.Engine.UpgradeBootc"
METHOD_INSPECT_CONTAINER = "org.aios.Engine.InspectContainer"


class AiosClient:
    """Thin typed client speaking newline-delimited JSON-RPC to `ai-osd`."""

    def __init__(
        self,
        socket_path: str = DEFAULT_SOCKET_PATH,
        timeout_s: float = 5.0,
    ) -> None:
        self.socket_path = socket_path
        self.timeout_s = timeout_s

    def call_unix(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        priority: int = 2,
    ) -> dict[str, Any]:
        """Sends one JSON-RPC request over the Linux UNIX domain socket."""
        if not hasattr(socket, "AF_UNIX"):
            raise RuntimeError("UNIX domain sockets are only supported on Linux/POSIX; use call_stdio() on Windows")
        payload = json.dumps(
            {"method": method, "priority": int(priority), "params": params or {}},
            separators=(",", ":"),
        ) + "\n"
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(self.timeout_s)
            sock.connect(self.socket_path)
            sock.sendall(payload.encode("utf-8"))
            chunks: list[bytes] = []
            while True:
                data = sock.recv(4096)
                if not data:
                    break
                chunks.append(data)
                if b"\n" in data:
                    break
        line = b"".join(chunks).decode("utf-8").splitlines()[0]
        return json.loads(line)

    @staticmethod
    def call_stdio(
        binary_path: str | pathlib.Path,
        method: str,
        params: dict[str, Any] | None = None,
        priority: int = 2,
        timeout_s: float = 10.0,
    ) -> dict[str, Any]:
        """Cross-platform helper invoking `ai-osd --serve-stdio` for one RPC frame."""
        req = json.dumps(
            {"method": method, "priority": int(priority), "params": params or {}},
            separators=(",", ":"),
        ) + "\n"
        proc = subprocess.run(
            [str(binary_path), "--serve-stdio"],
            input=req,
            capture_output=True,
            text=True,
            timeout=timeout_s,
            check=True,
        )
        first_line = next((ln.strip() for ln in proc.stdout.splitlines() if ln.strip()), "")
        if not first_line:
            raise RuntimeError(f"ai-osd returned empty response (stderr={proc.stderr!r})")
        return json.loads(first_line)

    def get_status(self) -> dict[str, Any]:
        return self.call_unix(METHOD_GET_STATUS, {}, priority=2)

    def probe_hardware(self) -> dict[str, Any]:
        return self.call_unix(METHOD_PROBE_HARDWARE, {}, priority=2)

    def evaluate_intent(
        self,
        verb: str,
        target: str,
        *,
        tainted: bool = False,
        secret_read: bool = False,
    ) -> dict[str, Any]:
        return self.call_unix(
            METHOD_EVALUATE_INTENT,
            {
                "verb": verb,
                "target": target,
                "tainted": bool(tainted),
                "secret_read": bool(secret_read),
            },
            priority=2,
        )

    def yield_vram_for_game(self) -> dict[str, Any]:
        return self.call_unix(METHOD_YIELD_VRAM, {}, priority=3)

    def select_inference_plan(
        self,
        difficulty: str = "standard",
        context: str = "",
        *,
        external_display: bool = False,
        on_ac_power: bool = True,
    ) -> dict[str, Any]:
        return self.call_unix(
            METHOD_SELECT_INFERENCE_PLAN,
            {
                "difficulty": difficulty,
                "context": context,
                "external_display": bool(external_display),
                "on_ac_power": bool(on_ac_power),
            },
            priority=2,
        )

    def system_status(self) -> dict[str, Any]:
        """Query live OS status: bootc status + /proc telemetry."""
        return self.call_unix(METHOD_SYSTEM_STATUS, {}, priority=2)

    def upgrade_bootc(
        self,
        *,
        tainted: bool = False,
        secret_read: bool = False,
    ) -> dict[str, Any]:
        """Request a bootc upgrade (always gated behind human approval)."""
        return self.call_unix(
            METHOD_UPGRADE_BOOTC,
            {"tainted": bool(tainted), "secret_read": bool(secret_read)},
            priority=2,
        )

    def control_service(
        self,
        verb: str,
        unit: str,
        *,
        tainted: bool = False,
    ) -> dict[str, Any]:
        """Control a systemd service (fixed-argv, IntentGate gated)."""
        return self.call_unix(
            METHOD_CONTROL_SERVICE,
            {"verb": verb, "unit": unit, "tainted": bool(tainted)},
            priority=2,
        )

    def list_containers(self) -> dict[str, Any]:
        """List running Podman containers (fixed-argv podman ps --format json)."""
        return self.call_unix(METHOD_LIST_CONTAINERS, {}, priority=2)

    def inspect_container(self, container: str) -> dict[str, Any]:
        """Inspect one Podman container by allowlisted name or ID."""
        return self.call_unix(
            METHOD_INSPECT_CONTAINER,
            {"container": container},
            priority=2,
        )

    def scoped_read_file(self, path: str) -> dict[str, Any]:
        """Read a file inside the scoped jail (/var/home, /var/lib/aios, /tmp/aios-test)."""
        return self.call_unix(METHOD_SCOPED_READ_FILE, {"path": path}, priority=2)

    def scoped_write_file(
        self,
        path: str,
        content: str,
        *,
        tainted: bool = False,
    ) -> dict[str, Any]:
        """Write a file inside the scoped jail (IntentGate gated)."""
        return self.call_unix(
            METHOD_SCOPED_WRITE_FILE,
            {"path": path, "content": content, "tainted": bool(tainted)},
            priority=2,
        )
