<#
.SYNOPSIS
  Ephemeral Preview-per-PR Launcher & Teardown for agentrouter-container on modpc-lan (WSL2 ubuntu-build).

.DESCRIPTION
  Spins up an isolated, zero-collision ephemeral Container Runtime preview for any PR or local worktree
  on modpc-lan using:
    - Deterministic loopback port per PR number (18000 + (PrNumber % 14000)); boot aborts if the port is already taken
    - Isolated per-PR Docker network + ephemeral Postgres 17 (tmpfs, sub-second boot) + runtime container
      OR lightweight Node+PGlite local server mode (-Mode pglite)
    - Optional immediate Playwright click-audit (`interactive-audit.mjs`) with screenshots pulled locally
    - Clean 1-command teardown (`-Teardown`) on PR merge/close (never runs global docker prune!)

.EXAMPLE
  # Spin up ephemeral preview for PR #42 from local worktree and run Playwright audit:
  .\preview-pr.ps1 -RepoPath D:\AgentTeam\worktrees\pr-42 -PrNumber 42 -RunAudit

.EXAMPLE
  # Tear down PR #42 preview cleanly:
  .\preview-pr.ps1 -PrNumber 42 -Teardown
#>

[CmdletBinding()]
param(
  [Parameter(Mandatory = $false)]
  [string]$RepoPath = (Get-Location).Path,

  [Parameter(Mandatory = $true)]
  [int]$PrNumber,

  [Parameter(Mandatory = $false)]
  [ValidateSet('docker', 'pglite')]
  [string]$Mode = 'pglite',

  [Parameter(Mandatory = $false)]
  [string]$Recipe = 'bid-delivery-v1',

  [Parameter(Mandatory = $false)]
  [switch]$RunAudit,

  [Parameter(Mandatory = $false)]
  [switch]$Teardown,

  [Parameter(Mandatory = $false)]
  [string]$HostAlias = 'modpc-lan',

  [Parameter(Mandatory = $false)]
  [string]$WslDistro = 'ubuntu-build',

  [Parameter(Mandatory = $false)]
  [string]$RemoteBaseDir = '$HOME/agentteam-build/previews'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$port = 18000 + ($PrNumber % 14000)
$prSlug = "ar-pr-$PrNumber"

function Invoke-RemoteWsl {
  param([string]$BashScript)
  $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($BashScript -replace "`r`n", "`n")))
  & ssh -o BatchMode=yes -o ConnectTimeout=10 $HostAlias "wsl -d $WslDistro -- bash -lc `"echo $b64 | base64 -d | bash`""
  if ($LASTEXITCODE -ne 0) { throw "Remote WSL command failed (exit $LASTEXITCODE)" }
}

if ($Teardown) {
  Write-Host "[preview] Tearing down ephemeral preview for PR #$PrNumber ($prSlug, port $port)..." -ForegroundColor Yellow
  $tearScript = @"
set -euo pipefail
PR_DIR="$RemoteBaseDir/$prSlug"
if [ -f "`$PR_DIR/server.pid" ]; then
  PID=`$(cat "`$PR_DIR/server.pid" || true)
  [ -n "`$PID" ] && kill "`$PID" 2>/dev/null || true
fi
docker rm -f "${prSlug}-web" "${prSlug}-pg" 2>/dev/null || true
docker network rm "${prSlug}-net" 2>/dev/null || true
rm -rf "`$PR_DIR"
echo "[preview] Cleaned up $prSlug cleanly (zero impact on other containers/PRs)."
"@
  Invoke-RemoteWsl -BashScript $tearScript
  exit 0
}

# Reuse remote-offload.ps1 to ship clean snapshot + cached deps, then launch detached ephemeral server
$offloadScript = Join-Path $PSScriptRoot 'remote-offload.ps1'
if (-not (Test-Path $offloadScript)) {
  throw "Expected sibling script at $offloadScript"
}

Write-Host "[preview] Provisioning ephemeral preview PR #$PrNumber on ${HostAlias}:$port (mode=$Mode, recipe=$Recipe)..." -ForegroundColor Cyan

