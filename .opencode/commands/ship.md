---
description: Wire bootc ISO + QEMU verification CI, sync v3.0 docs, run local-ci, commit, and push
agent: build
---
### EXECUTION & SPEED PROTOCOL
1. Read `.github/workflows/ci-bootc.yml`, `README.md`, `llms.txt`, `docs/ARCHITECTURE.md`, and `tools/ai_forge/tests/test_ai_forge.py` in a single parallel batch.
2. Apply surgical edits with strict Unix LF (`\n`, zero `\r\n` bytes):
   - In `.github/workflows/ci-bootc.yml`: add `build-and-verify-iso` (`runs-on: ubuntu-latest`, gated on `push` to `main`/`master`, `needs: [build-bootc]`) that reclaims disk space (`sudo rm -rf /usr/share/dotnet /usr/local/lib/android /opt/ghc`), pulls `${{ needs.build-bootc.outputs.image_ref }}` into root Podman storage, saves `image-digest.txt`, runs `quay.io/centos-bootc/bootc-image-builder:latest --type iso --local` against that image to generate `output/bootiso/install.iso`, boots it headlessly in `qemu-system-x86_64` + `ovmf` capturing `vm-boot.log`, and uploads `image-digest.txt` + `vm-boot.log` via `actions/upload-artifact@v4` (`name: ai-os-iso-verification-evidence`).
   - In `README.md` and `llms.txt`: update `v2.4` to `v3.0`, fix any broken spaces in commands (`.\scripts\local-ci.ps1`), and add `knowledge/`, `workstation/`, `projects/ai-os-next/`, `subagent.rs`, `quantum_ising.rs`, and `MorphogenicShell.qml` to the directory layout.
   - In `docs/ARCHITECTURE.md` §3: align the documented `tools/ai_forge/` module list with `tools/ai_forge/tests/test_ai_forge.py` (25 modules + `__init__.py`).
3. Ensure `test_out.txt`, `test_output.txt`, `test_results.txt`, and `test_sum.txt` remain removed and `.gitignore` ignores `test_*.txt` (LF only).
4. Run `powershell -ExecutionPolicy Bypass -File .\scripts\local-ci.ps1` until 100% pass.
5. Stage all changes (`git add -A`), commit with `git commit -m "chore(ci): align bootc ISO QEMU check and finalize v3.0 docs"`, push with `git push origin main`, and run `gh run list --limit 3` (or `& "C:\Program Files\GitHub CLI\gh.exe" run list --limit 3` if `gh` is not on PATH; report the pushed SHA if unauthenticated).
