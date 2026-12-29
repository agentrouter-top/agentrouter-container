#!/usr/bin/env node
/**
 * Deterministic Round-Robin Vitest shard runner.
 *
 * Uses `vitest list --filesOnly` so discovery stays 100% synchronized with `vitest.config.*`,
 * sorts lexicographically, and assigns `idx % total === shardIndex` so heavy PGlite tests and
 * fast DOM/unit tests distribute evenly across shards (~1.09x spread vs ~4.2x contiguous skew).
 */
import { execFileSync, spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export function parseShardSpec(spec) {
  const m = /^(\d+)\/(\d+)$/.exec(String(spec ?? '').trim())
  if (!m) throw new Error(`Invalid --shard value: ${JSON.stringify(spec)} (expected e.g. 1/4)`)
  const index = Number(m[1])
  const total = Number(m[2])
  if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1 || index < 1 || index > total) {
    throw new Error(`Out-of-range --shard value: ${JSON.stringify(spec)}`)
  }
  return { index, total }
}

/**
 * Deterministic Round-Robin partition over lexicographically sorted test file paths.
 * Union across `1..total` equals 100% of unique input files with 0 overlap.
 */
export function selectShardFiles(files, shardIndex, totalShards) {
  if (!Number.isInteger(totalShards) || totalShards < 1) {
    throw new Error(`Invalid totalShards: ${totalShards}`)
  }
  if (!Number.isInteger(shardIndex) || shardIndex < 1 || shardIndex > totalShards) {
    throw new Error(`Invalid shardIndex: ${shardIndex}/${totalShards}`)
  }
  const uniqueSorted = [...new Set(files.map((f) => String(f).trim()).filter(Boolean))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  )
  const targetMod = shardIndex - 1
  return uniqueSorted.filter((_, idx) => idx % totalShards === targetMod)
}

function discoverVitestFiles(workspaceDir) {
  const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  const raw = execFileSync(npxBin, ['vitest', 'list', '--filesOnly'], {
    cwd: workspaceDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(line))
}

function main(argv) {
  let workspace = 'apps/container-runtime'
  let shardSpec = '1/1'
  let dryRun = false
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--workspace' && argv[i + 1]) workspace = argv[++i]
    else if (argv[i] === '--shard' && argv[i + 1]) shardSpec = argv[++i]
    else if (argv[i] === '--dry-run') dryRun = true
  }
  const { index, total } = parseShardSpec(shardSpec)
  const workspaceDir = path.resolve(process.cwd(), workspace)
  const allFiles = discoverVitestFiles(workspaceDir)
  if (allFiles.length === 0) {
    console.error(`[ci-shard] No test files discovered in ${workspace}`)
    process.exit(1)
  }
  const selected = selectShardFiles(allFiles, index, total)
  console.log(
    `[ci-shard] workspace=${workspace} shard=${index}/${total} selected=${selected.length}/${allFiles.length}`,
  )
  if (dryRun) {
    for (const f of selected) console.log(f)
    return
  }
  if (selected.length === 0) return

  const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  const res = spawnSync(npxBin, ['vitest', 'run', ...selected], {
    cwd: workspaceDir,
    stdio: 'inherit',
  })
  if (res.error) {
    console.error('[ci-shard] Failed to launch vitest:', res.error)
    process.exit(1)
  }
  process.exit(res.status ?? 1)
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectEntry) {
  main(process.argv.slice(2))
}
