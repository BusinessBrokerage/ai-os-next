# AI-OS v3.0 - Register and start the hidden Windows Scheduled Task for the zero-token review daemon.
[CmdletBinding()]
param(
    [string]$TaskName = "AI-OS-AutoHeal-Daemon"
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $PSScriptRoot
$WatchScript = Join-Path $PSScriptRoot "watch-reviews.ps1"
if (-not (Test-Path $WatchScript)) {
    throw "Watcher script not found: $WatchScript"
}

$PowerShellExe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
$Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$WatchScript`" -Daemon"

$Action = New-ScheduledTaskAction -Execute $PowerShellExe -Argument $Arguments -WorkingDirectory $RepoRoot

$User = $env:USERNAME
if (-not [string]::IsNullOrWhiteSpace($env:USERDOMAIN)) {
    $User = "$($env:USERDOMAIN)\$($env:USERNAME)"
}
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $User
$Principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Limited
$Settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -StartWhenAvailable `
    -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -Hidden

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger $Trigger `
    -Principal $Principal `
    -Settings $Settings `
    -Description "AI-OS autonomous CodeRabbit, DeepSource, and CI self-healing daemon (zero-token gh polling)" `
    -Force | Out-Null

Start-ScheduledTask -TaskName $TaskName
Start-Sleep -Seconds 2
$Task = Get-ScheduledTask -TaskName $TaskName
Write-Host ("Scheduled task '{0}' registered and started (State={1})." -f $TaskName, $Task.State)