# Step 1: Ship code & warm deps into an isolated preview directory using clean git bundle
$resolvedRepo = (Resolve-Path -LiteralPath $RepoPath).Path
$tempBundle = Join-Path ([System.IO.Path]::GetTempPath()) "$prSlug.bundle"
try {
  & git -C $resolvedRepo bundle create $tempBundle HEAD 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "git bundle create failed" }

  $prepB64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(
    "mkdir -p $RemoteBaseDir/$prSlug && cat > $RemoteBaseDir/$prSlug/repo.bundle"
  ))
  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = 'ssh'
  $psi.Arguments = "-o BatchMode=yes -o ConnectTimeout=10 $HostAlias `"wsl -d $WslDistro -- bash -lc \`"eval `$(echo $prepB64 | base64 -d)\`"`""
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $proc = [System.Diagnostics.Process]::Start($psi)
  $fs = [System.IO.File]::OpenRead($tempBundle)
  try { $fs.CopyTo($proc.StandardInput.BaseStream) } finally { $fs.Dispose(); $proc.StandardInput.Close() }
  $proc.WaitForExit()
  if ($proc.ExitCode -ne 0) { throw "Bundle transfer failed" }
} finally {
  Remove-Item -LiteralPath $tempBundle -Force -ErrorAction SilentlyContinue
}

# Step 2: Boot isolated preview inside WSL2 (either PGlite lightweight or Docker+PG17)
$bootTemplate = @'
set -euo pipefail
export PATH="$HOME/.local/bin:$HOME/.local/npm/bin:/usr/local/go/bin:$PATH"
BASE="$HOME/agentteam-build"
PR_DIR="__REMOTE_BASE__/__PR_SLUG__"
WORK="$PR_DIR/work"
export npm_config_cache="$BASE/npm-cache"

# Stop any prior instance for the same PR number
if [ -f "$PR_DIR/server.pid" ]; then
  kill "$(cat "$PR_DIR/server.pid")" 2>/dev/null || true
fi
docker rm -f "__PR_SLUG__-web" "__PR_SLUG__-pg" 2>/dev/null || true
docker network rm "__PR_SLUG__-net" 2>/dev/null || true

# Never clobber a foreign listener (e.g. a different PR whose number maps to the same port)
for i in $(seq 1 10); do
  ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE '[:.]__PORT__$' || break
  if [ "$i" = "10" ]; then
    echo "Port __PORT__ is already in use by another process; refusing to start __PR_SLUG__." >&2
    exit 1
  fi
  sleep 1
done

rm -rf "$WORK"
git clone --quiet "$PR_DIR/repo.bundle" "$WORK"
rm -f "$PR_DIR/repo.bundle"
cd "$WORK"
if [ -n "${https_proxy:-}${HTTPS_PROXY:-}" ]; then
  if ! curl -sS --max-time 2 -o /dev/null https://registry.npmjs.org/zod/latest 2>/dev/null; then
    unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY
  fi
fi

# Per-preview random bridge token (never printed; stays inside this preview's process env).
BRIDGE_TOKEN="brg_preview_$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
LOCK_HASH=$(sha256sum package-lock.json | awk '{print $1}' | cut -c1-16)
CACHE_ENTRY="$BASE/deps-cache/$LOCK_HASH"
if [ -d "$CACHE_ENTRY/node_modules" ]; then
  cp -a --reflink=auto "$CACHE_ENTRY/node_modules" "$WORK/node_modules"
else
  npm ci --no-audit --no-fund --prefer-offline
fi

if [ "__MODE__" = "docker" ]; then
  docker network create "__PR_SLUG__-net" >/dev/null
  docker run -d --name "__PR_SLUG__-pg" --network "__PR_SLUG__-net" \
    --tmpfs /var/lib/postgresql/data:rw,size=256m \
    -e POSTGRES_USER=ar -e POSTGRES_PASSWORD=ar_ephemeral -e POSTGRES_DB=ar_preview \
    postgres:17-alpine >/dev/null
  docker build -q -f apps/container-runtime/Dockerfile -t "__PR_SLUG__:latest" . >/dev/null
  docker run -d --name "__PR_SLUG__-web" --network "__PR_SLUG__-net" \
    -p 127.0.0.1:__PORT__:3000 \
    -e DATABASE_URL="postgres://ar:ar_ephemeral@__PR_SLUG__-pg:5432/ar_preview" \
    -e CONTAINER_RECIPE="__RECIPE__" \
    -e BRIDGE_TOKEN="$BRIDGE_TOKEN" \
    -e AUTH_MODE="local_account" \
    -e ALLOW_DEV_SIMULATED_PAYMENT="true" \
    -e ALLOW_DEV_SELF_TOPUP="true" \
    "__PR_SLUG__:latest" >/dev/null
