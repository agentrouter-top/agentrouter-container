# Zero-Drop Drain-then-Swap rolling restart for the autonomous AgentRouter Watch daemon.
#
# Sequence:
#   1. Inspect <workDir>/watch.pid.json to find any currently running Watch `nodePid`.
#   2. Atomically write <workDir>/watch-drain.<oldPid>.json so the old Watch enters graceful
#      drain immediately (finishes all in-flight Frontdesk/Worker turns with zero drops, stops
#      claiming new work, and releases leases cleanly upon completion).
#   3. Immediately launch the NEW Watch instance (either via `-AllowOverlapWithDraining` when
#      supported by the local start script, or directly with a unique per-launch stderr log file
#      so there is ZERO Windows file-lock conflict on `watch-stderr.log`) and atomically update
#      <workDir>/watch.pid.json to the new PID.
#   4. Verify the NEW Watch boots cleanly (`watch_started` in `watch.log` + process alive) and
#      emit a structured JSON summary `{ newPid, drainingOldPid, oldAlreadyExited, ... }`.
#      Optionally wait for the draining old Watch PID to exit (`-WaitForDrain`).
[CmdletBinding()]
param(
    [string]$EnvFile = 'D:\AgentTeam\.secrets\dev-doc-container-bridge.env',
    [string]$StoreHeartbeatEnvFile = 'D:\AgentTeam\.secrets\dev-doc-store-heartbeat.env',
    [string]$RepoRoot = '',
    [string]$WorkDir = '',
    [string]$StartScript = 'C:\Users\maybe\.local\bin\agentrouter-watch-start.ps1',
    [switch]$UseStartScript,
    [string]$Reason = 'rolling_restart',
    [int]$MaxDrainWaitMs = 900000,
    [int]$AckWaitMs = 1500,
    [int]$BootVerifyTimeoutSec = 20,
    [switch]$WaitForDrain,
    [int]$WaitTimeoutSec = 900,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Import-DotEnvSilently {
    param([Parameter(Mandatory)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) {
        throw "Bridge env file not found: $Path"
    }
    foreach ($rawLine in [System.IO.File]::ReadAllLines($Path)) {
        $line = $rawLine.Trim()
        if (-not $line -or $line.StartsWith('#')) { continue }
        $idx = $line.IndexOf('=')
        if ($idx -lt 1) { continue }
        $key = $line.Substring(0, $idx).Trim()
        $val = $line.Substring($idx + 1).Trim()
        if (($val.StartsWith('"') -and $val.EndsWith('"')) -or ($val.StartsWith("'") -and $val.EndsWith("'"))) {
            if ($val.Length -ge 2) {
                $val = $val.Substring(1, $val.Length - 2)
            }
        }
        [System.Environment]::SetEnvironmentVariable($key, $val, 'Process')
    }
}

function Redact-SecretsText {
    param([string]$Text)
    if (-not $Text) { return '' }
    $out = $Text
    foreach ($secret in @($env:AR_BRIDGE_TOKEN, $env:AR_STORE_TELEMETRY_TOKEN)) {
        if ($secret -and $secret.Length -ge 4) {
            $out = $out.Replace($secret, '[REDACTED]')
        }
    }
    $out = [regex]::Replace($out, 'Bearer\s+[A-Za-z0-9._~+/=-]+', 'Bearer [REDACTED]', 'IgnoreCase')
    $out = [regex]::Replace($out, '\b(?:ar_brg|art|nap|whsec)_[A-Za-z0-9._-]+\b', '[REDACTED]')
    return $out
}

function Write-TextAtomic {
    param(
        [Parameter(Mandatory)][string]$TargetPath,
        [Parameter(Mandatory)][string]$Content
    )
    $parentDir = Split-Path -Parent $TargetPath
    if ($parentDir -and -not (Test-Path -LiteralPath $parentDir)) {
        New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
    }
    $rand = ([guid]::NewGuid().ToString('N')).Substring(0, 8)
    $tmpPath = "$TargetPath.tmp.$PID.$rand"
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($tmpPath, $Content, $utf8NoBom)
    try {
        [System.IO.File]::Move($tmpPath, $TargetPath, $true)
    } catch {
        # Fallback for older .NET runtimes without the 3-arg Move overload
        try {
            Move-Item -LiteralPath $tmpPath -Destination $TargetPath -Force
        } catch {
            Remove-Item -LiteralPath $tmpPath -Force -ErrorAction SilentlyContinue
            throw
        }
    }
}

function Test-PidAlive {
    param([int]$ProcessId)
    if ($ProcessId -le 0) { return $false }
    try {
        $p = Get-Process -Id $ProcessId -ErrorAction Stop
        return ($null -ne $p -and -not $p.HasExited)
    } catch {
        return $false
    }
}

function Get-RunningWatchPidFromFile {
    param([Parameter(Mandatory)][string]$PidFilePath)
    if (-not (Test-Path -LiteralPath $PidFilePath)) { return $null }
    try {
        $meta = Get-Content -LiteralPath $PidFilePath -Raw | ConvertFrom-Json
        if (-not $meta.nodePid) { return $null }
        $candidatePid = [int]$meta.nodePid
        if ($candidatePid -le 0) { return $null }
        $existing = Get-CimInstance Win32_Process -Filter "ProcessId = $candidatePid" -ErrorAction SilentlyContinue
        if ($existing -and $existing.CommandLine -match 'agent-bridge[\\/]+src[\\/]+cli\.ts' -and $existing.CommandLine -match '\bwatch\b') {
            return $candidatePid
        }
    } catch {
        return $null
    }
    return $null
}

function Ensure-AgySharedServerRunning {
    param([string]$AgyBin)
    if (-not $AgyBin -or -not (Test-Path -LiteralPath $AgyBin)) { return }
    try {
        $statusText = (& $AgyBin server status 2>&1 | Out-String)
        if ($statusText -match 'Status:\s*running') {
            return
        }
        & $AgyBin server start 2>&1 | Out-Null
    } catch {
        # Non-fatal: warm per-project stream-json Frontdesk sessions remain operational regardless
    }
}

function Read-LogSliceFromOffset {
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][long]$Offset
    )
    if (-not (Test-Path -LiteralPath $Path)) { return '' }
    try {
        $fs = [System.IO.File]::Open(
            $Path,
            [System.IO.FileMode]::Open,
            [System.IO.FileAccess]::Read,
            [System.IO.FileShare]::ReadWrite
        )
        try {
            if ($fs.Length -le $Offset) { return '' }
            [void]$fs.Seek($Offset, [System.IO.SeekOrigin]::Begin)
            $reader = New-Object System.IO.StreamReader($fs, [System.Text.Encoding]::UTF8, $true)
            try {
                return $reader.ReadToEnd()
            } finally {
                $reader.Dispose()
            }
        } finally {
            $fs.Dispose()
        }
    } catch {
        return ''
    }
}

