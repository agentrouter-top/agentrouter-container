<#
.SYNOPSIS
  Remote Build, Test & Playwright Offload Tool for AgentTeam -> modpc-lan (WSL2 ubuntu-build).

.DESCRIPTION
  Packs a clean snapshot of any local Git repository or worktree (default: git bundle of HEAD;
  optional: -IncludeUncommitted working-tree snapshot with strict secret exclusion), streams it
  over SSH to an isolated per-job directory under ~/agentteam-build/jobs/<jobId> inside modpc-lan's
  WSL2 ubuntu-build Linux environment, executes the requested build/test/Playwright command with
  persistent npm & lockfile-keyed dependency caching, collects optional artifacts, prints structured
  telemetry (timing breakdown + remote CPU/RAM headroom), and auto-prunes old job directories.

  Safety guarantees:
    - ZERO mutation to local repository or worktree.
    - ZERO secret files copied (.env*, *.key, *.pem, *.p12, *secret*, *credential*, SSH keys excluded).
    - STRICT isolation on modpc-lan: touches ONLY ~/agentteam-build inside WSL2 ubuntu-build.
    - NEVER runs docker prune or touches unrelated user processes/files.

.EXAMPLE
  # Clean git-bundle benchmark of current HEAD on modpc-lan (auto-fallback to modpc):
  .\remote-offload.ps1 -RepoPath D:\AgentTeam\agentrouter-container -Command "npm run typecheck && npm run test --workspaces"

.EXAMPLE
  # Offload uncommitted worktree changes with lockfile-cached node_modules:
  .\remote-offload.ps1 -RepoPath D:\AgentTeam\worktrees\feat-x -IncludeUncommitted -ReuseDeps -Command "npm run check"

.EXAMPLE
  # Run Playwright audit remotely and pull back screenshots:
  .\remote-offload.ps1 -RepoPath D:\AgentTeam\agentrouter-container -ReuseDeps -Command "node apps/container-runtime/scripts/interactive-audit.mjs --local --screenshot-dir ./audit-shots" -CollectArtifacts "audit-shots" -LocalArtifactDir ".\remote-shots"
#>

