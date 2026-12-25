#!/usr/bin/env node
/**
 * Automated Module Ownership, Cross-Lane Conflict & Monolith-Ceiling Guard
 *
 * Zero dependencies (Node >= 18), runs in <1s:
 *   1. Local pre-push / agent worktree check (before opening a PR)
 *   2. GitHub Actions PR gate (.github/workflows/ownership.yml)
 *
 * Usage:
 *   node scripts/check-module-ownership.mjs --repo agentrouter-container --base origin/main
 *   node scripts/check-module-ownership.mjs --repo agentrouter-container --zone viewer-doc-canvas --base origin/main
 *   node scripts/check-module-ownership.mjs --repo agentrouter-container --base origin/main --allow-shared-core
 *   node scripts/check-module-ownership.mjs --repo agentrouter-container --check-worktrees
 *   node scripts/check-module-ownership.mjs --repo agentrouter-container --validate-registry
 *
 * Rules (see MODULE_OWNERSHIP.json at the repository root):
 *   - sharedCore files need `--allow-shared-core` (PR label `coordinator-approved`).
 *   - appendOnlyBarrels (e.g. web/styles.css manifest) may only gain lines.
 *   - `--zone a,b` rejects edits outside the declared zones; without it a PR may touch at most
 *     `policy.maxZonesPerPullRequest` (default 2) zones unless `--allow-shared-core`.
 *   - Newly added .ts/.tsx/.js/.mjs/.vue/.css files exceeding `--max-lines` (default 800) emit a
 *     non-blocking informational WARN (exit 0); split by domain responsibility rather than line counts.
 *   - `--validate-registry` fails when any tracked file matches more than one zone / sharedCore / barrel.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))

function parseArgs(argv) {
  const opts = {
    ownershipFile: path.resolve(SCRIPT_DIR, '..', 'MODULE_OWNERSHIP.json'),
    repo: '',
    zone: '',
    base: 'origin/main',
    cwd: process.cwd(),
    allowSharedCore: false,
    checkWorktrees: false,
    validateRegistry: false,
    maxNewFileLines: 800,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--ownership' && argv[i + 1]) opts.ownershipFile = path.resolve(argv[++i])
    else if (a === '--repo' && argv[i + 1]) opts.repo = argv[++i]
    else if (a === '--zone' && argv[i + 1]) opts.zone = argv[++i]
    else if (a === '--base' && argv[i + 1]) opts.base = argv[++i]
    else if (a === '--cwd' && argv[i + 1]) opts.cwd = path.resolve(argv[++i])
    else if (a === '--allow-shared-core') opts.allowSharedCore = true
    else if (a === '--check-worktrees') opts.checkWorktrees = true
    else if (a === '--validate-registry') opts.validateRegistry = true
    else if (a === '--max-lines' && argv[i + 1]) opts.maxNewFileLines = Number(argv[++i])
    else {
      console.error(`[ownership] Unknown or incomplete argument: ${a}`)
      process.exit(2)
    }
  }
  return opts
}

function globToRegex(pattern) {
  const norm = pattern.replace(/\\/g, '/')
  const escaped = norm
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\u0000')
    .replace(/\*\*/g, '\u0001')
    .replace(/\*/g, '[^/]*')
    .replace(/\u0000/g, '(?:.+/)?')
    .replace(/\u0001/g, '.*')
    .replace(/<[^>]+>/g, '[^/]+')
  return new RegExp(`^${escaped}$`)
}

const regexCache = new Map()
function matchAny(filePath, patterns) {
  const norm = filePath.replace(/\\/g, '/')
  return patterns.some((p) => {
    let re = regexCache.get(p)
    if (!re) {
      re = globToRegex(p)
      regexCache.set(p, re)
    }
    return re.test(norm)
  })
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 })
}

/** NUL-delimited `git status --porcelain -z` parser (handles renames, untracked dirs, non-ASCII). */
function listWorkingTreeFiles(cwd) {
  const raw = git(cwd, ['status', '--porcelain', '-z', '--untracked-files=all']).split('\0').filter(Boolean)
  const files = []
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i]
    const status = entry.slice(0, 2)
    files.push(entry.slice(3))
    if (status.includes('R') || status.includes('C')) i += 1 // next token is the rename source
  }
  return files
}