else
  # Lightweight PGlite-backed preview (zero Docker build time, <3s boot!)
  mkdir -p "$PR_DIR/sandbox" "$PR_DIR/pgdata"
  # Bootstrap lives INSIDE $WORK so ./apps/... and node_modules resolve relative to the script
  cat > "$WORK/.preview-start.mjs" <<'EOF'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { startContainerRuntime } from './apps/container-runtime/server/index.ts'

// PGlite serves a single connection: mirror the interactive-audit local bootstrap.
process.env.PG_POOL_MAX = '1'
const db = new PGlite(process.env.PGLITE_DATA_DIR)
await db.waitReady
const pgServer = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1' })
await pgServer.start()
const port = pgServer.getServerConn().match(/:(\d+)$/)[1]
const rt = await startContainerRuntime({
  HOST: '127.0.0.1',
  PORT: process.env.PREVIEW_PORT,
  DATABASE_URL: `postgres://postgres@127.0.0.1:${port}/postgres`,
  STORAGE_DIR: process.env.STORAGE_DIR,
  BRIDGE_TOKEN: process.env.BRIDGE_TOKEN,
  AUTH_MODE: 'local_account',
  CONTAINER_RECIPE: process.env.CONTAINER_RECIPE,
  ALLOW_DEV_SIMULATED_PAYMENT: 'true',
  ALLOW_DEV_SELF_TOPUP: 'true',
})
console.log(`[preview-ready] ${rt.baseUrl}`)
process.on('SIGTERM', async () => { await rt.close(); await pgServer.stop(); await db.close(); process.exit(0) })
EOF
  PREVIEW_PORT=__PORT__ \
  STORAGE_DIR="$PR_DIR/sandbox" \
  PGLITE_DATA_DIR="$PR_DIR/pgdata" \
  CONTAINER_RECIPE="__RECIPE__" \
  BRIDGE_TOKEN="$BRIDGE_TOKEN" \
  setsid nohup node "$WORK/.preview-start.mjs" > "$PR_DIR/server.log" 2>&1 &
  echo $! > "$PR_DIR/server.pid"
fi

# Wait for /api/health
for i in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:__PORT__/api/health" >/dev/null 2>&1; then
    echo "PREVIEW_READY=http://127.0.0.1:__PORT__"
    exit 0
  fi
  sleep 1
done
echo "Preview failed to become healthy on port __PORT__. Recent log:"
tail -n 40 "$PR_DIR/server.log" 2>/dev/null || docker logs --tail 40 "__PR_SLUG__-web" 2>/dev/null || true
exit 1
'@

$bootScript = $bootTemplate.
  Replace('__REMOTE_BASE__', $RemoteBaseDir).
  Replace('__PR_SLUG__', $prSlug).
  Replace('__MODE__', $Mode).
  Replace('__PORT__', "$port").
  Replace('__RECIPE__', $Recipe)

Invoke-RemoteWsl -BashScript $bootScript

Write-Host ""
Write-Host "[preview] Ephemeral preview for PR #$PrNumber is LIVE inside $HostAlias ($WslDistro) on port $port!" -ForegroundColor Green
Write-Host "  Local access via SSH tunnel: ssh -N -L ${port}:127.0.0.1:${port} $HostAlias   -> http://127.0.0.1:$port" -ForegroundColor Cyan
Write-Host "  Teardown when merged:        .\preview-pr.ps1 -PrNumber $PrNumber -Teardown" -ForegroundColor DarkGray

if ($RunAudit) {
  Write-Host "[preview] Running Playwright interactive-audit against http://127.0.0.1:$port ..." -ForegroundColor Cyan
  $auditScript = @"
set -euo pipefail
export PLAYWRIGHT_BROWSERS_PATH="`$HOME/agentteam-build/pw-browsers"
cd "$RemoteBaseDir/$prSlug/work"
node apps/container-runtime/scripts/interactive-audit.mjs --url "http://127.0.0.1:$port" --screenshot-dir "$RemoteBaseDir/$prSlug/shots"
"@
  Invoke-RemoteWsl -BashScript $auditScript
}
