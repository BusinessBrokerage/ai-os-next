# AI-OS v3.0 - Zero-token background review/CI watcher.
# Supports -SingleShot (exit after current push/PR checks finish) and -Daemon (60s poll loop with single-instance mutex).
[CmdletBinding()]
param(
    [switch]$SingleShot,
    [switch]$Daemon,
    [int]$PollSeconds = 60,
    [int]$CheckTimeoutMinutes = 120
)

$ErrorActionPreference = "Stop"
if ($SingleShot -and $Daemon) {
    throw "Use either -SingleShot or -Daemon, not both."
}
if (-not $SingleShot -and -not $Daemon) {
    $SingleShot = $true
}
if ($PollSeconds -lt 5) { $PollSeconds = 5 }

$RepoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $RepoRoot

$GhExe = "C:\Program Files\GitHub CLI\gh.exe"
$Repo = "BusinessBrokerage/ai-os-next"
$SyncScript = Join-Path $PSScriptRoot "ai-review-sync.ps1"
$StatePath = Join-Path $RepoRoot ".opencode\review-state.json"
$ReportPath = Join-Path $RepoRoot "REVIEW_FINDINGS.md"
$LogPath = Join-Path $RepoRoot ".opencode\autoheal.log"
$script:CappedNoticeShas = @{}

function Write-Log {
    param([string]$Message)
    $stamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    $line = "[$stamp] $Message"
    try {
        $dir = Split-Path -Parent $LogPath
        if ($dir -and -not (Test-Path $dir)) {
            New-Item -ItemType Directory -Path $dir -Force | Out-Null
        }
        $enc = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::AppendAllText($LogPath, $line + "`n", $enc)
    }
    catch { }
    Write-Host $line
}

function Invoke-Gh {
    param(
        [string[]]$GhArgs,
        [switch]$AllowFailure
    )
    if (-not (Test-Path $GhExe)) {
        throw "GitHub CLI not found at $GhExe"
    }
    $oldEap = $ErrorActionPreference
    $errFile = [System.IO.Path]::GetTempFileName()
    $stderr = ""
    $ErrorActionPreference = "Continue"
    try {
        $raw = @(& $GhExe @GhArgs 2>$errFile)
        $code = $LASTEXITCODE
        if (Test-Path $errFile) {
            $stderr = ([System.IO.File]::ReadAllText($errFile) -replace "`r`n", "`n").Trim()
        }
    }
    finally {
        $ErrorActionPreference = $oldEap
        Remove-Item -Path $errFile -Force -ErrorAction SilentlyContinue
    }
    $lines = @($raw | ForEach-Object { $_.ToString() })
    $text = $lines -join "`n"
    if ($code -ne 0 -and -not $AllowFailure) {
        $detail = $text
        if (-not [string]::IsNullOrWhiteSpace($stderr)) {
            if (-not [string]::IsNullOrWhiteSpace($detail)) { $detail += "`n" }
            $detail += $stderr
        }
        throw "gh $($GhArgs -join ' ') failed (exit $code): $detail"
    }
    return [pscustomobject]@{
        ExitCode = $code
        Text = $text
        StdErr = $stderr
    }
}