function listChangedFiles(cwd, base) {
  const files = new Set(listWorkingTreeFiles(cwd))
  try {
    for (const f of git(cwd, ['diff', '--name-only', '-z', `${base}...HEAD`]).split('\0').filter(Boolean)) files.add(f)
  } catch (err) {
    console.error(`[ownership] WARN: cannot diff against ${base} (${String(err.message).split('\n')[0]}); using working tree only.`)
  }
  return [...files]
}

function existsInRef(cwd, ref, file) {
  try {
    git(cwd, ['cat-file', '-e', `${ref}:${file}`])
    return true
  } catch {
    return false
  }
}

/** Deleted-line count of `file` vs base (committed + uncommitted). Binary/unknown -> Infinity. */
function deletedLines(cwd, base, file) {
  let total = 0
  const sources = [['diff', '--numstat', `${base}...HEAD`, '--', file], ['diff', '--numstat', 'HEAD', '--', file]]
  for (const args of sources) {
    let out = ''
    try {
      out = git(cwd, args)
    } catch {
      continue
    }
    for (const line of out.split(/\r?\n/).filter(Boolean)) {
      const del = line.split('\t')[1]
      total += del === '-' ? Infinity : Number(del)
    }
  }
  return total
}

function loadRepoConfig(opts) {
  const schema = JSON.parse(readFileSync(opts.ownershipFile, 'utf8'))
  const repoKey = opts.repo || path.basename(opts.cwd)
  const repoCfg = schema.repositories[repoKey]
  if (!repoCfg) {
    console.error(`[ownership] Unknown repo '${repoKey}' in ${opts.ownershipFile}`)
    process.exit(2)
  }
  return { schema, repoKey, repoCfg }
}

function validateRegistry(opts) {
  const { repoKey, repoCfg } = loadRepoConfig(opts)
  const tracked = git(opts.cwd, ['ls-files', '-z']).split('\0').filter(Boolean)
  const barrels = repoCfg.appendOnlyBarrels?.paths ?? []
  const problems = []
  const unowned = []
  const zoneIds = new Set()
  for (const z of repoCfg.zones) {
    if (zoneIds.has(z.id)) problems.push(`Duplicate zone id '${z.id}'`)
    zoneIds.add(z.id)
  }
  for (const file of tracked) {
    const owners = repoCfg.zones.filter((z) => matchAny(file, z.paths)).map((z) => `zone:${z.id}`)
    if (matchAny(file, repoCfg.sharedCore.paths)) owners.push('sharedCore')
    if (matchAny(file, barrels)) owners.push('appendOnlyBarrel')
    if (owners.length > 1) problems.push(`'${file}' is owned by ${owners.length} owners: ${owners.join(', ')}`)
    if (owners.length === 0) unowned.push(file)
  }
  if (unowned.length > 0) {
    console.log(`[ownership] NOTE: ${unowned.length} tracked file(s) are not in any zone (non-fatal):`)
    for (const f of unowned.slice(0, 25)) console.log(`  - ${f}`)
    if (unowned.length > 25) console.log(`  ... and ${unowned.length - 25} more`)
  }
  if (problems.length > 0) {
    console.error(`[ownership] FAIL registry (${problems.length} problem(s)):`)
    for (const p of problems) console.error(`  - ${p}`)
    process.exit(1)
  }
  console.log(`[ownership] PASS registry: ${tracked.length} tracked file(s) vs ${repoCfg.zones.length} zone(s) for ${repoKey}, 0 overlaps.`)
}

