# Two-Phase Standby-First Blue/Green Zero-Downtime Watch Swap (Windows-First)
#
# Phase 0: Fast preflight (`node cli.ts --version`) + multi-PID Blue discovery + secret-safe config load.
# Phase 1: Spawn detached Green via `Win32_Process.Create` + Node 24 `--env-file` (ZERO secrets in
#          CommandLine, WMI RPC, temp files, watch.pid.json, or logs) with `--standby-gate <nonce>`.
#          Verify `watch_standby_ready pid=<greenPid> bridgeOk=true` AND `store_heartbeat_ok status=200 pid=<greenPid>`
#          within BootVerifyTimeoutSec (default 15s). If Green fails -> terminate Green & abort;
#          Blue NEVER paused for 1ms (true 0-second rollback safety!).
# Phase 2: Atomically drain all discovered Blue PIDs (`watch-drain.<bluePid>.json`), await quick
#          acknowledgment (activeProjectIds published or idle Blue exited), atomically switch
#          `watch.pid.json` to Green, write `watch-promote.<nonce>.json`, and confirm `watch_promoted`.
[CmdletBinding()]
param(
    [string]$EnvFile = 'D:\AgentTeam\.secrets\dev-doc-container-bridge.env',
    [string]$StoreHeartbeatEnvFile = 'D:\AgentTeam\.secrets\dev-doc-store-heartbeat.env',
    [string]$RepoRoot = '',
    [string]$WorkDir = '',
    [string]$Reason = 'blue_green_swap',
    [int]$BootVerifyTimeoutSec = 15,
    [int]$AckWaitMs = 3000,
    [int]$MaxDrainWaitMs = 1200000,
    [switch]$WaitForDrain,
    [int]$WaitTimeoutSec = 1200,
    [switch]$AllowMissingStoreHeartbeat,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:SecretValues = New-Object System.Collections.Generic.List[string]
$script:SecretKeyPattern = '(?i)(TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE)'

function Read-DotEnvToMap {
    param([string]$Path)
    $map = @{}
    if (-not $Path -or -not (Test-Path -LiteralPath $Path)) {
        return $map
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
        $map[$key] = $val
        if ($key -match $script:SecretKeyPattern -and $val.Length -ge 4) {
            $script:SecretValues.Add($val)
        }
    }
    return $map
}

function Redact-SecretsText {
    param([string]$Text)
    if (-not $Text) { return '' }
    $out = $Text
    foreach ($secret in $script:SecretValues) {
        if ($secret -and $secret.Length -ge 4) {
            $out = $out.Replace($secret, '[REDACTED]')
        }
    }
    foreach ($envSecret in @($env:AR_BRIDGE_TOKEN, $env:AR_STORE_TELEMETRY_TOKEN)) {
        if ($envSecret -and $envSecret.Length -ge 4) {
            $out = $out.Replace($envSecret, '[REDACTED]')
        }
    }
    $out = [regex]::Replace($out, 'Bearer\s+[A-Za-z0-9._~+/=-]+', 'Bearer [REDACTED]', 'IgnoreCase')
    $out = [regex]::Replace($out, '\b(?:ar_brg|art|nap|whsec)_[A-Za-z0-9._-]+\b', '[REDACTED]')
    $out = [regex]::Replace($out, '\bsk-[A-Za-z0-9._-]{8,}\b', '[REDACTED]')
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

function Get-NormalizedFullPath {
    param([string]$RawPath)
    if (-not $RawPath) { return '' }
    try {
        return ([System.IO.Path]::GetFullPath($RawPath)).TrimEnd('\', '/')
    } catch {
        return $RawPath.TrimEnd('\', '/')
    }
}

function Read-WatchPidMetadata {
    param([Parameter(Mandatory)][string]$PidFilePath)
    if (-not (Test-Path -LiteralPath $PidFilePath)) { return $null }
    try {
        return (Get-Content -LiteralPath $PidFilePath -Raw | ConvertFrom-Json)
    } catch {
        return $null
    }
}

function Get-PropString {
    param($Obj, [string]$Name)
    if ($null -eq $Obj) { return '' }
    $prop = $Obj.PSObject.Properties[$Name]
    if ($null -eq $prop -or $null -eq $prop.Value) { return '' }
    return [string]$prop.Value
}

function Get-ConfigValue {
    param(
        [string]$Explicit,
        [hashtable]$EnvMap,
        [string]$EnvKey,
        $PidMeta,
        [string]$PidMetaKey,
        [string]$DefaultValue = ''
    )
    if ($Explicit) { return $Explicit }
    if ($EnvMap -and $EnvMap.ContainsKey($EnvKey) -and $EnvMap[$EnvKey]) {
        return [string]$EnvMap[$EnvKey]
    }
    $fromPid = Get-PropString -Obj $PidMeta -Name $PidMetaKey
    if ($fromPid) { return $fromPid }
    $procVal = [System.Environment]::GetEnvironmentVariable($EnvKey, 'Process')
    if ($procVal) { return $procVal }
    return $DefaultValue
}

function Get-CommandLineWorkDir {
    param([string]$CommandLine)
    if (-not $CommandLine) { return '' }
    $m = [regex]::Match($CommandLine, '--work-dir\s+(?:"([^"]+)"|([^\s]+))')
    if ($m.Success) {
        $raw = if ($m.Groups[1].Success) { $m.Groups[1].Value } else { $m.Groups[2].Value }
        return Get-NormalizedFullPath -RawPath $raw
    }
    $g = [regex]::Match($CommandLine, '--standby-gate\s+(?:"([^"]+)"|([^\s]+))')
    if ($g.Success) {
        $gate = if ($g.Groups[1].Success) { $g.Groups[1].Value } else { $g.Groups[2].Value }
        $parent = Split-Path -Parent $gate
        if ($parent) { return Get-NormalizedFullPath -RawPath $parent }
    }
    return ''
}

function Get-CommandLineEnvFile {
    param([string]$CommandLine)
    if (-not $CommandLine) { return '' }
    $m = [regex]::Match($CommandLine, '--env-file=(?:"([^"]+)"|([^\s]+))')
    if ($m.Success) {
        $raw = if ($m.Groups[1].Success) { $m.Groups[1].Value } else { $m.Groups[2].Value }
        return Get-NormalizedFullPath -RawPath $raw
    }
    return ''
}

function Find-BlueWatchPids {
    param(
        [Parameter(Mandatory)][string]$TargetWorkDir,
        [Parameter(Mandatory)][string]$PidFilePath,
        [string]$TargetEnvFile = ''
    )
    $normTarget = Get-NormalizedFullPath -RawPath $TargetWorkDir
    $normTargetEnvFile = Get-NormalizedFullPath -RawPath $TargetEnvFile
    $legacyProdWorkDir = Get-NormalizedFullPath -RawPath 'D:\AgentTeam\ar-work'
    $pidMeta = Read-WatchPidMetadata -PidFilePath $PidFilePath
    $recordedPid = $null
    if ($pidMeta -and $pidMeta.PSObject.Properties['nodePid'] -and $pidMeta.nodePid) {
        $candidate = [int]$pidMeta.nodePid
        if ($candidate -gt 0) { $recordedPid = $candidate }
    }

    $found = New-Object System.Collections.Generic.List[int]
    $procs = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue
    foreach ($proc in $procs) {
        $procId = [int]$proc.ProcessId
        if ($procId -le 0 -or $procId -eq $PID) { continue }
        $cmd = [string]$proc.CommandLine
        if (-not $cmd) { continue }
        if ($cmd -notmatch 'agent-bridge[\\/]+src[\\/]+cli\.ts' -or $cmd -notmatch '\bwatch\b') { continue }
        if ($cmd -match '--drain\b') { continue }

        $matchesTarget = $false
        if ($null -ne $recordedPid -and $procId -eq $recordedPid) {
            $matchesTarget = $true
        } else {
            $cmdWorkDir = Get-CommandLineWorkDir -CommandLine $cmd
            if ($cmdWorkDir) {
                if ($cmdWorkDir.Equals($normTarget, [System.StringComparison]::OrdinalIgnoreCase)) {
                    $matchesTarget = $true
                }
            } else {
                # No --work-dir on command line: avoid false-matching unrelated Watch daemons on other WorkDirs!
                # Only match if `--env-file` matches our exact $EnvFile, OR (no --env-file at all) when
                # targeting the canonical legacy default `D:\AgentTeam\ar-work`.
                $cmdEnvFile = Get-CommandLineEnvFile -CommandLine $cmd
                if ($cmdEnvFile) {
                    if ($normTargetEnvFile -and $cmdEnvFile.Equals($normTargetEnvFile, [System.StringComparison]::OrdinalIgnoreCase)) {
                        $matchesTarget = $true
                    }
                } elseif ($normTarget.Equals($legacyProdWorkDir, [System.StringComparison]::OrdinalIgnoreCase)) {
                    $matchesTarget = $true
                }
            }
        }

        if ($matchesTarget -and -not $found.Contains($procId)) {
            $found.Add($procId)
        }
    }

    return [int[]]$found.ToArray()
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
        # Non-fatal: warm per-project stream-json Frontdesk sessions remain operational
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

function Build-NonSecretChildEnvArray {
    param([Parameter(Mandatory)][hashtable]$Overrides)

    $envDict = [System.Collections.Generic.Dictionary[string, string]]::new(
        [System.StringComparer]::OrdinalIgnoreCase
    )

    # Preserve essential OS/network environment variables while strictly excluding ALL secret keys
    $safeSystemKeys = @(
        'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'OS', 'PATHEXT',
        'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER',
        'HOMEDRIVE', 'HOMEPATH', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA',
        'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES',
        'TEMP', 'TMP', 'PATH', 'COMPUTERNAME', 'USERNAME',
        'NODE_EXTRA_CA_CERTS', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY'
    )
    foreach ($k in $safeSystemKeys) {
        if ($k -match $script:SecretKeyPattern) { continue }
        $v = [System.Environment]::GetEnvironmentVariable($k, 'Process')
        if ($null -ne $v -and $v -ne '') {
            $envDict[$k] = $v
        }
    }

    # Ensure agy + nodejs directories are on PATH
    $curPath = if ($envDict.ContainsKey('PATH')) { $envDict['PATH'] } else { '' }
    $pathParts = New-Object System.Collections.Generic.List[string]
    foreach ($p in @('C:\Users\maybe\AppData\Local\agy\bin', 'C:\Program Files\nodejs')) {
        if (Test-Path -LiteralPath $p) {
            $pathParts.Add($p)
        }
    }
    foreach ($seg in ($curPath -split ';')) {
        if ($seg -and -not $pathParts.Contains($seg)) {
            $pathParts.Add($seg)
        }
    }
    $envDict['PATH'] = ($pathParts -join ';')

    foreach ($entry in $Overrides.GetEnumerator()) {
        $key = [string]$entry.Key
        $val = [string]$entry.Value
        if (-not $key -or $key -match $script:SecretKeyPattern) { continue }
        if ($val -ne '') {
            $envDict[$key] = $val
        }
    }

    $result = New-Object System.Collections.Generic.List[string]
    foreach ($kv in $envDict.GetEnumerator()) {
        $result.Add("$($kv.Key)=$($kv.Value)")
    }
    return [string[]]$result.ToArray()
}

function Emit-FailureJsonAndExit {
    param(
        [string]$ErrorMessage,
        [int[]]$BluePids = @(),
        $GreenPid = $null,
        [bool]$RolledBack = $false,
        [bool]$BlueUntouched = $true,
        [string]$ResolvedWorkDir = '',
        [string]$PidFilePath = '',
        [string]$LogFilePath = ''
    )
    $safeErr = Redact-SecretsText -Text $ErrorMessage
    $out = [ordered]@{
        ok             = $false
        rolledBack     = $RolledBack
        greenPid       = $GreenPid
        greenHealthy   = $false
        bluePid        = if ($BluePids.Count -gt 0) { $BluePids[0] } else { $null }
        bluePids       = [int[]]@($BluePids)
        blueUntouched  = $BlueUntouched
        downtimeMs     = 0
        workDir        = $ResolvedWorkDir
        pidFile        = $PidFilePath
        logFile        = $LogFilePath
        error          = $safeErr
    }
    $out | ConvertTo-Json -Depth 4
    exit 1
}

# ---- Step 0: Fast Preflight & Secret-Safe Config Discovery ------------------------------------------------

if (-not $RepoRoot) {
    $RepoRoot = Split-Path -Parent $PSScriptRoot
}
$RepoRoot = Get-NormalizedFullPath -RawPath $RepoRoot

$nodeExe = 'C:\Program Files\nodejs\node.exe'
if (-not (Test-Path -LiteralPath $nodeExe)) {
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($nodeCmd) { $nodeExe = $nodeCmd.Source }
}
$cliScript = Join-Path $RepoRoot 'packages\agent-bridge\src\cli.ts'

$envMap = @{}
$bridgeEnvMap = Read-DotEnvToMap -Path $EnvFile
foreach ($k in $bridgeEnvMap.Keys) { $envMap[$k] = $bridgeEnvMap[$k] }
$storeEnvMap = Read-DotEnvToMap -Path $StoreHeartbeatEnvFile
foreach ($k in $storeEnvMap.Keys) { $envMap[$k] = $storeEnvMap[$k] }

$initialWorkDir = if ($WorkDir) {
    Get-NormalizedFullPath -RawPath $WorkDir
} elseif ($envMap.ContainsKey('AR_WORK_DIR') -and $envMap['AR_WORK_DIR']) {
    Get-NormalizedFullPath -RawPath $envMap['AR_WORK_DIR']
} elseif ($env:AR_WORK_DIR) {
    Get-NormalizedFullPath -RawPath $env:AR_WORK_DIR
} else {
    'D:\AgentTeam\ar-work'
}

$pidFile = Join-Path $initialWorkDir 'watch.pid.json'
$pidMeta = Read-WatchPidMetadata -PidFilePath $pidFile
$resolvedWorkDir = $initialWorkDir

$watchMode = Get-ConfigValue -Explicit '' -EnvMap $envMap -EnvKey 'AR_WATCH_MODE' -PidMeta $pidMeta -PidMetaKey 'mode' -DefaultValue 'dual'
$watchRunner = Get-ConfigValue -Explicit '' -EnvMap $envMap -EnvKey 'AR_WATCH_RUNNER' -PidMeta $pidMeta -PidMetaKey 'runner' -DefaultValue 'agy'
$frontdeskModel = Get-ConfigValue -Explicit '' -EnvMap $envMap -EnvKey 'AR_WATCH_FRONTDESK_MODEL' -PidMeta $pidMeta -PidMetaKey 'frontdeskModel' -DefaultValue 'Gemini Helium (High)'
$workerModel = Get-ConfigValue -Explicit '' -EnvMap $envMap -EnvKey 'AR_WATCH_WORKER_MODEL' -PidMeta $pidMeta -PidMetaKey 'workerModel' -DefaultValue 'Gemini Neon (High)'
$watchModel = Get-ConfigValue -Explicit '' -EnvMap $envMap -EnvKey 'AR_WATCH_MODEL' -PidMeta $pidMeta -PidMetaKey 'model' -DefaultValue $workerModel
$watchPollMs = Get-ConfigValue -Explicit '' -EnvMap $envMap -EnvKey 'AR_WATCH_POLL_MS' -PidMeta $pidMeta -PidMetaKey 'pollMs' -DefaultValue '3000'
$watchUseServer = Get-ConfigValue -Explicit '' -EnvMap $envMap -EnvKey 'AR_WATCH_USE_SERVER' -PidMeta $pidMeta -PidMetaKey 'useServer' -DefaultValue 'true'
$watchUseSse = Get-ConfigValue -Explicit '' -EnvMap $envMap -EnvKey 'AR_WATCH_USE_SSE' -PidMeta $pidMeta -PidMetaKey 'useSse' -DefaultValue 'true'
$watchAgyBin = Get-ConfigValue -Explicit '' -EnvMap $envMap -EnvKey 'AR_WATCH_AGY_BIN' -PidMeta $pidMeta -PidMetaKey 'agyBin' -DefaultValue 'C:\Users\maybe\AppData\Local\agy\bin\agy.exe'
$instructionsFile = Get-ConfigValue -Explicit '' -EnvMap $envMap -EnvKey 'AR_WATCH_INSTRUCTIONS_FILE' -PidMeta $pidMeta -PidMetaKey 'instructionsFile' -DefaultValue (Join-Path $resolvedWorkDir 'pilot-instructions.md')
$logFile = if ($WorkDir) {
    Join-Path $resolvedWorkDir 'watch.log'
} else {
    Get-ConfigValue -Explicit '' -EnvMap $envMap -EnvKey 'AR_WATCH_LOG_FILE' -PidMeta $pidMeta -PidMetaKey 'logFile' -DefaultValue (Join-Path $resolvedWorkDir 'watch.log')
}

$bridgeUrl = Get-ConfigValue -Explicit '' -EnvMap $envMap -EnvKey 'AR_BRIDGE_URL' -PidMeta $pidMeta -PidMetaKey 'url' -DefaultValue ''
$agentId = Get-ConfigValue -Explicit '' -EnvMap $envMap -EnvKey 'AR_AGENT_ID' -PidMeta $pidMeta -PidMetaKey 'agentId' -DefaultValue ''
$storeApiUrl = Get-ConfigValue -Explicit '' -EnvMap $envMap -EnvKey 'AR_STORE_API_URL' -PidMeta $pidMeta -PidMetaKey 'storeApiUrl' -DefaultValue ''
$storeProjectId = Get-ConfigValue -Explicit '' -EnvMap $envMap -EnvKey 'AR_STORE_PROJECT_ID' -PidMeta $pidMeta -PidMetaKey 'storeProjectId' -DefaultValue ''
$executorNodeId = Get-ConfigValue -Explicit '' -EnvMap $envMap -EnvKey 'AR_EXECUTOR_NODE_ID' -PidMeta $pidMeta -PidMetaKey 'executorNodeId' -DefaultValue ''

$hasBridgeToken = ($envMap.ContainsKey('AR_BRIDGE_TOKEN') -and [bool]$envMap['AR_BRIDGE_TOKEN'])
$hasStoreTelemetryToken = ($envMap.ContainsKey('AR_STORE_TELEMETRY_TOKEN') -and [bool]$envMap['AR_STORE_TELEMETRY_TOKEN'])
$storeHeartbeatConfigured = ([bool]$storeApiUrl -and [bool]$storeProjectId -and $hasStoreTelemetryToken)
$expectStoreHeartbeat = ($storeHeartbeatConfigured -and (-not $AllowMissingStoreHeartbeat))

$bluePids = [int[]]@(Find-BlueWatchPids -TargetWorkDir $resolvedWorkDir -PidFilePath $pidFile -TargetEnvFile $EnvFile | Where-Object { $_ -is [int] -and $_ -gt 0 })

# Fast CLI syntax/runtime preflight before spawning anything
if (-not $nodeExe -or -not (Test-Path -LiteralPath $nodeExe)) {
    Emit-FailureJsonAndExit -ErrorMessage "Node.js executable not found." -BluePids $bluePids -BlueUntouched $true -ResolvedWorkDir $resolvedWorkDir -PidFilePath $pidFile -LogFilePath $logFile
}
if (-not (Test-Path -LiteralPath $cliScript)) {
    Emit-FailureJsonAndExit -ErrorMessage "agent-bridge CLI script not found: $cliScript" -BluePids $bluePids -BlueUntouched $true -ResolvedWorkDir $resolvedWorkDir -PidFilePath $pidFile -LogFilePath $logFile
}

try {
    $preflightOut = (& $nodeExe $cliScript --version 2>&1 | Out-String)
    if ($LASTEXITCODE -ne 0) {
        Emit-FailureJsonAndExit -ErrorMessage "Preflight failed (exit=$LASTEXITCODE): $preflightOut" -BluePids $bluePids -BlueUntouched $true -ResolvedWorkDir $resolvedWorkDir -PidFilePath $pidFile -LogFilePath $logFile
    }
} catch {
    Emit-FailureJsonAndExit -ErrorMessage "Preflight threw exception: $($_.Exception.Message)" -BluePids $bluePids -BlueUntouched $true -ResolvedWorkDir $resolvedWorkDir -PidFilePath $pidFile -LogFilePath $logFile
}

if ($DryRun) {
    $dryResult = [ordered]@{
        ok                       = $true
        dryRun                   = $true
        repoRoot                 = $RepoRoot
        workDir                  = $resolvedWorkDir
        pidFile                  = $pidFile
        logFile                  = $logFile
        bluePid                  = if ($bluePids.Count -gt 0) { $bluePids[0] } else { $null }
        bluePids                 = [int[]]@($bluePids)
        oldAlreadyExited         = ($bluePids.Count -eq 0)
        expectStoreHeartbeat     = $expectStoreHeartbeat
        storeHeartbeatConfigured = $storeHeartbeatConfigured
        spawnMethod              = 'Win32_Process.Create'
        downtimeMs               = 0
    }
    $dryResult | ConvertTo-Json -Depth 4
    exit 0
}

if (-not $EnvFile -or -not (Test-Path -LiteralPath $EnvFile)) {
    Emit-FailureJsonAndExit -ErrorMessage "Bridge env file not found: $EnvFile" -BluePids $bluePids -BlueUntouched $true -ResolvedWorkDir $resolvedWorkDir -PidFilePath $pidFile -LogFilePath $logFile
}
if (-not $bridgeUrl -or -not $hasBridgeToken) {
    Emit-FailureJsonAndExit -ErrorMessage 'AR_BRIDGE_URL or AR_BRIDGE_TOKEN is missing from bridge env file.' -BluePids $bluePids -BlueUntouched $true -ResolvedWorkDir $resolvedWorkDir -PidFilePath $pidFile -LogFilePath $logFile
}

if (-not (Test-Path -LiteralPath $resolvedWorkDir)) {
    New-Item -ItemType Directory -Path $resolvedWorkDir -Force | Out-Null
}

if ($watchRunner -eq 'agy' -and $watchUseServer -ne 'false') {
    Ensure-AgySharedServerRunning -AgyBin $watchAgyBin
}

# ---- Step 1: Spawn Green Detached in Passive Standby via Win32_Process.Create -----------------------------

$logOffsetBefore = 0L
if (Test-Path -LiteralPath $logFile) {
    try {
        $logOffsetBefore = (Get-Item -LiteralPath $logFile).Length
    } catch {
        $logOffsetBefore = 0L
    }
}

$swapNonce = "$(Get-Date -Format 'yyyyMMdd-HHmmss')-$(([guid]::NewGuid().ToString('N')).Substring(0, 6))"
$standbyGatePath = Join-Path $resolvedWorkDir "watch-promote.$swapNonce.json"

$nonSecretOverrides = @{
    AR_WORK_DIR                 = $resolvedWorkDir
    AR_WATCH_LOG_FILE           = $logFile
    AR_WATCH_MODE               = $watchMode
    AR_WATCH_RUNNER             = $watchRunner
    AR_WATCH_FRONTDESK_MODEL    = $frontdeskModel
    AR_WATCH_WORKER_MODEL       = $workerModel
    AR_WATCH_MODEL              = $watchModel
    AR_WATCH_POLL_MS            = $watchPollMs
    AR_WATCH_USE_SERVER         = $watchUseServer
    AR_WATCH_USE_SSE            = $watchUseSse
    AR_WATCH_AGY_BIN            = $watchAgyBin
    AR_WATCH_INSTRUCTIONS_FILE  = $instructionsFile
    AR_WATCH_STANDBY_GATE       = $standbyGatePath
    AR_WATCH_STANDBY_TIMEOUT_MS = '60000'
}

$nonSecretEnvArray = Build-NonSecretChildEnvArray -Overrides $nonSecretOverrides

$storeEnvFlag = ''
if ($StoreHeartbeatEnvFile) {
    $storeEnvFlag = " --env-file-if-exists=`"$StoreHeartbeatEnvFile`""
}
$cmdLine = "`"$nodeExe`" --env-file=`"$EnvFile`"$storeEnvFlag `"$cliScript`" watch --work-dir `"$resolvedWorkDir`" --standby-gate `"$standbyGatePath`" --standby-timeout-ms 60000"

$greenPid = $null
try {
    $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{
        ShowWindow           = [uint16]0
        EnvironmentVariables = [string[]]$nonSecretEnvArray
    }
    $create = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine               = $cmdLine
        CurrentDirectory          = $resolvedWorkDir
        ProcessStartupInformation = $startup
    }
    if ($create.ReturnValue -ne 0 -or -not $create.ProcessId) {
        Emit-FailureJsonAndExit -ErrorMessage "Win32_Process.Create failed with ReturnValue=$($create.ReturnValue)" -BluePids $bluePids -BlueUntouched $true -ResolvedWorkDir $resolvedWorkDir -PidFilePath $pidFile -LogFilePath $logFile
    }
    $greenPid = [int]$create.ProcessId
} catch {
    Emit-FailureJsonAndExit -ErrorMessage "Failed to spawn Green via Win32_Process.Create: $($_.Exception.Message)" -BluePids $bluePids -BlueUntouched $true -ResolvedWorkDir $resolvedWorkDir -PidFilePath $pidFile -LogFilePath $logFile
}

# ---- Step 2: Strict PID-Scoped Health Verification (<= 15s) + 0-Second Rollback Guard ---------------------

$standbyReady = $false
$storeHbVerified = (-not $expectStoreHeartbeat)
$bootDeadline = [DateTimeOffset]::UtcNow.AddSeconds([Math]::Max(3, $BootVerifyTimeoutSec))
$failureReason = ''

while ([DateTimeOffset]::UtcNow -lt $bootDeadline) {
    $slice = Read-LogSliceFromOffset -Path $logFile -Offset $logOffsetBefore

    if (-not $standbyReady -and $slice -match "watch_standby_ready\b[^\r\n]*\bpid=$greenPid\b[^\r\n]*\bbridgeOk=true\b") {
        $standbyReady = $true
    }
    if ($expectStoreHeartbeat -and -not $storeHbVerified) {
        if ($slice -match "store_heartbeat_ok\b[^\r\n]*\bstatus=200\b[^\r\n]*\bpid=$greenPid\b") {
            $storeHbVerified = $true
        }
    }

    if ($standbyReady -and $storeHbVerified) {
        break
    }

    if (-not (Test-PidAlive -ProcessId $greenPid)) {
        $fatalMatch = [regex]::Match($slice, "watch_fatal\b[^\r\n]*\bpid=$greenPid\b[^\r\n]*")
        $fatalDetail = if ($fatalMatch.Success) { $fatalMatch.Value } else { 'process exited prematurely before standby readiness' }
        $failureReason = "Green Watch (PID $greenPid) exited during standby verification: $fatalDetail"
        break
    }

    Start-Sleep -Milliseconds 150
}

if (-not ($standbyReady -and $storeHbVerified)) {
    if (-not $failureReason) {
        $failureReason = "Green Watch (PID $greenPid) failed standby health gate within ${BootVerifyTimeoutSec}s (standbyReady=$standbyReady, storeHeartbeatVerified=$storeHbVerified)."
    }
    # 0-Second Rollback: kill Green & remove any stray gate file; Blue was NEVER signaled!
    try {
        Stop-Process -Id $greenPid -Force -ErrorAction SilentlyContinue
    } catch {
        # ignore
    }
    Remove-Item -LiteralPath $standbyGatePath -Force -ErrorAction SilentlyContinue
    Emit-FailureJsonAndExit -ErrorMessage $failureReason -BluePids $bluePids -GreenPid $greenPid -RolledBack $true -BlueUntouched $true -ResolvedWorkDir $resolvedWorkDir -PidFilePath $pidFile -LogFilePath $logFile
}

# ---- Step 3: Atomic Blue Drain + Green Promotion ----------------------------------------------------------

$handoverStart = [DateTimeOffset]::UtcNow
$drainMarkerPaths = New-Object System.Collections.Generic.List[string]
$nowUtc = [DateTimeOffset]::UtcNow

# Point of Commit (Green already passed Bridge + Store 200 gate):
# Atomically switch watch.pid.json to Green (zero secrets!) BEFORE signaling Blue drain,
# so even an idle Blue exiting within milliseconds observes Green as the live owner and
# suppresses its terminal `status: 'offline'` heartbeat cleanly (zero online->offline flash!).
$pidRecord = [ordered]@{
    nodePid          = $greenPid
    wrapperPid       = $PID
    startedAt        = (Get-Date).ToUniversalTime().ToString('o')
    spawnMethod      = 'Win32_Process.Create'
    url              = $bridgeUrl
    agentId          = $agentId
    mode             = $watchMode
    runner           = $watchRunner
    model            = $watchModel
    frontdeskModel   = $frontdeskModel
    workerModel      = $workerModel
    useServer        = $watchUseServer
    useSse           = $watchUseSse
    storeApiUrl      = $storeApiUrl
    storeProjectId   = $storeProjectId
    executorNodeId   = $executorNodeId
    instructionsFile = $instructionsFile
    workDir          = $resolvedWorkDir
    logFile          = $logFile
}
Write-TextAtomic -TargetPath $pidFile -Content (($pidRecord | ConvertTo-Json -Depth 4) + "`n")

foreach ($bPid in $bluePids) {
    $markerPath = Join-Path $resolvedWorkDir "watch-drain.$bPid.json"
    $drainPayload = [ordered]@{
        version        = 1
        targetPid      = $bPid
        requestedAt    = $nowUtc.ToString('o')
        requestedAtMs  = $nowUtc.ToUnixTimeMilliseconds()
        reason         = $Reason
        maxWaitMs      = [Math]::Max(0, $MaxDrainWaitMs)
        requestedByPid = $PID
    }
    Write-TextAtomic -TargetPath $markerPath -Content (($drainPayload | ConvertTo-Json -Depth 4) + "`n")
    $drainMarkerPaths.Add($markerPath)
}

if (@($bluePids).Count -gt 0) {
    $ackDeadline = [DateTimeOffset]::UtcNow.AddMilliseconds([Math]::Max(0, $AckWaitMs))
    while ([DateTimeOffset]::UtcNow -lt $ackDeadline) {
        $allAckedOrExited = $true
        foreach ($bPid in $bluePids) {
            if (-not (Test-PidAlive -ProcessId $bPid)) { continue }
            $mPath = Join-Path $resolvedWorkDir "watch-drain.$bPid.json"
            $acked = $false
            if (Test-Path -LiteralPath $mPath) {
                try {
                    $curMarker = Get-Content -LiteralPath $mPath -Raw | ConvertFrom-Json
                    if ($curMarker.PSObject.Properties['acknowledgedAt'] -and $curMarker.acknowledgedAt) {
                        $acked = $true
                    }
                } catch {
                    # ignore transient read race
                }
            }
            if (-not $acked) {
                $allAckedOrExited = $false
                break
            }
        }
        if ($allAckedOrExited) { break }
        Start-Sleep -Milliseconds 75
    }
}

# Atomically write promote gate so Green enters active serving within <= 100ms
$promotePayload = [ordered]@{
    version    = 1
    targetPid  = $greenPid
    promotedAt = (Get-Date).ToUniversalTime().ToString('o')
}
Write-TextAtomic -TargetPath $standbyGatePath -Content (($promotePayload | ConvertTo-Json -Depth 4) + "`n")

$promoted = $false
$promoteDeadline = [DateTimeOffset]::UtcNow.AddSeconds(3)
while ([DateTimeOffset]::UtcNow -lt $promoteDeadline) {
    $slice = Read-LogSliceFromOffset -Path $logFile -Offset $logOffsetBefore
    if ($slice -match "watch_promoted\b[^\r\n]*\bpid=$greenPid\b") {
        $promoted = $true
        break
    }
    if (-not (Test-PidAlive -ProcessId $greenPid)) {
        break
    }
    Start-Sleep -Milliseconds 50
}

$handoverMs = [Math]::Round(([DateTimeOffset]::UtcNow - $handoverStart).TotalMilliseconds)

if (-not $promoted) {
    Remove-Item -LiteralPath $standbyGatePath -Force -ErrorAction SilentlyContinue
    Emit-FailureJsonAndExit -ErrorMessage "Green Watch (PID $greenPid) did not confirm watch_promoted within 3s." -BluePids $bluePids -GreenPid $greenPid -RolledBack $false -BlueUntouched $false -ResolvedWorkDir $resolvedWorkDir -PidFilePath $pidFile -LogFilePath $logFile
}

# ---- Step 4: Optional WaitForDrain & Structured JSON Report -----------------------------------------------

if ($WaitForDrain -and @($bluePids).Count -gt 0) {
    $waitDeadline = [DateTimeOffset]::UtcNow.AddSeconds([Math]::Max(1, $WaitTimeoutSec))
    while ([DateTimeOffset]::UtcNow -lt $waitDeadline) {
        $anyAlive = $false
        foreach ($bPid in $bluePids) {
            if (Test-PidAlive -ProcessId $bPid) {
                $anyAlive = $true
                break
            }
        }
        if (-not $anyAlive) { break }
        Start-Sleep -Milliseconds 250
    }
}

$stillAliveBluePids = @()
foreach ($bPid in $bluePids) {
    if (Test-PidAlive -ProcessId $bPid) {
        $stillAliveBluePids += $bPid
    }
}
$oldAlreadyExited = (@($stillAliveBluePids).Count -eq 0)
$blueDraining = (@($stillAliveBluePids).Count -gt 0)

$summary = [ordered]@{
    ok                     = $true
    greenPid               = $greenPid
    greenHealthy           = $true
    storeHeartbeatVerified = $storeHbVerified
    bluePid                = if ($bluePids.Count -gt 0) { $bluePids[0] } else { $null }
    bluePids               = [int[]]@($bluePids)
    blueDraining           = $blueDraining
    oldAlreadyExited       = $oldAlreadyExited
    waitedForDrain         = [bool]$WaitForDrain
    drainCompleted         = if ($WaitForDrain) { $oldAlreadyExited } else { $null }
    downtimeMs             = 0
    handoverMs             = $handoverMs
    drainMarkerPaths       = [string[]]@($drainMarkerPaths.ToArray())
    workDir                = $resolvedWorkDir
    pidFile                = $pidFile
    logFile                = $logFile
}
$summary | ConvertTo-Json -Depth 4
exit 0