function Convert-PaginatedText {
    param([string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) {
        return @()
    }
    $parsed = ConvertFrom-Json -InputObject $Text
    $items = New-Object System.Collections.ArrayList
    foreach ($page in @($parsed)) {
        if ($null -eq $page) { continue }
        if ($page -is [System.Array]) {
            foreach ($item in $page) {
                if ($null -ne $item) { [void]$items.Add($item) }
            }
            continue
        }
        $propNames = @($page.PSObject.Properties | ForEach-Object { $_.Name })
        $expanded = $false
        foreach ($containerProp in @("check_runs", "workflow_runs", "items")) {
            if ($propNames -contains $containerProp) {
                foreach ($item in @($page.$containerProp)) {
                    if ($null -ne $item) { [void]$items.Add($item) }
                }
                $expanded = $true
                break
            }
        }
        if (-not $expanded) {
            [void]$items.Add($page)
        }
    }
    return @($items)
}

function Read-ReviewState {
    $obj = $null
    if (Test-Path $StatePath) {
        for ($attempt = 0; $attempt -lt 3; $attempt++) {
            try {
                $raw = [System.IO.File]::ReadAllText($StatePath, [System.Text.Encoding]::UTF8)
                $obj = ConvertFrom-Json -InputObject $raw
                if ($obj -is [pscustomobject]) { break }
            }
            catch {
                $obj = $null
                Start-Sleep -Milliseconds 150
            }
        }
    }
    if ($null -eq $obj -or $obj -isnot [pscustomobject]) {
        $obj = [pscustomobject]@{
            processed_ids = @()
            skipped_ids = @()
            attempts_by_sha = [pscustomobject]@{}
        }
    }
    if ($null -eq $obj.PSObject.Properties["attempts_by_sha"] -or $null -eq $obj.attempts_by_sha -or $obj.attempts_by_sha -isnot [pscustomobject]) {
        $obj | Add-Member -NotePropertyName "attempts_by_sha" -NotePropertyValue ([pscustomobject]@{}) -Force
    }
    return $obj
}

function Save-ReviewState {
    param($State)
    $dir = Split-Path -Parent $StatePath
    if ($dir -and -not (Test-Path $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    $json = ($State | ConvertTo-Json -Depth 10) -replace "`r`n", "`n"
    $enc = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($StatePath, $json, $enc)
}

function Get-AttemptCount {
    param([string]$Sha)
    if ([string]::IsNullOrWhiteSpace($Sha)) { return 0 }
    $state = Read-ReviewState
    $prop = $state.attempts_by_sha.PSObject.Properties[$Sha]
    if ($null -eq $prop) { return 0 }
    try { return [int]$prop.Value } catch { return 0 }
}

function Increment-AttemptCount {
    param([string]$Sha)
    $state = Read-ReviewState
    $prop = $state.attempts_by_sha.PSObject.Properties[$Sha]
    $current = 0
    if ($null -ne $prop) {
        try { $current = [int]$prop.Value } catch { $current = 0 }
    }
    $next = $current + 1
    $state.attempts_by_sha | Add-Member -NotePropertyName $Sha -NotePropertyValue $next -Force
    Save-ReviewState -State $state
    return $next
}

function Get-MainSha {
    $res = Invoke-Gh -GhArgs @("api", "repos/$Repo/git/ref/heads/main") -AllowFailure
    if ($res.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($res.Text)) {
        try {
            $obj = ConvertFrom-Json -InputObject $res.Text
            if ($obj.object.sha) { return [string]$obj.object.sha }
        }
        catch { }
    }
    try {
        $local = @(& git rev-parse HEAD 2>$null)
        if ($LASTEXITCODE -eq 0 -and $local.Count -gt 0) {
            return ([string]$local[0]).Trim()
        }
    }
    catch { }
    return ""
}

function Get-OpenPrs {
    param([int]$Limit = 20)
    $res = Invoke-Gh -GhArgs @("pr", "list", "-R", $Repo, "--state", "open", "--limit", [string]$Limit, "--json", "number,headRefOid,headRefName,url") -AllowFailure
    if ($res.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($res.Text)) { return @() }
    try {
        return @(ConvertFrom-Json -InputObject $res.Text)
    }
    catch {
        return @()
    }
}

function Get-CheckSnapshot {
    $pending = New-Object System.Collections.ArrayList
    $mainSha = Get-MainSha
    if ([string]::IsNullOrWhiteSpace($mainSha)) {
        [void]$pending.Add("unable to resolve main SHA")
        return [pscustomobject]@{ Pending = $true; Details = @($pending); MainSha = $mainSha }
    }
    $shas = @($mainSha)
    foreach ($pr in @(Get-OpenPrs -Limit 20)) {
        if ($null -ne $pr -and $pr.headRefOid) {
            $sha = [string]$pr.headRefOid
            if ($shas -notcontains $sha) { $shas += $sha }
        }
    }

    foreach ($sha in $shas) {
        $crRes = Invoke-Gh -GhArgs @("api", "--paginate", "--slurp", "repos/$Repo/commits/$sha/check-runs?per_page=100") -AllowFailure
        if ($crRes.ExitCode -ne 0) {
            [void]$pending.Add("check-runs query failed for $sha")
        }
        else {
            $runs = @(Convert-PaginatedText -Text $crRes.Text)
            foreach ($cr in $runs) {
                if ($null -eq $cr) { continue }
                if ([string]$cr.status -ne "completed") {
                    [void]$pending.Add("$sha check '$($cr.name)' status=$($cr.status)")
                }
            }
        }

        $runRes = Invoke-Gh -GhArgs @("run", "list", "-R", $Repo, "--commit", $sha, "--limit", "20", "--json", "databaseId,workflowName,status,conclusion,headSha") -AllowFailure
        if ($runRes.ExitCode -ne 0) {
            [void]$pending.Add("workflow-run query failed for $sha")
        }
        elseif (-not [string]::IsNullOrWhiteSpace($runRes.Text)) {
            try {
                $wfRuns = @(ConvertFrom-Json -InputObject $runRes.Text)
                foreach ($run in $wfRuns) {
                    if ($null -eq $run) { continue }
                    if ([string]$run.headSha -ne $sha) { continue }
                    if ([string]$run.status -ne "completed") {
                        [void]$pending.Add("$sha run '$($run.workflowName)' status=$($run.status)")
                    }
                }
            }
            catch {
                [void]$pending.Add("workflow-run JSON parse failed for $sha")
            }
        }
    }

    return [pscustomobject]@{
        Pending = ($pending.Count -gt 0)
        Details = @($pending)
        MainSha = $mainSha
    }
}

function Get-HealTargetSha {
    $prRes = Invoke-Gh -GhArgs @("pr", "list", "-R", $Repo, "--state", "open", "--limit", "1", "--json", "number,headRefOid,headRefName,url") -AllowFailure
    if ($prRes.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($prRes.Text)) {
        try {
            $arr = @(ConvertFrom-Json -InputObject $prRes.Text)
            if ($arr.Count -gt 0 -and $null -ne $arr[0] -and $arr[0].headRefOid) {
                return [string]$arr[0].headRefOid
            }
        }
        catch { }
    }
    return (Get-MainSha)
}

function Resolve-OpenCode {
    $cmd = Get-Command opencode -ErrorAction SilentlyContinue
    if ($null -ne $cmd -and -not [string]::IsNullOrWhiteSpace($cmd.Source)) {
        return $cmd.Source
    }
    $exact = @(
        (Join-Path $env:LOCALAPPDATA "Programs\ai.opencode.desktop\opencode-cli.exe"),
        (Join-Path $env:LOCALAPPDATA "Programs\OpenCode\OpenCode.exe")
    )
    foreach ($p in $exact) {
        if ($p -and (Test-Path $p)) { return $p }
    }
    $patterns = @(
        (Join-Path $env:APPDATA "rune-opencode.stable\cli\*\opencode-cli.exe"),
        (Join-Path $env:APPDATA "ai.opencode.desktop\cli\*\opencode-cli.exe")
    )
    foreach ($pattern in $patterns) {
        $found = Get-ChildItem -Path $pattern -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTime -Descending |
            Select-Object -First 1
        if ($null -ne $found) { return $found.FullName }
    }
    return $null
}

function Test-WorkingTreeClean {
    try {
        $status = @(& git status --porcelain 2>$null)
        return ($LASTEXITCODE -eq 0 -and $status.Count -eq 0)
    }
    catch {
        return $false
    }
}

function Invoke-ChildPowerShell {
    param(
        [string]$ScriptPath,
        [string[]]$ScriptArgs
    )
    $psExe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
    $argList = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $ScriptPath) + $ScriptArgs
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $out = @(& $psExe @argList 2>&1)
        $code = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $oldEap
    }
    return [pscustomobject]@{
        ExitCode = $code
        Output = (($out | ForEach-Object { $_.ToString() }) -join "`n")
    }
}

function Invoke-HealDecision {
    $sync = Invoke-ChildPowerShell -ScriptPath $SyncScript -ScriptArgs @("-FetchOnly")
    if ($sync.ExitCode -ne 0) {
        Write-Log "ai-review-sync.ps1 -FetchOnly failed (exit $($sync.ExitCode)): $($sync.Output)"
        return "error"
    }

    $hasFindings = $false
    if (Test-Path $ReportPath) {
        $reportText = [System.IO.File]::ReadAllText($ReportPath, [System.Text.Encoding]::UTF8)
        if (-not [string]::IsNullOrWhiteSpace($reportText) -and $reportText -notmatch "NO_ACTIONABLE_FINDINGS") {
            $hasFindings = $true
        }
    }
    if (-not $hasFindings) {
        return "clean"
    }

    $targetSha = Get-HealTargetSha
    if ([string]::IsNullOrWhiteSpace($targetSha)) {
        Write-Log "Findings exist but target SHA could not be resolved; skipping auto-heal."
        return "error"
    }

    $attempts = Get-AttemptCount -Sha $targetSha
    if ($attempts -ge 2) {
        if (-not $script:CappedNoticeShas.ContainsKey($targetSha)) {
            Write-Log "Auto-heal attempt cap (2/2) reached for $targetSha; waiting for a new commit before retrying."
            $script:CappedNoticeShas[$targetSha] = $true
        }
        return "capped"
    }

    if (-not (Test-WorkingTreeClean)) {
        Write-Log "Unhandled findings exist for $targetSha but the working tree is dirty; deferring auto-heal."
        return "dirty"
    }

    $openCode = Resolve-OpenCode
    if ([string]::IsNullOrWhiteSpace($openCode) -or -not (Test-Path $openCode)) {
        Write-Log "ERROR: opencode CLI executable was not found; cannot launch /fix-reviews."
        return "error"
    }

    $attempt = Increment-AttemptCount -Sha $targetSha
    Write-Log "Launching opencode run /fix-reviews for $targetSha (attempt $attempt/2) using $openCode"
    $oldEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $out = @(& $openCode run "/fix-reviews" 2>&1)
        $code = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $oldEap
    }
    $trimmed = (($out | ForEach-Object { $_.ToString() }) -join "`n").Trim()
    if ($trimmed.Length -gt 4000) {
        $trimmed = $trimmed.Substring(0, 4000) + "`n...[truncated]"
    }
    Write-Log "opencode run /fix-reviews exited with code $code. Output tail:`n$trimmed"
    return "healed"
}

