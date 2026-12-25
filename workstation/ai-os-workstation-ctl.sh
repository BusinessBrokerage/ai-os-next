#!/usr/bin/env bash
# AI-OS workstation control script — strict Unix LF, --dry-run JSON output.
# CPU-pinned aios-docling on :5001 + aios-reports Open WebUI on :3000 -> /var/lib/ai-os/reports.
set -euo pipefail

DRY_RUN=false
if [[ "${1:-}" == "--dry-run" ]]; then
  DRY_RUN=true
fi

REPORTS_DIR="/var/lib/ai-os/reports"
DOCLING_PORT=5001
REPORTS_PORT=3000

cmd_status() {
  echo "{\"ok\":true,\"dry_run\":\"$DRY_RUN\",\"services\":{"
  echo "  \"aios-docling\":{\"port\":\"$DOCLING_PORT\",\"status\":\"configured\",\"cpu_pinned\":true,\"cuda_visible_devices\":\"\",\"endpoint\":\"http://127.0.0.1:$DOCLING_PORT\"},"
  echo "  \"aios-reports\":{\"port\":\"$REPORTS_PORT\",\"status\":\"configured\",\"reports_dir\":\"$REPORTS_DIR\",\"endpoint\":\"http://127.0.0.1:$REPORTS_PORT\"}"
  echo "}}"
}

cmd_start() {
  if $DRY_RUN; then
    echo "{\"ok\":true,\"dry_run\":true,\"action\":\"start\",\"services\":[\"aios-docling\",\"aios-reports\"]}"
  else
    mkdir -p "$REPORTS_DIR"
    CUDA_VISIBLE_DEVICES="" python -m aios_docling --port $DOCLING_PORT &
    python -m aios_reports --port $REPORTS_PORT --reports-dir "$REPORTS_DIR" &
    echo "{\"ok\":true,\"dry_run\":false,\"action\":\"started\"}"
  fi
}

cmd_stop() {
  if $DRY_RUN; then
    echo "{\"ok\":true,\"dry_run\":true,\"action\":\"stop\",\"services\":[\"aios-docling\",\"aios-reports\"]}"
  else
    pkill -f "aios_docling" 2>/dev/null || true
    pkill -f "aios_reports" 2>/dev/null || true
    echo "{\"ok\":true,\"dry_run\":false,\"action\":\"stopped\"}"
  fi
}

case "${1:-status}" in
  status) cmd_status ;;
  start) cmd_start ;;
  stop) cmd_stop ;;
  --dry-run) cmd_status ;;
  *) echo "{\"ok\":false,\"error\":\"unknown command\"}"; exit 1 ;;
esac
