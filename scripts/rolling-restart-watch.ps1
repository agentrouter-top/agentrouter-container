# Backward-compatible rolling restart wrapper delegating to `scripts/swap-watch-zero-downtime.ps1`
# (Two-Phase Standby-First Blue/Green swap with 0-second rollback safety).
# Preserves all legacy parameters and emits BOTH new Blue/Green fields and legacy output fields
# (`newPid`, `drainingOldPid`, `bootVerified`, `drainMarkerPath`) so existing runbooks/crons continue seamlessly.
[CmdletBinding()]
param(
    [string]$EnvFile = 'D:\AgentTeam\.secrets\dev-doc-container-bridge.env',
    [string]$StoreHeartbeatEnvFile = 'D:\AgentTeam\.secrets\dev-doc-store-heartbeat.env',
    [string]$RepoRoot = '',
    [string]$WorkDir = '',
    [string]$StartScript = 'C:\Users\maybe\.local\bin\agentrouter-watch-start.ps1',
    [switch]$UseStartScript,
    [string]$Reason = 'rolling_restart',
    [int]$MaxDrainWaitMs = 1200000,
    [int]$AckWaitMs = 3000,
    [int]$BootVerifyTimeoutSec = 15,
    [switch]$WaitForDrain,
    [int]$WaitTimeoutSec = 1200,
    [switch]$AllowMissingStoreHeartbeat,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Acknowledge legacy unused parameters cleanly under StrictMode
$null = $StartScript
$null = $UseStartScript

$swapScript = Join-Path $PSScriptRoot 'swap-watch-zero-downtime.ps1'
if (-not (Test-Path -LiteralPath $swapScript)) {
    throw "Required Blue/Green swap script not found: $swapScript"
}

$childArgs = New-Object System.Collections.Generic.List[string]
$childArgs.Add('-NoProfile')
$childArgs.Add('-ExecutionPolicy')
$childArgs.Add('Bypass')
$childArgs.Add('-File')
$childArgs.Add($swapScript)
$childArgs.Add('-EnvFile')
$childArgs.Add($EnvFile)
$childArgs.Add('-StoreHeartbeatEnvFile')
$childArgs.Add($StoreHeartbeatEnvFile)
$childArgs.Add('-Reason')
$childArgs.Add($Reason)
$childArgs.Add('-MaxDrainWaitMs')
$childArgs.Add([string]$MaxDrainWaitMs)
$childArgs.Add('-AckWaitMs')
$childArgs.Add([string]$AckWaitMs)
$childArgs.Add('-BootVerifyTimeoutSec')
$childArgs.Add([string]$BootVerifyTimeoutSec)
$childArgs.Add('-WaitTimeoutSec')
$childArgs.Add([string]$WaitTimeoutSec)
if ($RepoRoot) {
    $childArgs.Add('-RepoRoot')
    $childArgs.Add($RepoRoot)
}
if ($WorkDir) {
    $childArgs.Add('-WorkDir')
    $childArgs.Add($WorkDir)
}
if ($WaitForDrain) { $childArgs.Add('-WaitForDrain') }
if ($AllowMissingStoreHeartbeat) { $childArgs.Add('-AllowMissingStoreHeartbeat') }
if ($DryRun) { $childArgs.Add('-DryRun') }

$pwshExe = (Get-Process -Id $PID).Path
$rawOutput = (& $pwshExe @($childArgs.ToArray()) | Out-String)
$exitCode = $LASTEXITCODE

try {
    $parsed = $rawOutput | ConvertFrom-Json
    $merged = [ordered]@{}
    foreach ($prop in $parsed.PSObject.Properties) {
        $merged[$prop.Name] = $prop.Value
    }
    # Add backward-compatible legacy fields alongside the new Blue/Green fields
    if (-not $merged.Contains('newPid')) {
        $merged['newPid'] = if ($merged.Contains('greenPid')) { $merged['greenPid'] } else { $null }
    }
    if (-not $merged.Contains('drainingOldPid')) {
        $merged['drainingOldPid'] = if ($merged.Contains('bluePid')) { $merged['bluePid'] } else { $null }
    }
    if (-not $merged.Contains('bootVerified')) {
        $merged['bootVerified'] = if ($merged.Contains('greenHealthy')) { [bool]$merged['greenHealthy'] } else { [bool]$merged['ok'] }
    }
    if (-not $merged.Contains('drainMarkerPath')) {
        $paths = @(
            if ($merged.Contains('drainMarkerPaths') -and $null -ne $merged['drainMarkerPaths']) {
                $merged['drainMarkerPaths']
            }
        )
        $merged['drainMarkerPath'] = if ($paths.Count -gt 0) { $paths[0] } else { $null }
    }
    $merged | ConvertTo-Json -Depth 4
} catch {
    Write-Output $rawOutput
}

exit $exitCode