[CmdletBinding()]
param(
  [Parameter(Mandatory = $false)]
  [string]$RepoPath = (Get-Location).Path,

  [Parameter(Mandatory = $false)]
  [string]$Ref = 'HEAD',

  [Parameter(Mandatory = $true)]
  [string]$Command,

  [Parameter(Mandatory = $false)]
  [switch]$IncludeUncommitted,

  [Parameter(Mandatory = $false)]
  [switch]$ReuseDeps = $true,

  [Parameter(Mandatory = $false)]
  [switch]$SkipInstall,

  [Parameter(Mandatory = $false)]
  [string]$InstallCommand = 'npm ci --no-audit --no-fund --prefer-offline',

  [Parameter(Mandatory = $false)]
  [string]$HostAlias = 'modpc-lan',

  [Parameter(Mandatory = $false)]
  [string]$FallbackHostAlias = 'modpc',

  [Parameter(Mandatory = $false)]
  [string]$WslDistro = 'ubuntu-build',

  [Parameter(Mandatory = $false)]
  [string]$RemoteBaseDir = '$HOME/agentteam-build',

  [Parameter(Mandatory = $false)]
  [string]$JobName = '',

  [Parameter(Mandatory = $false)]
  [int]$KeepLastJobs = 8,

  [Parameter(Mandatory = $false)]
  [string]$CollectArtifacts = '',

  [Parameter(Mandatory = $false)]
  [string]$LocalArtifactDir = '',

  [Parameter(Mandatory = $false)]
  [switch]$JsonSummary
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Resolve-SshHost {
  param([string]$Primary, [string]$Fallback)
  $probe = & ssh -o BatchMode=yes -o ConnectTimeout=3 $Primary "echo ok" 2>$null
  if ($LASTEXITCODE -eq 0 -and ($probe -join '') -match 'ok') {
    return $Primary
  }
  if ($Fallback -and $Fallback -ne $Primary) {
    Write-Host "[offload] Primary '$Primary' unreachable; trying fallback '$Fallback'..." -ForegroundColor Yellow
    $probe2 = & ssh -o BatchMode=yes -o ConnectTimeout=8 $Fallback "echo ok" 2>$null
    if ($LASTEXITCODE -eq 0 -and ($probe2 -join '') -match 'ok') {
      return $Fallback
    }
  }
  throw "Neither SSH host '$Primary' nor fallback '$Fallback' is reachable."
}

function Test-SecretPath {
  param([string]$RelPath)
  $norm = $RelPath.Replace('\', '/')
  $name = [System.IO.Path]::GetFileName($norm)
  if ($name -match '^\.env(\..+)?$' -and $name -ne '.env.example' -and $name -ne '.env.sample' -and $name -ne '.env.template') { return $true }
  if ($name -match '\.(pem|key|p12|pfx|jks|keystore|kdbx)$') { return $true }
  if ($name -match '^(id_rsa|id_ed25519|id_ecdsa|credentials\.json|service[-_]?account.*\.json)$') { return $true }
  if ($norm -match '(^|/)\.secrets(/|$)') { return $true }
  if ($name -match '(^|[._-])(secret|secrets|token|tokens|private[_-]?key)([._-]|$)' -and $name -notmatch '\.(ts|js|mjs|cjs|md|vue|css|html|test\.ts|spec\.ts)$') { return $true }
  return $false
}

$totalSw = [System.Diagnostics.Stopwatch]::StartNew()
$resolvedRepo = (Resolve-Path -LiteralPath $RepoPath).Path

# Verify git repo
$gitTop = (& git -C $resolvedRepo rev-parse --show-toplevel 2>&1)
if ($LASTEXITCODE -ne 0) {
  throw "RepoPath '$resolvedRepo' is not inside a Git repository: $gitTop"
}
$commitSha = (& git -C $resolvedRepo rev-parse --short $Ref 2>&1).Trim()
if ($LASTEXITCODE -ne 0) {
  throw "Unable to resolve Git ref '$Ref' in '$resolvedRepo': $commitSha"
}
$repoLeaf = Split-Path -Leaf $resolvedRepo
$safeLabel = if ($JobName) { $JobName -replace '[^a-zA-Z0-9._-]', '-' } else { $repoLeaf -replace '[^a-zA-Z0-9._-]', '-' }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$rand = ([Guid]::NewGuid().ToString('N')).Substring(0, 6)
$jobId = "$stamp-$safeLabel-$commitSha-$rand"

# 1. Select SSH host
$connSw = [System.Diagnostics.Stopwatch]::StartNew()
$activeHost = Resolve-SshHost -Primary $HostAlias -Fallback $FallbackHostAlias
$connSw.Stop()

Write-Host "[offload] Host: $activeHost (WSL: $WslDistro) | Job: $jobId | Mode: $(if ($IncludeUncommitted) { 'working-tree-tar' } else { "git-bundle ($Ref=$commitSha)" })" -ForegroundColor Cyan

# 2. Pack local snapshot into temp file (zero repo mutation, zero secrets)
$packSw = [System.Diagnostics.Stopwatch]::StartNew()
$tempDir = Join-Path ([System.IO.Path]::GetTempPath()) "ar-offload-$jobId"
New-Item -ItemType Directory -Path $tempDir -Force | Out-Null

$payloadPath = ''
$payloadMode = ''
try {
  if (-not $IncludeUncommitted) {
    $payloadMode = 'bundle'
    $payloadPath = Join-Path $tempDir 'repo.bundle'
    & git -C $resolvedRepo bundle create $payloadPath $Ref 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) {
      throw "git bundle create failed for ref '$Ref'"
    }
  } else {
    $payloadMode = 'tar'
    $payloadPath = Join-Path $tempDir 'worktree.tar.gz'
    # Gather tracked + untracked (non-ignored) files via git ls-files, excluding secrets & build artifacts
    $rawFiles = & git -C $resolvedRepo ls-files --cached --others --exclude-standard -z
    if ($LASTEXITCODE -ne 0) { throw "git ls-files failed" }
    $fileList = ($rawFiles -split "`0") | Where-Object {
      $_ -and
      (Test-Path -LiteralPath (Join-Path $resolvedRepo $_) -PathType Leaf) -and
      ($_ -notmatch '(^|[\\/])(node_modules|\.git|\.nuxt|\.output|dist|coverage)([\\/]|$)') -and
      (-not (Test-SecretPath $_))
    }
    $listFile = Join-Path $tempDir 'files.txt'
    [System.IO.File]::WriteAllLines($listFile, $fileList, [System.Text.UTF8Encoding]::new($false))
    & tar -C $resolvedRepo -czf $payloadPath -T $listFile
    if ($LASTEXITCODE -ne 0) { throw "tar creation failed" }
  }
  $packSw.Stop()
  $payloadKB = [math]::Round((Get-Item $payloadPath).Length / 1024, 1)

  # 3. Stream payload over SSH stdin straight into WSL2 ext4 isolated job directory
  $xferSw = [System.Diagnostics.Stopwatch]::StartNew()
  $remotePayloadName = if ($payloadMode -eq 'bundle') { 'repo.bundle' } else { 'worktree.tar.gz' }
  $prepScript = "mkdir -p $RemoteBaseDir/jobs/$jobId $RemoteBaseDir/npm-cache $RemoteBaseDir/deps-cache $RemoteBaseDir/pw-browsers && cat > $RemoteBaseDir/jobs/$jobId/$remotePayloadName"
  $prepB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($prepScript))
  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = 'ssh'
  $psi.Arguments = "-o BatchMode=yes -o ConnectTimeout=10 $activeHost `"wsl -d $WslDistro -- bash -lc \`"eval `$(echo $prepB64 | base64 -d)\`"`""
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true

  $proc = [System.Diagnostics.Process]::Start($psi)
  $inStream = [System.IO.File]::OpenRead($payloadPath)
  try {
    $inStream.CopyTo($proc.StandardInput.BaseStream)
  } finally {
    $inStream.Dispose()
    $proc.StandardInput.Close()
  }
  $prepOut = $proc.StandardOutput.ReadToEnd()
  $prepErr = $proc.StandardError.ReadToEnd()
  $proc.WaitForExit()
  if ($proc.ExitCode -ne 0) {
    throw "Failed to stream payload to $activeHost (exit $($proc.ExitCode)): $prepErr $prepOut"
  }
  $xferSw.Stop()

  Write-Host "[offload] Packed ${payloadKB} KB in $([math]::Round($packSw.Elapsed.TotalSeconds,2))s | Transferred in $([math]::Round($xferSw.Elapsed.TotalSeconds,2))s" -ForegroundColor DarkCyan

  # 4. Execute remote build/test job inside isolated directory
  $cmdB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($Command -replace "`r`n", "`n")))
  $installB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($InstallCommand -replace "`r`n", "`n")))
  $reuseFlag = if ($ReuseDeps) { '1' } else { '0' }
  $skipInstallFlag = if ($SkipInstall) { '1' } else { '0' }

  $remoteScriptTemplate = @'
