# AI-OS v3.0 - Live CLI progress bar and ETA monitor for GitHub Actions CI runs.
[CmdletBinding()]
param(
    [string]$RunId = "",
    [int]$PollSec = 3
)

$ErrorActionPreference = "Stop"
if ($PollSec -lt 1) { $PollSec = 1 }
try {
    [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
}
catch { }

$GhExe = "C:\Program Files\GitHub CLI\gh.exe"
$Repo = "BusinessBrokerage/ai-os-next"
$Workflow = "AI-OS Zero-Token CI & bootc Build"

if (-not (Test-Path $GhExe)) {
    throw "GitHub CLI not found at $GhExe"
}

function Invoke-Gh {
    param(
        [string[]]$GhArgs,
        [switch]$AllowFailure
    )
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
    $text = (($raw | ForEach-Object { $_.ToString() }) -join "`n")
    if ($code -ne 0 -and -not $AllowFailure) {
        $detail = $stderr
        if ([string]::IsNullOrWhiteSpace($detail)) { $detail = $text }
        throw "gh $($GhArgs -join ' ') failed (exit $code): $detail"
    }
    return [pscustomobject]@{
        ExitCode = $code
        Text = $text
        StdErr = $stderr
    }
}

function Get-RunInfo {
    param([string]$Id)
    $res = Invoke-Gh -GhArgs @("api", "repos/$Repo/actions/runs/$Id")
    if ([string]::IsNullOrWhiteSpace($res.Text)) {
        throw "Empty run response for $Id"
    }
    return (ConvertFrom-Json -InputObject $res.Text)
}

function Get-RunJobs {
    param([string]$Id)
    $res = Invoke-Gh -GhArgs @("api", "--paginate", "--slurp", "repos/$Repo/actions/runs/$Id/jobs?per_page=100")
    if ([string]::IsNullOrWhiteSpace($res.Text)) { return @() }
    $parsed = ConvertFrom-Json -InputObject $res.Text
    $jobs = New-Object System.Collections.ArrayList
    foreach ($page in @($parsed)) {
        if ($null -eq $page) { continue }
        foreach ($job in @($page.jobs)) {
            if ($null -ne $job) { [void]$jobs.Add($job) }
        }
    }
    return @($jobs)
}

function Test-FastPathRun {
    param($Jobs)
    foreach ($job in @($Jobs)) {
        if ($null -eq $job) { continue }
        $jobName = [string]$job.name
        if ($jobName -match '(?i)build.*bootc|bootc OCI') {
            if ([string]$job.status -eq "completed" -and [string]$job.conclusion -eq "skipped") {
                return $true
            }
        }
    }
    return $false
}

function Get-BaselineSeconds {
    param($CurrentJobs)
    $currentFastPath = Test-FastPathRun -Jobs $CurrentJobs
    $listRes = Invoke-Gh -GhArgs @(
        "run", "list",
        "-R", $Repo,
        "--workflow", $Workflow,
        "--status", "success",
        "--limit", "8",
        "--json", "databaseId,createdAt,updatedAt"
    ) -AllowFailure

    if ($listRes.ExitCode -eq 0 -and -not [string]::IsNullOrWhiteSpace($listRes.Text)) {
        try {
            $successRuns = @(ConvertFrom-Json -InputObject $listRes.Text)
            foreach ($run in $successRuns) {
                if ($null -eq $run -or [string]::IsNullOrWhiteSpace([string]$run.databaseId)) { continue }
                try {
                    $start = [datetimeoffset]::Parse([string]$run.createdAt, [System.Globalization.CultureInfo]::InvariantCulture)
                    $end = [datetimeoffset]::Parse([string]$run.updatedAt, [System.Globalization.CultureInfo]::InvariantCulture)
                    $duration = ($end - $start).TotalSeconds
                    if ($duration -lt 10) { continue }
                    $baselineJobs = @(Get-RunJobs -Id ([string]$run.databaseId))
                    $baselineFastPath = Test-FastPathRun -Jobs $baselineJobs
                    if ($baselineFastPath -eq $currentFastPath) {
                        return [int][math]::Round($duration)
                    }
                }
                catch {
                    continue
                }
            }
        }
        catch { }
    }

    if ($currentFastPath) { return 210 }
    return 3240
}

function Format-Clock {
    param([double]$TotalSeconds)
    $seconds = [int][math]::Round([math]::Max(0, $TotalSeconds))
    $minutes = [int][math]::Floor($seconds / 60)
    $remaining = $seconds % 60
    return ("{0:D2}m {1:D2}s" -f $minutes, $remaining)
}

function Format-ProgressLine {
    param(
        $Jobs,
        $RunInfo,
        [int]$BaselineSeconds
    )
    $jobList = @($Jobs)
    $allSteps = New-Object System.Collections.ArrayList
    foreach ($job in $jobList) {
        if ($null -eq $job) { continue }
        if ($null -ne $job.steps) {
            foreach ($step in @($job.steps)) {
                if ($null -ne $step) { [void]$allSteps.Add($step) }
            }
        }
    }

    $totalSteps = $allSteps.Count
    $completedSteps = @($allSteps | Where-Object { [string]$_.status -eq "completed" }).Count
    $percent = 0
    if ($totalSteps -gt 0) {
        $percent = [int][math]::Floor((100.0 * $completedSteps) / $totalSteps)
    }
    else {
        $completedJobs = @($jobList | Where-Object { $null -ne $_ -and [string]$_.status -eq "completed" }).Count
        if ($jobList.Count -gt 0) {
            $percent = [int][math]::Floor((100.0 * $completedJobs) / $jobList.Count)
        }
    }
    if ($percent -lt 0) { $percent = 0 }
    if ($percent -gt 100) { $percent = 100 }

    $activeJob = $null
    foreach ($job in $jobList) {
        if ($null -ne $job -and [string]$job.status -eq "in_progress") { $activeJob = $job; break }
    }
    if ($null -eq $activeJob) {
        foreach ($job in $jobList) {
            if ($null -ne $job -and ([string]$job.status -eq "queued" -or [string]$job.status -eq "waiting")) {
                $activeJob = $job
                break
            }
        }
    }

    $stepName = ""
    if ($null -ne $activeJob) {
        $stepName = [string]$activeJob.name
        $jobSteps = @()
        if ($null -ne $activeJob.steps) { $jobSteps = @($activeJob.steps) }
        $activeStep = $null
        foreach ($step in $jobSteps) {
            if ($null -ne $step -and [string]$step.status -eq "in_progress") { $activeStep = $step; break }
        }
        if ($null -eq $activeStep) {
            foreach ($step in $jobSteps) {
                if ($null -ne $step -and ([string]$step.status -eq "queued" -or [string]$step.status -eq "pending")) {
                    $activeStep = $step
                    break
                }
            }
        }
        if ($null -ne $activeStep -and -not [string]::IsNullOrWhiteSpace([string]$activeStep.name)) {
            $stepName = [string]$activeStep.name
        }
    }
    if ([string]::IsNullOrWhiteSpace($stepName)) { $stepName = "Waiting for runner..." }

    $startText = [string]$RunInfo.run_started_at
    if ([string]::IsNullOrWhiteSpace($startText)) { $startText = [string]$RunInfo.created_at }
    $elapsed = 0.0
    if (-not [string]::IsNullOrWhiteSpace($startText)) {
        try {
            $startTime = [datetimeoffset]::Parse($startText, [System.Globalization.CultureInfo]::InvariantCulture).UtcDateTime
            $elapsed = ([datetime]::UtcNow - $startTime).TotalSeconds
            if ($elapsed -lt 0) { $elapsed = 0.0 }
        }
        catch { $elapsed = 0.0 }
    }
    $eta = [math]::Max(0.0, [double]$BaselineSeconds - $elapsed)

    $fullChar = [char]0x2588
    $emptyChar = [char]0x2591
    $filled = [int][math]::Floor($percent / 5)
    if ($filled -lt 0) { $filled = 0 }
    if ($filled -gt 20) { $filled = 20 }
    $bar = -join (1..20 | ForEach-Object {
        if ($_ -le $filled) { [string]$fullChar } else { [string]$emptyChar }
    })

    return ("[{0}] {1}% | Elapsed: {2} | ETA: ~{3} | Step: {4}" -f $bar, $percent, (Format-Clock -TotalSeconds $elapsed), (Format-Clock -TotalSeconds $eta), $stepName)
}

if ([string]::IsNullOrWhiteSpace($RunId)) {
    $listRes = Invoke-Gh -GhArgs @(
        "run", "list",
        "-R", $Repo,
        "--workflow", $Workflow,
        "--limit", "1",
        "--json", "databaseId,status,conclusion"
    )
    if ([string]::IsNullOrWhiteSpace($listRes.Text)) {
        throw "No workflow runs found for '$Workflow'"
    }
    $runs = @(ConvertFrom-Json -InputObject $listRes.Text)
    if ($runs.Count -eq 0 -or $null -eq $runs[0]) {
        throw "No workflow runs found for '$Workflow'"
    }
    $RunId = [string]$runs[0].databaseId
}

$runInfo = Get-RunInfo -Id $RunId
$baselineSeconds = 0
$baselineFastPath = $false
$lastLineLength = 0

while ([string]$runInfo.status -ne "completed") {
    try {
        $jobs = @(Get-RunJobs -Id $RunId)
        $currentFastPath = Test-FastPathRun -Jobs $jobs
        if ($baselineSeconds -le 0 -or ($currentFastPath -and -not $baselineFastPath)) {
            $baselineSeconds = Get-BaselineSeconds -CurrentJobs $jobs
            $baselineFastPath = Test-FastPathRun -Jobs $jobs
        }
        $line = Format-ProgressLine -Jobs $jobs -RunInfo $runInfo -BaselineSeconds $baselineSeconds
        try { $maxWidth = [Math]::Max(40, [int]$Host.UI.RawUI.WindowSize.Width - 2) } catch { $maxWidth = 80 }
        if ($line.Length -gt $maxWidth) { $line = $line.Substring(0, $maxWidth) }
        $padding = " " * ($maxWidth - $line.Length)
        Write-Host -NoNewline ("`r" + $line + $padding)
        $lastLineLength = $maxWidth
        Start-Sleep -Seconds $PollSec
        $runInfo = Get-RunInfo -Id $RunId
    }
    catch {
        Write-Host ""
        Write-Warning "CI poll failed: $($_.Exception.Message)"
        Start-Sleep -Seconds $PollSec
        try {
            $runInfo = Get-RunInfo -Id $RunId
        }
        catch { }
    }
}

Write-Host ""
if ([string]$runInfo.conclusion -eq "success") {
    Write-Host "SUCCESS" -ForegroundColor Green
    exit 0
}
else {
    $conclusion = [string]$runInfo.conclusion
    if ([string]::IsNullOrWhiteSpace($conclusion)) { $conclusion = "unknown" }
    Write-Host "FAILED ($conclusion)" -ForegroundColor Red
    $tailRes = Invoke-Gh -GhArgs @("run", "view", $RunId, "-R", $Repo, "--log-failed") -AllowFailure
    if (-not [string]::IsNullOrWhiteSpace($tailRes.Text)) {
        $tailLines = @($tailRes.Text -split "`n" | Select-Object -Last 30)
        foreach ($tailLine in $tailLines) {
            Write-Host $tailLine
        }
    }
    exit 1
}