function checkWorktreeCollisions(opts) {
  const raw = git(opts.cwd, ['worktree', 'list', '--porcelain'])
  const worktrees = []
  let current = null
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (current) worktrees.push(current)
      current = { path: line.slice('worktree '.length).trim(), branch: '(detached)' }
    } else if (line.startsWith('branch ') && current) {
      current.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '').trim()
    }
  }
  if (current) worktrees.push(current)

  const fileOwners = new Map()
  for (const wt of worktrees) {
    if (wt.branch === 'main' || wt.branch === 'master') continue
    for (const f of listChangedFiles(wt.path, opts.base)) {
      const list = fileOwners.get(f) ?? []
      list.push(`${wt.branch} (${wt.path})`)
      fileOwners.set(f, list)
    }
  }

  const collisions = [...fileOwners.entries()].filter(([, owners]) => owners.length > 1)
  if (collisions.length > 0) {
    console.error(`[ownership] FAIL: ${collisions.length} cross-worktree file collision(s) detected:`)
    for (const [file, owners] of collisions) {
      console.error(`  - ${file}\n      touched by: ${owners.join('  AND  ')}`)
    }
    process.exit(1)
  }
  console.log(`[ownership] PASS: ${worktrees.length} worktree(s) scanned, 0 file collisions.`)
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.validateRegistry) return validateRegistry(opts)
  if (opts.checkWorktrees) return checkWorktreeCollisions(opts)

  const { schema, repoKey, repoCfg } = loadRepoConfig(opts)
  const maxZones = schema.policy?.maxZonesPerPullRequest ?? 2
  const barrels = repoCfg.appendOnlyBarrels?.paths ?? []

  const changed = listChangedFiles(opts.cwd, opts.base)
  if (changed.length === 0) {
    console.log(`[ownership] PASS: no changed files vs ${opts.base}.`)
    return
  }

  const violations = []
  const warnings = []
  const touchedZones = new Set()
  const sharedCoreHits = []

  const declaredZones = opts.zone ? opts.zone.split(',').map((z) => z.trim()).filter(Boolean) : []
  const zoneIds = new Set(repoCfg.zones.map((z) => z.id))
  for (const zid of declaredZones) {
    if (!zoneIds.has(zid)) {
      console.error(`[ownership] Unknown --zone '${zid}' for repo '${repoKey}'`)
      process.exit(2)
    }
  }

  for (const file of changed) {
    const isShared = matchAny(file, repoCfg.sharedCore.paths)
    const isBarrel = matchAny(file, barrels)
    const matchingZones = repoCfg.zones.filter((z) => matchAny(file, z.paths)).map((z) => z.id)
    for (const zid of matchingZones) touchedZones.add(zid)

    if (isShared) {
      sharedCoreHits.push(file)
      if (!opts.allowSharedCore) {
        violations.push(`Shared-core file modified without --allow-shared-core / coordinator review: ${file}`)
      }
    }

    if (isBarrel && !opts.allowSharedCore && existsInRef(opts.cwd, opts.base, file)) {
      const del = deletedLines(opts.cwd, opts.base, file)
      if (del > 0) violations.push(`Append-only barrel '${file}' has ${del === Infinity ? 'binary' : del} deleted/changed line(s); only appended lines are allowed.`)
    }

    if (declaredZones.length > 0 && !isShared && !isBarrel) {
      const allowed = matchingZones.some((zid) => declaredZones.includes(zid))
      if (!allowed) {
        const actual = matchingZones.length > 0 ? matchingZones.join(', ') : 'unowned'
        violations.push(`Out-of-zone edit: '${file}' belongs to [${actual}], not declared [${declaredZones.join(', ')}]`)
      }
    }

    // Monolith advisory warning for newly added code files (non-blocking; split by domain responsibility)
    const full = path.join(opts.cwd, file)
    if (existsSync(full) && /\.(ts|tsx|js|mjs|vue|css)$/.test(file) && !existsInRef(opts.cwd, opts.base, file)) {
      const lines = readFileSync(full, 'utf8').split(/\r?\n/).length
      if (lines > opts.maxNewFileLines) {
        warnings.push(`New module '${file}' has ${lines} lines (advisory threshold: ${opts.maxNewFileLines}).`)
      }
    }
  }

  // Flag multi-zone sprawl even when --zone is omitted (PR-level CI guard)
  if (declaredZones.length === 0 && touchedZones.size > maxZones && !opts.allowSharedCore) {
    violations.push(
      `PR touches ${touchedZones.size} distinct ownership zones (${[...touchedZones].join(', ')}); max is ${maxZones}. Split into focused per-zone PRs or label 'coordinator-approved'.`,
    )
  }

  for (const w of warnings) {
    console.warn(`[ownership] WARN: ${w}`)
  }

  if (violations.length > 0) {
    console.error(`[ownership] FAIL (${violations.length} violation(s)):`)
    for (const v of violations) console.error(`  - ${v}`)
    process.exit(1)
  }

  console.log(
    `[ownership] PASS: ${changed.length} file(s), zones=[${[...touchedZones].join(', ') || 'none'}], sharedCore=${sharedCoreHits.length}${opts.allowSharedCore ? ' (shared-core/multi-zone approved)' : ''}`,
  )
}

main()