function Test-StartScriptSupportsOverlap {
    param([string]$ScriptPath)
    if (-not $ScriptPath -or -not (Test-Path -LiteralPath $ScriptPath)) { return $false }
    try {
        $cmd = Get-Command -Name $ScriptPath -ErrorAction Stop
        return $cmd.Parameters.ContainsKey('AllowOverlapWithDraining')
    } catch {
        return $false
    }
}

if (-not $RepoRoot) {
    $RepoRoot = Split-Path -Parent $PSScriptRoot
}
$RepoRoot = [System.IO.Path]::GetFullPath($RepoRoot)

if ($EnvFile -and (Test-Path -LiteralPath $EnvFile)) {
    Import-DotEnvSilently -Path $EnvFile
}
if ($StoreHeartbeatEnvFile -and (Test-Path -LiteralPath $StoreHeartbeatEnvFile)) {
    Import-DotEnvSilently -Path $StoreHeartbeatEnvFile
}

# Ensure required tools are on PATH even under minimal Task Scheduler / SSH environments
$extraPaths = @(
    'C:\Users\maybe\AppData\Local\agy\bin',
    'C:\Program Files\nodejs'
)
foreach ($p in $extraPaths) {
    if ((Test-Path -LiteralPath $p) -and -not (($env:PATH -split ';') -contains $p)) {
        $env:PATH = "$p;$env:PATH"
    }
}