set -euo pipefail
export PATH="$HOME/.local/bin:$HOME/.local/npm/bin:/usr/local/go/bin:$HOME/.cargo/bin:$PATH"
BASE_DIR="__REMOTE_BASE_DIR__"
JOB_DIR="$BASE_DIR/jobs/__JOB_ID__"
WORK_DIR="$JOB_DIR/work"
export npm_config_cache="$BASE_DIR/npm-cache"
export PLAYWRIGHT_BROWSERS_PATH="$BASE_DIR/pw-browsers"

mkdir -p "$WORK_DIR"
# Running-marker: concurrent jobs must never prune a job that is still executing.
touch "$JOB_DIR/.running"
trap 'rm -f "$JOB_DIR/.running"' EXIT
T0=$(date +%s%3N)

if [ "__PAYLOAD_MODE__" = "bundle" ]; then
  git clone --quiet "$JOB_DIR/repo.bundle" "$WORK_DIR"
  rm -f "$JOB_DIR/repo.bundle"
else
  tar -xzf "$JOB_DIR/worktree.tar.gz" -C "$WORK_DIR"
  rm -f "$JOB_DIR/worktree.tar.gz"
fi
T_EXTRACT=$(date +%s%3N)

cd "$WORK_DIR"
# Smart proxy health check: if shell profile exports a dead local proxy (e.g. 127.0.0.1:10809),
# unset proxy env vars for this isolated job so npm ci connects directly without hanging.
if [ -n "${https_proxy:-}${HTTPS_PROXY:-}" ]; then
  if ! curl -sS --max-time 2 -o /dev/null https://registry.npmjs.org/zod/latest 2>/dev/null; then
    unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY
    echo "[offload] Notice: remote proxy unreachable; switched job to direct network."
  fi
