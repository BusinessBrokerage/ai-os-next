---
description: Auto-fix CodeRabbit, DeepSource, and failing CI findings with local verification
agent: build
---

Execute the autonomous AI-OS review self-healing protocol:

1. Run `powershell -ExecutionPolicy Bypass -File .\scripts\ai-review-sync.ps1 -FetchOnly` to refresh `REVIEW_FINDINGS.md` from GitHub (CodeRabbit, DeepSource, check annotations, and failed workflow tails).
2. Read `REVIEW_FINDINGS.md`. If it contains `NO_ACTIONABLE_FINDINGS`, remove `REVIEW_FINDINGS.md` and stop immediately.
3. Evaluate every reported item critically and strictly fix only:
   - **Security** issues
   - **Bug Risk** issues
   - **Panic / Unwrap** hazards
   - **CI / Build** failures
   Add false positives, cosmetic style nitpicks, and non-actionable pedantry to `.opencode/review-state.json` under `skipped_ids` with their finding IDs. Never invent unrelated refactors.
4. Run `powershell -ExecutionPolicy Bypass -File .\scripts\local-ci.ps1`. If any check fails, keep fixing and rerun it. Abort the commit if local CI cannot pass.
5. Update `.opencode/review-state.json` (strict UTF-8 without BOM, LF): add fixed finding IDs to `processed_ids` and skipped IDs to `skipped_ids`, keeping both arrays unique. Do not reset `attempts_by_sha`. Preserve existing entries.
6. If tracked files changed, stage only the intended files, commit with `fix(auto-heal): resolve review and CI findings`, and push to the active branch (`git rev-parse --abbrev-ref HEAD`; never force-push). If only skipped findings were recorded (no tracked file changes), do not create an empty commit or push.
7. For any fixed CodeRabbit review threads (IDs listed as `Thread ID` in the report), run:
   `powershell -ExecutionPolicy Bypass -File .\scripts\ai-review-sync.ps1 -ResolveFixed -FixedThreadIds "PRRT_id_1,PRRT_id_2"`
   Omit the call when there are no resolved thread IDs.
8. Remove `REVIEW_FINDINGS.md` so temporary review reports are never committed.