if ($WorkDir) {
    $env:AR_WORK_DIR = $WorkDir
} elseif (-not $env:AR_WORK_DIR) {
    $env:AR_WORK_DIR = 'D:\AgentTeam\ar-work'
}
$resolvedWorkDir = [System.IO.Path]::GetFullPath($env:AR_WORK_DIR)
if (-not (Test-Path -LiteralPath $resolvedWorkDir)) {
    New-Item -ItemType Directory -Path $resolvedWorkDir -Force | Out-Null
}

if (-not $env:AR_WATCH_RUNNER) { $env:AR_WATCH_RUNNER = 'agy' }
if (-not $env:AR_WATCH_MODE) { $env:AR_WATCH_MODE = 'dual' }
if (-not $env:AR_WATCH_FRONTDESK_MODEL) { $env:AR_WATCH_FRONTDESK_MODEL = 'Gemini Neon (High)' }
if (-not $env:AR_WATCH_WORKER_MODEL) { $env:AR_WATCH_WORKER_MODEL = 'Gemini Neon (High)' }
if (-not $env:AR_WATCH_MODEL) { $env:AR_WATCH_MODEL = $env:AR_WATCH_WORKER_MODEL }
if (-not $env:AR_WATCH_POLL_MS) { $env:AR_WATCH_POLL_MS = '3000' }
if (-not $env:AR_WATCH_USE_SERVER) { $env:AR_WATCH_USE_SERVER = 'true' }
if (-not $env:AR_WATCH_USE_SSE) { $env:AR_WATCH_USE_SSE = 'true' }
if (-not $env:AR_WATCH_AGY_BIN) { $env:AR_WATCH_AGY_BIN = 'C:\Users\maybe\AppData\Local\agy\bin\agy.exe' }
if (-not $env:AR_WATCH_INSTRUCTIONS_FILE) { $env:AR_WATCH_INSTRUCTIONS_FILE = 'D:\AgentTeam\ar-work\pilot-instructions.md' }
if (-not $env:AR_WATCH_LOG_FILE) { $env:AR_WATCH_LOG_FILE = Join-Path $resolvedWorkDir 'watch.log' }

$pidFile = Join-Path $resolvedWorkDir 'watch.pid.json'
$logFile = $env:AR_WATCH_LOG_FILE

# Step 1: Discover currently running Watch PID from watch.pid.json
$drainingOldPid = Get-RunningWatchPidFromFile -PidFilePath $pidFile
$oldAlreadyExited = ($null -eq $drainingOldPid)
$drainMarkerPath = $null

if ($DryRun) {
    $dryResult = [ordered]@{
        ok               = $true
        dryRun           = $true
        repoRoot         = $RepoRoot
        workDir          = $resolvedWorkDir
        pidFile          = $pidFile
        logFile          = $logFile
        drainingOldPid   = $drainingOldPid
        oldAlreadyExited = $oldAlreadyExited
        useStartScript   = [bool]($UseStartScript -and (Test-StartScriptSupportsOverlap -ScriptPath $StartScript))
    }
    $dryResult | ConvertTo-Json -Depth 4
    exit 0
}

if (-not $env:AR_BRIDGE_URL) {
    throw 'AR_BRIDGE_URL is missing from environment or bridge env file.'
}
if (-not $env:AR_BRIDGE_TOKEN) {
    throw 'AR_BRIDGE_TOKEN is missing from environment or bridge env file.'
}

# Step 2: Write per-PID drain marker for the old Watch so it finishes active turns without taking new work
if ($null -ne $drainingOldPid) {
    $drainMarkerPath = Join-Path $resolvedWorkDir "watch-drain.$drainingOldPid.json"
    $nowUtc = [DateTimeOffset]::UtcNow
    $drainPayload = [ordered]@{
        version        = 1
        targetPid      = $drainingOldPid
        requestedAt    = $nowUtc.ToString('o')
        requestedAtMs  = $nowUtc.ToUnixTimeMilliseconds()
        reason         = $Reason
        maxWaitMs      = [Math]::Max(0, $MaxDrainWaitMs)
        requestedByPid = $PID
    }
    Write-TextAtomic -TargetPath $drainMarkerPath -Content (($drainPayload | ConvertTo-Json -Depth 4) + "`n")

    # Wait briefly for old Watch's 500ms poller to acknowledge drain (recording activeProjectIds) or exit
    $ackDeadline = [DateTimeOffset]::UtcNow.AddMilliseconds([Math]::Max(0, $AckWaitMs))
    while ([DateTimeOffset]::UtcNow -lt $ackDeadline) {
        if (-not (Test-PidAlive -ProcessId $drainingOldPid)) {
            $oldAlreadyExited = $true
            break
        }
        if (Test-Path -LiteralPath $drainMarkerPath) {
            try {
                $curMarker = Get-Content -LiteralPath $drainMarkerPath -Raw | ConvertFrom-Json
                if ($curMarker.acknowledgedAt) {
                    break
                }
            } catch {
                # ignore transient read race
            }
        }
        Start-Sleep -Milliseconds 100
    }
}