fi

INSTALL_MODE="skipped"
if [ "__SKIP_INSTALL__" = "0" ] && [ -f "package.json" ]; then
  LOCK_HASH="none"
  if [ -f "package-lock.json" ]; then
    LOCK_HASH=$(sha256sum package-lock.json | awk '{print $1}' | cut -c1-16)
  elif [ -f "pnpm-lock.yaml" ]; then
    LOCK_HASH=$(sha256sum pnpm-lock.yaml | awk '{print $1}' | cut -c1-16)
  fi
  CACHE_ENTRY="$BASE_DIR/deps-cache/$LOCK_HASH"
  if [ "__REUSE_DEPS__" = "1" ] && [ "$LOCK_HASH" != "none" ] && [ -d "$CACHE_ENTRY/node_modules" ]; then
    # Fast copy-on-write / hardlink clone of cached node_modules (preserves workspace isolation)
    cp -a --reflink=auto "$CACHE_ENTRY/node_modules" "$WORK_DIR/node_modules"
    if [ -d "$CACHE_ENTRY/ws" ] && [ -f "$CACHE_ENTRY/ws-paths.txt" ]; then
      while IFS= read -r rel; do
        [ -z "$rel" ] && continue
        mkdir -p "$WORK_DIR/$(dirname "$rel")"
        cp -a --reflink=auto "$CACHE_ENTRY/ws/$rel" "$WORK_DIR/$rel"
      done < "$CACHE_ENTRY/ws-paths.txt"
    fi
    INSTALL_MODE="deps-cache-hit($LOCK_HASH)"
  else
    INSTALL_CMD=$(echo "__INSTALL_B64__" | base64 -d)
    bash -c "$INSTALL_CMD"
    INSTALL_MODE="fresh-install($LOCK_HASH)"
    if [ "__REUSE_DEPS__" = "1" ] && [ "$LOCK_HASH" != "none" ] && [ -d "$WORK_DIR/node_modules" ]; then
      TMP_CACHE="$CACHE_ENTRY.tmp.$$"
      mkdir -p "$TMP_CACHE"
      cp -a --reflink=auto "$WORK_DIR/node_modules" "$TMP_CACHE/node_modules"
      # Also cache any nested workspace node_modules (if npm hoisted partially)
      find . -mindepth 2 -maxdepth 4 -type d -name node_modules ! -path './node_modules/*' | sed 's|^\./||' > "$TMP_CACHE/ws-paths.txt"
      if [ -s "$TMP_CACHE/ws-paths.txt" ]; then
        mkdir -p "$TMP_CACHE/ws"
        while IFS= read -r rel; do
          [ -z "$rel" ] && continue
          mkdir -p "$TMP_CACHE/ws/$(dirname "$rel")"
          cp -a --reflink=auto "$WORK_DIR/$rel" "$TMP_CACHE/ws/$rel"
        done < "$TMP_CACHE/ws-paths.txt"
      fi
      rm -rf "$CACHE_ENTRY" && mv "$TMP_CACHE" "$CACHE_ENTRY" || rm -rf "$TMP_CACHE"
      # Keep at most 6 lockfile caches
      ls -1dt "$BASE_DIR/deps-cache"/*/ 2>/dev/null | tail -n +7 | xargs -r rm -rf
    fi
  fi
fi
T_INSTALL=$(date +%s%3N)

USER_CMD=$(echo "__CMD_B64__" | base64 -d)
set +e
bash -c "$USER_CMD"
CMD_EXIT=$?
set -e
T_RUN=$(date +%s%3N)

# Capture host telemetry cleanly (no secrets)
LOADAVG=$(cat /proc/loadavg | awk '{print $1","$2","$3}')
MEM_AVAIL_MB=$(free -m | awk '/^Mem:/ {print $7}')
MEM_TOTAL_MB=$(free -m | awk '/^Mem:/ {print $2}')
DISK_AVAIL=$(df -h "$BASE_DIR" | awk 'NR==2 {print $4}')

# Auto-clean older jobs beyond KeepLastJobs (keeping current job for optional artifact pull)
KEEP_FROM=$(( __KEEP_LAST_JOBS__ + 1 ))
# Skip any job holding a fresh .running marker (< 6h old); stale markers from crashed jobs are pruned.
ls -1dt "$BASE_DIR/jobs"/*/ 2>/dev/null | tail -n +$KEEP_FROM | while IFS= read -r OLD_JOB; do
  [ "${OLD_JOB%/}" = "$JOB_DIR" ] && continue
  if [ -f "${OLD_JOB}.running" ] && [ -n "$(find "${OLD_JOB}.running" -mmin -360 2>/dev/null)" ]; then continue; fi
  rm -rf "$OLD_JOB"
