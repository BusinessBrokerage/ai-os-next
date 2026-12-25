---
description: Run local zero-token CI, push branch, open PR for CodeRabbit + DeepSource + CodeQL review, and enable auto-merge
---
Execute the automated AI-OS v3.0 quality-gated shipping pipeline:

1. Ensure all modified files use strict Unix LF (`\n`, zero `\r\n` bytes).
2. Run `cargo clippy --workspace --all-targets --no-deps -- -D clippy::correctness -D clippy::suspicious` and `powershell -ExecutionPolicy Bypass -File .\scripts\local-ci.ps1`. Fix any failure before proceeding.
3. Create or switch to a descriptive feature/fix branch (`git checkout -b auto/<short-slug>` if currently on `main`), stage changes, and commit with a Conventional Commit message.
4. Push the branch (`git push -u origin HEAD`) and open a Pull Request against `main` using `"C:\Program Files\GitHub CLI\gh.exe" pr create --fill --base main` and immediately run `"C:\Program Files\GitHub CLI\gh.exe" pr comment --body "@coderabbitai review"` and `"C:\Program Files\GitHub CLI\gh.exe" pr comment --body "@deepsourcebot review"` so **CodeRabbit**, **DeepSource**, and **CodeQL v4 / Clippy / Ruff / ShellCheck** all run automatically.
5. Poll PR checks and CodeRabbit/DeepSource status comments via `"C:\Program Files\GitHub CLI\gh.exe" pr checks --watch`; if any check fails or flags a bug, patch it, re-test, and push to the PR branch. Once green, merge cleanly (`gh pr merge --squash --delete-branch`) and switch local `main` to the updated `origin/main`.
