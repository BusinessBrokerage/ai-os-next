"""Unit tests for the zero-dependency Python SDK client (offline, no socket)."""

from __future__ import annotations

import pathlib
import sys
import types
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import libaios  # noqa: E402


class RecordingClient(libaios.AiosClient):
    def __init__(self) -> None:
        super().__init__()
        self.calls: list[tuple[str, dict, int]] = []

    def call_unix(self, method, params=None, priority=2):
        self.calls.append((method, params or {}, priority))
        return {"ok": True}


class LibAiosTest(unittest.TestCase):
    def test_new_method_constants(self) -> None:
        self.assertEqual(libaios.METHOD_SYSTEM_STATUS, "org.aios.Engine.SystemStatus")
        self.assertEqual(libaios.METHOD_CONTROL_SERVICE, "org.aios.Engine.ControlService")
        self.assertEqual(libaios.METHOD_LIST_CONTAINERS, "org.aios.Engine.ListContainers")
        self.assertEqual(libaios.METHOD_SCOPED_READ_FILE, "org.aios.Engine.ScopedReadFile")
        self.assertEqual(libaios.METHOD_SCOPED_WRITE_FILE, "org.aios.Engine.ScopedWriteFile")
        self.assertEqual(libaios.METHOD_UPGRADE_BOOTC, "org.aios.Engine.UpgradeBootc")
        self.assertEqual(libaios.METHOD_INSPECT_CONTAINER, "org.aios.Engine.InspectContainer")

    def test_system_status_and_list_containers(self) -> None:
        client = RecordingClient()
        client.system_status()
        self.assertEqual(
            client.calls[-1], (libaios.METHOD_SYSTEM_STATUS, {}, 2)
        )
        client.list_containers()
        self.assertEqual(
            client.calls[-1], (libaios.METHOD_LIST_CONTAINERS, {}, 2)
        )

    def test_upgrade_bootc_and_inspect_container_payloads(self) -> None:
        client = RecordingClient()
        client.upgrade_bootc(tainted=True)
        self.assertEqual(
            client.calls[-1],
            (
                libaios.METHOD_UPGRADE_BOOTC,
                {"tainted": True, "secret_read": False},
                2,
            ),
        )
        client.inspect_container("ai-osd-demo")
        self.assertEqual(
            client.calls[-1],
            (
                libaios.METHOD_INSPECT_CONTAINER,
                {"container": "ai-osd-demo"},
                2,
            ),
        )

    def test_control_service_payload_and_taint_flag(self) -> None:
        client = RecordingClient()
        client.control_service("restart", "ai-gpu-router.service", tainted=True)
        method, params, priority = client.calls[-1]
        self.assertEqual(method, libaios.METHOD_CONTROL_SERVICE)
        self.assertEqual(priority, 2)
        self.assertEqual(
            params,
            {"verb": "restart", "unit": "ai-gpu-router.service", "tainted": True},
        )

    def test_scoped_read_and_write_payloads(self) -> None:
        client = RecordingClient()
        client.scoped_read_file("/var/home/user/notes.md")
        self.assertEqual(
            client.calls[-1],
            (
                libaios.METHOD_SCOPED_READ_FILE,
                {"path": "/var/home/user/notes.md"},
                2,
            ),
        )
        client.scoped_write_file(
            "/tmp/aios-test/out.txt", 'line1\nline2 "quoted"', tainted=True
        )
        self.assertEqual(
            client.calls[-1],
            (
                libaios.METHOD_SCOPED_WRITE_FILE,
                {
                    "path": "/tmp/aios-test/out.txt",
                    "content": 'line1\nline2 "quoted"',
                    "tainted": True,
                },
                2,
            ),
        )

    def test_call_unix_requires_af_unix(self) -> None:
        original = libaios.socket
        fake = types.SimpleNamespace(SOCK_STREAM=1)
        try:
            libaios.socket = fake
            with self.assertRaises(RuntimeError):
                libaios.AiosClient().get_status()
        finally:
            libaios.socket = original


if __name__ == "__main__":
    unittest.main()