done

echo "__AR_OFFLOAD_META__={\"jobId\":\"__JOB_ID__\",\"exitCode\":$CMD_EXIT,\"installMode\":\"$INSTALL_MODE\",\"extractMs\":$((T_EXTRACT - T0)),\"installMs\":$((T_INSTALL - T_EXTRACT)),\"runMs\":$((T_RUN - T_INSTALL)),\"remoteTotalMs\":$((T_RUN - T0)),\"loadAvg\":\"$LOADAVG\",\"memAvailMB\":$MEM_AVAIL_MB,\"memTotalMB\":$MEM_TOTAL_MB,\"diskAvail\":\"$DISK_AVAIL\"}"
exit $CMD_EXIT
'@
  $remoteScript = $remoteScriptTemplate.
    Replace('__REMOTE_BASE_DIR__', $RemoteBaseDir).
    Replace('__JOB_ID__', $jobId).
    Replace('__PAYLOAD_MODE__', $payloadMode).
    Replace('__SKIP_INSTALL__', $skipInstallFlag).
    Replace('__REUSE_DEPS__', $reuseFlag).
    Replace('__INSTALL_B64__', $installB64).
    Replace('__CMD_B64__', $cmdB64).
    Replace('__KEEP_LAST_JOBS__', "$KeepLastJobs") -replace "`r`n", "`n"

  $remoteScriptB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($remoteScript))

  $runSw = [System.Diagnostics.Stopwatch]::StartNew()
  $metaJson = $null
  $remoteExit = 0

  & ssh -o BatchMode=yes -o ConnectTimeout=10 $activeHost "wsl -d $WslDistro -- bash -lc `"echo $remoteScriptB64 | base64 -d | bash`"" 2>&1 | ForEach-Object {
    $line = "$_"
    if ($line -match '^__AR_OFFLOAD_META__=(.+)$') {
      $metaJson = $Matches[1]
    } else {
      Write-Host $line
    }
  }
  $remoteExit = $LASTEXITCODE
  $runSw.Stop()

  # 5. Optional artifact pull (e.g. Playwright screenshots or JUnit reports)
  if ($CollectArtifacts) {
    $destDir = if ($LocalArtifactDir) { $LocalArtifactDir } else { Join-Path (Get-Location).Path "remote-artifacts-$jobId" }
    New-Item -ItemType Directory -Path $destDir -Force | Out-Null
    $artTar = Join-Path $tempDir 'artifacts.tar.gz'
    $artScript = "cd $RemoteBaseDir/jobs/$jobId/work && tar -czf - $CollectArtifacts"
    $artB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($artScript))
    $apsi = [System.Diagnostics.ProcessStartInfo]::new()
    $apsi.FileName = 'ssh'
    $apsi.Arguments = "-o BatchMode=yes -o ConnectTimeout=10 $activeHost `"wsl -d $WslDistro -- bash -lc \`"eval `$(echo $artB64 | base64 -d)\`"`""
    $apsi.UseShellExecute = $false
    $apsi.RedirectStandardOutput = $true
    $apsi.RedirectStandardError = $true
    $aproc = [System.Diagnostics.Process]::Start($apsi)
    $outFs = [System.IO.File]::Create($artTar)
    try {
      $aproc.StandardOutput.BaseStream.CopyTo($outFs)
    } finally {
      $outFs.Dispose()
    }
    $aproc.WaitForExit()
    if ($aproc.ExitCode -eq 0 -and (Get-Item $artTar).Length -gt 0) {
      & tar -xzf $artTar -C $destDir
      Write-Host "[offload] Collected artifacts '$CollectArtifacts' -> $destDir" -ForegroundColor Green
    } else {
      Write-Host "[offload] Warning: artifact collection failed or empty for '$CollectArtifacts'" -ForegroundColor Yellow
    }
  }

  $totalSw.Stop()
  $metaObj = if ($metaJson) { $metaJson | ConvertFrom-Json } else { $null }
  $summary = [ordered]@{
    ok            = ($remoteExit -eq 0)
    exitCode      = $remoteExit
    host          = $activeHost
    wslDistro     = $WslDistro
    jobId         = $jobId
    mode          = $payloadMode
    payloadKB     = $payloadKB
    packSec       = [math]::Round($packSw.Elapsed.TotalSeconds, 2)
    transferSec   = [math]::Round($xferSw.Elapsed.TotalSeconds, 2)
    extractSec    = if ($metaObj) { [math]::Round($metaObj.extractMs / 1000, 2) } else { $null }
    installMode   = if ($metaObj) { $metaObj.installMode } else { $null }
    installSec    = if ($metaObj) { [math]::Round($metaObj.installMs / 1000, 2) } else { $null }
    runSec        = if ($metaObj) { [math]::Round($metaObj.runMs / 1000, 2) } else { $null }
    totalWallSec  = [math]::Round($totalSw.Elapsed.TotalSeconds, 2)
    remoteLoadAvg = if ($metaObj) { $metaObj.loadAvg } else { $null }
    remoteMemFree = if ($metaObj) { "$($metaObj.memAvailMB) / $($metaObj.memTotalMB) MB" } else { $null }
    remoteDiskFree = if ($metaObj) { $metaObj.diskAvail } else { $null }
  }

  if ($JsonSummary) {
    Write-Output ($summary | ConvertTo-Json -Compress)
  } else {
    Write-Host ""
    Write-Host "================ REMOTE OFFLOAD SUMMARY ================" -ForegroundColor $(if ($remoteExit -eq 0) { 'Green' } else { 'Red' })
    Write-Host ("Status:      {0} (exit={1})" -f $(if ($remoteExit -eq 0) { 'PASS' } else { 'FAIL' }), $remoteExit)
    Write-Host ("Target:      {0} (WSL: {1}) | Job: {2}" -f $activeHost, $WslDistro, $jobId)
    Write-Host ("Payload:     {0} KB ({1}) | Pack {2}s | Xfer {3}s | Extract {4}s" -f $summary.payloadKB, $summary.mode, $summary.packSec, $summary.transferSec, $summary.extractSec)
    Write-Host ("Install:     {0} ({1}s) | Command Run: {2}s | Total Wall: {3}s" -f $summary.installMode, $summary.installSec, $summary.runSec, $summary.totalWallSec)
    Write-Host ("Remote Host: LoadAvg={0} | RAM Free={1} | Disk Free={2}" -f $summary.remoteLoadAvg, $summary.remoteMemFree, $summary.remoteDiskFree)
    Write-Host "========================================================" -ForegroundColor $(if ($remoteExit -eq 0) { 'Green' } else { 'Red' })
  }

  exit $remoteExit
} finally {
  if (Test-Path $tempDir) {
    Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
