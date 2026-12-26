#!/usr/bin/env bash
set -euo pipefail

# Phase 2 End-to-End Integration & Container Verification Script
# Usage: ./scripts/verify-phase2.sh [--skip-container]

SKIP_CONTAINER=false
if [[ "${1:-}" == "--skip-container" ]]; then
    SKIP_CONTAINER=true
fi

IMAGE_TAG="aios-phase2-verify:latest"
DAEMON_PID=""

cleanup() {
    if [[ -n "${DAEMON_PID}" ]] && kill -0 "${DAEMON_PID}" 2>/dev/null; then
        echo "[cleanup] Stopping test ai-osd (PID ${DAEMON_PID})..."
        kill "${DAEMON_PID}" 2>/dev/null || true
        wait "${DAEMON_PID}" 2>/dev/null || true
    fi
}
trap cleanup EXIT

echo "=== 1. Building Workspace Binaries ==="
cargo build --workspace

echo "=== 2. Auditing QML Shader References & Desktop Autostart ==="
if [[ -f "hud/MorphogenicShell.qml" ]]; then
    mapfile -t QSB_REFS < <(grep -oE '[A-Za-z0-9_./-]+\.qsb' hud/MorphogenicShell.qml | sort -u || true)
    for qsb in "${QSB_REFS[@]}"; do
        frag_candidate="hud/${qsb%.qsb}.frag"
        if [[ ! -f "${frag_candidate}" ]]; then
            echo "ERROR: MorphogenicShell.qml references '${qsb}', but '${frag_candidate}' was not found!"
            exit 1
        fi
        echo "  [OK] Shader source verified: ${frag_candidate} -> ${qsb}"
    done
else
    echo "ERROR: hud/MorphogenicShell.qml not found!"
    exit 1
fi

echo "=== 3. Live ai-osd <-> ai-ctl IPC Smoke Test ==="
if ! pgrep -x "ai-osd" >/dev/null 2>&1; then
    ./target/debug/ai-osd &
    DAEMON_PID=$!
    sleep 1
fi

HUD_JSON=$(./target/debug/ai-ctl hud-state)
echo "  [OK] ai-ctl hud-state returned payload"

python3 -c '
import json, sys

data = json.loads(sys.argv[1])
assert data.get("schemaVersion") == 1, "Unexpected schemaVersion: " + str(data.get("schemaVersion"))
sq = data.get("seq")
assert isinstance(sq, int) and sq >= 1, "Invalid seq: " + str(sq)
for key in ("gamingYieldActive", "taintMask", "activeProfile", "acOnline", "a2uiScene", "taintDetails", "quboMetrics"):
    assert key in data, "Missing expected key: " + key

raw = json.dumps(data).lower()
for forbidden in ("password", "secret", "token", "api_key", "private_key"):
    assert forbidden not in raw, "Potential secret leak detected in HudState: " + forbidden

ap = data.get("activeProfile")
print("  [OK] JSON schema validated (seq=" + str(sq) + ", profile=" + str(ap) + ")"

' "${HUD_JSON}"

WATCH_LINE=$(timeout 3s ./target/debug/ai-ctl hud-watch | head -n 1 || true)
if [[ -z "${WATCH_LINE}" ]]; then
    echo "ERROR: ai-ctl hud-watch emitted no NDJSON output within 3 seconds!"
    exit 1
fi
python3 -c 'import json, sys; json.loads(sys.argv[1]); print("  [OK] ai-ctl hud-watch emitted valid NDJSON frame")' "${WATCH_LINE}"

echo "=== 4. Container Build & Compiled .qsb Verification ==="
if [[ "${SKIP_CONTAINER}" == "true" ]]; then
    echo "  [SKIP] Container build skipped via --skip-container"
else
    CONTAINER_TOOL=""
    if command -v podman >/dev/null 2>&1; then
        CONTAINER_TOOL="podman"
    elif command -v docker >/dev/null 2>&1; then
        CONTAINER_TOOL="docker"
    else
        echo "  [WARN] Neither podman nor docker found; skipping container build."
        exit 0
    fi

    echo "  Building image using ${CONTAINER_TOOL}..."
    "${CONTAINER_TOOL}" build -t "${IMAGE_TAG}" -f os/Containerfile .

    echo "  Verifying compiled .qsb artifacts and autostart desktop entry inside image..."
    "${CONTAINER_TOOL}" run --rm "${IMAGE_TAG}" bash -c '
        set -euo pipefail
        test -f /etc/xdg/autostart/ai-os-hud.desktop
        echo "  [OK] /etc/xdg/autostart/ai-os-hud.desktop exists"

        QSB_COUNT=$(find / -name "*.qsb" 2>/dev/null | wc -l)
        if [[ "${QSB_COUNT}" -eq 0 ]]; then
            echo "ERROR: No compiled .qsb files found in container image!"
            exit 1
        fi
        echo "  [OK] Found ${QSB_COUNT} compiled .qsb shader(s) in image"
        command -v quickshell >/dev/null 2>&1 && echo "  [OK] quickshell binary is installed in PATH"
    '
fi

echo "=== Phase 2 Verification Passed! ==="
