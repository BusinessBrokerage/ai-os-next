# AI-OS v2.4 — Zero-Token Local CI Runner (Windows PowerShell 5.1)
# Run before committing or escalating any failure to a cloud model.
$ErrorActionPreference = "Stop"

$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

function Get-ContainerfileLogicalLines {
    param([string]$Path)
    $physical = [System.IO.File]::ReadAllLines($Path, [System.Text.Encoding]::UTF8)
    $logical = New-Object System.Collections.Generic.List[string]
    $buffer = ""
    foreach ($line in $physical) {
        $trimmed = $line.TrimEnd()
        if ($buffer.Length -eq 0 -and $trimmed.TrimStart().StartsWith("#")) { continue }
        if ($trimmed.EndsWith("\")) {
            $buffer += $trimmed.Substring(0, $trimmed.Length - 1).Trim() + " "
            continue
        }
        if ($buffer.Length -gt 0) {
            $logical.Add(($buffer + $trimmed).Trim())
            $buffer = ""
        }
        else {
            $logical.Add($trimmed.Trim())
        }
    }
    if ($buffer.Length -gt 0) { $logical.Add($buffer.Trim()) }
    return @($logical)
}

function Invoke-OsTreeStaticChecks {
    $errors = New-Object System.Collections.Generic.List[string]
    $osTreeDir = Join-Path $RepoRoot "os-tree"
    $containerfile = Join-Path $osTreeDir "Containerfile"

    if (Test-Path $containerfile) {
        $logicalLines = @(Get-ContainerfileLogicalLines -Path $containerfile)
        foreach ($line in $logicalLines) {
            if ($line -match '^\s*COPY\s+(.+)$') {
                $rest = $Matches[1].Trim()
                $tokens = @($rest -split '\s+' | Where-Object { $_ -ne "" })
                $skipCopy = $false
                $filtered = New-Object System.Collections.Generic.List[string]
                foreach ($tok in $tokens) {
                    if ($tok.StartsWith("--")) {
                        if ($tok -match '^--from=') { $skipCopy = $true }
                        continue
                    }
                    $filtered.Add($tok)
                }
                if (-not $skipCopy -and $filtered.Count -ge 2) {
                    $sources = @($filtered[0..($filtered.Count - 2)])
                    foreach ($src in $sources) {
                        $clean = $src.Trim('"').Trim("'")
                        if ([string]::IsNullOrWhiteSpace($clean)) { continue }
                        if ($clean.StartsWith("/")) { $clean = $clean.TrimStart("/") }
                        $repoCandidate = Join-Path $RepoRoot $clean
                        $treeCandidate = Join-Path $osTreeDir $clean
                        if (-not (Test-Path -Path $repoCandidate) -and -not (Test-Path -Path $treeCandidate)) {
                            $errors.Add("os-tree/Containerfile COPY source not found: $src")
                        }
                    }
                }
            }

            if ($line -match '\bsystemctl\s+enable\b([^;&|]*)') {
                $enableArgs = $Matches[1]
                $unitTokens = @($enableArgs -split '\s+' | Where-Object { $_ -ne "" })
                foreach ($tok in $unitTokens) {
                    if ($tok.StartsWith("-")) { continue }
                    $unit = $tok.Trim('"').Trim("'")
                    if ([string]::IsNullOrWhiteSpace($unit)) { continue }
                    $unitNames = @($unit)
                    if ($unit -notmatch '\.(service|socket|timer|target|slice|mount|path|scope|device|swap|automount)$') {
                        $unitNames += "$unit.service"
                    }
                    $found = $false
                    foreach ($name in $unitNames) {
                        $match = Get-ChildItem -Path $osTreeDir -Recurse -File -ErrorAction SilentlyContinue |
                            Where-Object { $_.Name -eq $name } |
                            Select-Object -First 1
                        if ($null -ne $match) { $found = $true; break }
                    }
                    if (-not $found) {
                        $errors.Add("os-tree/Containerfile enabled systemd unit not found in os-tree/: $unit")
                    }
                }
            }
        }
    }
    else {
        Write-Host "[SKIP] os-tree/Containerfile not present; COPY and systemd unit checks skipped."
    }

    foreach ($relDir in @("os-tree", "scripts", ".github/workflows")) {
        $dir = Join-Path $RepoRoot $relDir
        if (-not (Test-Path $dir)) { continue }
        foreach ($file in @(Get-ChildItem -Path $dir -Recurse -File -Force -ErrorAction SilentlyContinue)) {
            $bytes = [System.IO.File]::ReadAllBytes($file.FullName)
            for ($i = 0; $i -lt ($bytes.Length - 1); $i++) {
                if ($bytes[$i] -eq 13 -and $bytes[$i + 1] -eq 10) {
                    $rel = $file.FullName.Substring($RepoRoot.Length).TrimStart('\', '/')
                    $errors.Add("CRLF detected in $rel")
                    break
                }
            }
        }
    }

    if ($errors.Count -gt 0) {
        foreach ($err in $errors) { Write-Host "[FAIL] $err" -ForegroundColor Red }
        throw "os-tree pre-build static checks failed ($($errors.Count) issue(s))."
    }
    Write-Host "[PASS] os-tree pre-build static checks (COPY sources, systemd units, LF-only files)"
}

function Invoke-Step {
    param(
        [string]$Label,
        [scriptblock]$Command
    )
    Write-Host "`n==> $Label" -ForegroundColor Cyan
    & $Command
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[FAIL] $Label (exit $LASTEXITCODE)" -ForegroundColor Red
        exit $LASTEXITCODE
    }
    Write-Host "[PASS] $Label" -ForegroundColor Green
}

Invoke-Step "cargo check --workspace" { cargo check --workspace }
Invoke-Step "cargo test --workspace" { cargo test --workspace }
Invoke-Step "ai-osd --demo-taint-audit" { cargo run -q -p ai-osd -- --demo-taint-audit }
Invoke-Step "python benchmark unit tests" { python -m unittest discover -s benchmarks -v }
Invoke-Step "python ai-forge unit tests" { python -m unittest discover -s tools/ai_forge/tests -v }
Invoke-Step "Stage 0 benchmark dry-run" { python benchmarks/bench_matrix.py --dry-run }
Invoke-Step "os-tree pre-build static checks" { Invoke-OsTreeStaticChecks; $global:LASTEXITCODE = 0 }

Write-Host "`nAll local zero-token CI checks passed." -ForegroundColor Green