$mutexName = "Local\AI-OS-AutoHeal-Watcher"
$mutex = New-Object System.Threading.Mutex($false, $mutexName)
$acquired = $false
$exitCode = 0
try {
    try {
        $acquired = $mutex.WaitOne(0)
    }
    catch [System.Threading.AbandonedMutexException] {
        $acquired = $true
    }
    if (-not $acquired) {
        Write-Log "Another AI-OS review watcher instance is already active; exiting duplicate."
        $exitCode = 0
    }
    elseif ($SingleShot) {
        Write-Log "SingleShot watcher started (PID $PID)."
        $done = $false
        $deadline = (Get-Date).AddMinutes($CheckTimeoutMinutes)
        while (-not $done) {
            $snapshot = Get-CheckSnapshot
            if ($snapshot.Pending) {
                if ((Get-Date) -ge $deadline) {
                    Write-Log "SingleShot timed out waiting for checks: $($snapshot.Details -join '; ')"
                    $exitCode = 1
                    $done = $true
                    break
                }
                Start-Sleep -Seconds $PollSeconds
                continue
            }
            $decision = Invoke-HealDecision
            if ($decision -eq "clean") {
                Write-Log "SingleShot checks/PRs complete and no unhandled findings (main $($snapshot.MainSha))."
                $exitCode = 0
                $done = $true
            }
            elseif ($decision -eq "capped") {
                Write-Log "SingleShot stopping: attempt cap reached for current SHA."
                $exitCode = 0
                $done = $true
            }
            elseif ($decision -eq "dirty") {
                Write-Log "SingleShot stopping: working tree is dirty; manual changes are active."
                $exitCode = 0
                $done = $true
            }
            elseif ($decision -eq "error") {
                Write-Log "SingleShot stopping after error."
                $exitCode = 1
                $done = $true
            }
            elseif ($decision -eq "healed") {
                $deadline = (Get-Date).AddMinutes($CheckTimeoutMinutes)
                Start-Sleep -Seconds 15
            }
        }
    }
    else {
        Write-Log "Daemon watcher started (PID $PID, poll=${PollSeconds}s)."
        while ($true) {
            $snapshot = Get-CheckSnapshot
            if ($snapshot.Pending) {
                Start-Sleep -Seconds $PollSeconds
                continue
            }
            $decision = Invoke-HealDecision
            if ($decision -eq "healed") {
                Start-Sleep -Seconds 15
            }
            else {
                Start-Sleep -Seconds $PollSeconds
            }
        }
    }
}
finally {
    if ($acquired) {
        try { $mutex.ReleaseMutex() } catch { }
    }
    $mutex.Dispose()
}

exit $exitCode