# Step 3: Launch NEW Watch instance with zero stderr file-lock collision and atomic watch.pid.json update
$logOffsetBefore = 0L
if (Test-Path -LiteralPath $logFile) {
    try {
        $logOffsetBefore = (Get-Item -LiteralPath $logFile).Length
    } catch {
        $logOffsetBefore = 0L
    }
}

$newPid = $null
$stderrLog = $null
$newProc = $null

$canUseOverlapStartScript = $UseStartScript -and (Test-StartScriptSupportsOverlap -ScriptPath $StartScript)
if ($canUseOverlapStartScript) {
    $pwshExe = (Get-Process -Id $PID).Path
    $null = Start-Process `
        -FilePath $pwshExe `
        -ArgumentList @(
            '-NoProfile',
            '-ExecutionPolicy', 'Bypass',
            '-File', $StartScript,
            '-EnvFile', $EnvFile,
            '-StoreHeartbeatEnvFile', $StoreHeartbeatEnvFile,
            '-RepoRoot', $RepoRoot,
            '-AllowOverlapWithDraining'
        ) `
        -WorkingDirectory $resolvedWorkDir `
        -WindowStyle Hidden

    $pidDeadline = [DateTimeOffset]::UtcNow.AddSeconds([Math]::Max(5, $BootVerifyTimeoutSec))
    while ([DateTimeOffset]::UtcNow -lt $pidDeadline) {
        if (Test-Path -LiteralPath $pidFile) {
            try {
                $curMeta = Get-Content -LiteralPath $pidFile -Raw | ConvertFrom-Json
                if ($curMeta.nodePid -and ([int]$curMeta.nodePid -ne $drainingOldPid)) {
                    $newPid = [int]$curMeta.nodePid
                    if ($curMeta.PSObject.Properties['stderrLog']) {
                        $stderrLog = [string]$curMeta.stderrLog
                    }
                    break
                }
            } catch {
                # wait for atomic write
            }
        }
        Start-Sleep -Milliseconds 150
    }
    if ($null -eq $newPid) {
        throw "Timed out waiting for start script '$StartScript' to publish new watch.pid.json."
    }
} else {
    if ($env:AR_WATCH_RUNNER -eq 'agy' -and $env:AR_WATCH_USE_SERVER -ne 'false') {
        Ensure-AgySharedServerRunning -AgyBin $env:AR_WATCH_AGY_BIN
    }

    $nodeExe = 'C:\Program Files\nodejs\node.exe'
    if (-not (Test-Path -LiteralPath $nodeExe)) {
        $nodeExe = (Get-Command node -ErrorAction Stop).Source
    }
    $cliScript = Join-Path $RepoRoot 'packages\agent-bridge\src\cli.ts'
    if (-not (Test-Path -LiteralPath $cliScript)) {
        throw "agent-bridge CLI script not found: $cliScript"
    }

    # Per-launch stderr log avoids Windows exclusive file-lock collision with the draining old Watch
    $launchTag = "$(Get-Date -Format 'yyyyMMdd-HHmmss')-$(([guid]::NewGuid().ToString('N')).Substring(0, 6))"
    $stderrLog = Join-Path $resolvedWorkDir "watch-stderr.$launchTag.log"

    $newProc = Start-Process `
        -FilePath $nodeExe `
        -ArgumentList @($cliScript, 'watch') `
        -WorkingDirectory $resolvedWorkDir `
        -WindowStyle Hidden `
        -RedirectStandardError $stderrLog `
        -PassThru

    $newPid = $newProc.Id

    $pidRecord = [ordered]@{
        nodePid          = $newPid
        wrapperPid       = $PID
        startedAt        = (Get-Date).ToUniversalTime().ToString('o')
        url              = $env:AR_BRIDGE_URL
        agentId          = $env:AR_AGENT_ID
        mode             = $env:AR_WATCH_MODE
        runner           = $env:AR_WATCH_RUNNER
        model            = $env:AR_WATCH_MODEL
        frontdeskModel   = $env:AR_WATCH_FRONTDESK_MODEL
        workerModel      = $env:AR_WATCH_WORKER_MODEL
        useServer        = $env:AR_WATCH_USE_SERVER
        useSse           = $env:AR_WATCH_USE_SSE
        storeApiUrl      = $env:AR_STORE_API_URL
        storeProjectId   = $env:AR_STORE_PROJECT_ID
        executorNodeId   = $env:AR_EXECUTOR_NODE_ID
        instructionsFile = $env:AR_WATCH_INSTRUCTIONS_FILE
        workDir          = $resolvedWorkDir
        logFile          = $logFile
        stderrLog        = $stderrLog
    }
    Write-TextAtomic -TargetPath $pidFile -Content (($pidRecord | ConvertTo-Json -Depth 4) + "`n")
}

# Step 4: Verify NEW Watch boots cleanly (`watch_started` in watch.log + process alive)
$bootVerified = $false
$bootDeadline = [DateTimeOffset]::UtcNow.AddSeconds([Math]::Max(3, $BootVerifyTimeoutSec))
while ([DateTimeOffset]::UtcNow -lt $bootDeadline) {
    if (-not (Test-PidAlive -ProcessId $newPid)) {
        $stderrTail = ''
        if ($stderrLog -and (Test-Path -LiteralPath $stderrLog)) {
            $rawErr = Get-Content -LiteralPath $stderrLog -Raw -ErrorAction SilentlyContinue
            $stderrTail = Redact-SecretsText -Text $rawErr
            if ($stderrTail.Length -gt 600) {
                $stderrTail = $stderrTail.Substring($stderrTail.Length - 600)
            }
        }
        throw "New Watch process (PID $newPid) exited prematurely during startup. stderr: $stderrTail"
    }

    $slice = Read-LogSliceFromOffset -Path $logFile -Offset $logOffsetBefore
    if ($slice -match '\bwatch_started\b') {
        $bootVerified = $true
        break
    }
    Start-Sleep -Milliseconds 200
}

if (-not $bootVerified) {
    throw "New Watch process (PID $newPid) is alive but did not log 'watch_started' within ${BootVerifyTimeoutSec}s."
}

$drainCompleted = $false
if ($WaitForDrain -and $null -ne $drainingOldPid) {
    $waitDeadline = [DateTimeOffset]::UtcNow.AddSeconds([Math]::Max(1, $WaitTimeoutSec))
    while ([DateTimeOffset]::UtcNow -lt $waitDeadline) {
        if (-not (Test-PidAlive -ProcessId $drainingOldPid)) {
            $drainCompleted = $true
            break
        }
        Start-Sleep -Milliseconds 250
    }
    if (-not $drainCompleted) {
        $drainCompleted = -not (Test-PidAlive -ProcessId $drainingOldPid)
    }
}

if ($null -ne $drainingOldPid) {
    $oldAlreadyExited = -not (Test-PidAlive -ProcessId $drainingOldPid)
} else {
    $oldAlreadyExited = $true
}

$summary = [ordered]@{
    ok               = $true
    newPid           = $newPid
    drainingOldPid   = $drainingOldPid
    oldAlreadyExited = $oldAlreadyExited
    waitedForDrain   = [bool]$WaitForDrain
    drainCompleted   = if ($WaitForDrain) { $oldAlreadyExited } else { $null }
    bootVerified     = $bootVerified
    drainMarkerPath  = $drainMarkerPath
    workDir          = $resolvedWorkDir
    pidFile          = $pidFile
    logFile          = $logFile
    stderrLog        = $stderrLog
}
$summary | ConvertTo-Json -Depth 4
exit 0
