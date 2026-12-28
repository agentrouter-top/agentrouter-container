#!/usr/bin/env node
/**
 * Curated Public Changelog Manifest Validator, PR Importer & Live Bridge Syncer.
 *
 * Usage:
 *   node scripts/sync-changelog-manifest.mjs --check
 *   node scripts/sync-changelog-manifest.mjs --from-pr <N> [--repo owner/repo] [--title "..."] [--summary "..."] [--dry-run]
 *   node scripts/sync-changelog-manifest.mjs --publish-live [--env-file path/to.env] [--dry-run]
 *
 * Guarantees:
 *   - Strict public-copy & zero-jargon gate via `sanitizePublicReleaseText(..., { strict: true })`.
 *   - Live publish ALWAYS sends `linkedSignals: []` and `resolveSignals: false` (ZERO customer popups/threads).
 *   - NEVER prints secrets, tokens, cookies, or PII.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  RELEASE_ITEM_CATEGORIES,
  findPrivateIdPrefixes,
  isPrivateAnchorId,
  parseReleaseNotes,
  sanitizePublicReleaseText,
} from '../apps/container-runtime/server/release-notes-parser.ts'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_MANIFEST_PATH = path.resolve(
  SCRIPT_DIR, '..', 'apps', 'container-runtime', 'server', 'domains', 'releases', 'releases-manifest.json',
)
const DEFAULT_GH_REPO = 'agentrouter-top/agentrouter-container'
const VALID_CATEGORIES = new Set(RELEASE_ITEM_CATEGORIES)
const RELEASE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
const ANCHOR_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/
const ISO_TZ_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
const REQUIRED_DAY1_IDS = ['rel_20261226_pr82', 'rel_20261226_pr81', 'rel_20261226_pr80', 'rel_20261226_pr78']

export const BANNED_JARGON_RULES = [
  ['同步分片', /同步分片/], ['分片', /分片/], ['chunk', /(?<![a-z0-9])chunks?(?![a-z0-9])/i],
  ['IndexedDB', /(?<![a-z0-9])indexeddb(?![a-z0-9])/i], ['ASR', /(?<![a-z0-9])asr(?![a-z0-9])/i],
  ['Diarize', /(?<![a-z0-9])diariz(?:e|ed|ing|ation)(?![a-z0-9])/i], ['Token', /(?<![a-z0-9])tokens?(?![a-z0-9])/i],
  ['通道', /通道/], ['租约', /租约/], ['沙箱', /沙箱/], ['索引', /索引/],
  ['WAV', /(?<![a-z0-9])wav(?![a-z0-9])/i], ['PCM', /(?<![a-z0-9])pcm(?![a-z0-9])/i], ['RMS', /(?<![a-z0-9])rms(?![a-z0-9])/i],
  ['端点', /端点/], ['连接器', /连接器/], ['长轮询', /长轮询/],
  ['iLink', /(?<![a-z0-9])ilink(?![a-z0-9])/i], ['Webhook', /(?<![a-z0-9])webhooks?(?![a-z0-9])/i],
  ['SSRF', /(?<![a-z0-9])ssrf(?![a-z0-9])/i], ['AES', /(?<![a-z0-9])aes(?![a-z0-9])/i],
  ['URI', /(?<![a-z0-9])uris?(?![a-z0-9])/i], ['agent://', /agent:\/\//i],
  ['Mesh', /(?<![a-z0-9])mesh(?![a-z0-9])/i], ['Gotenberg', /(?<![a-z0-9])gotenberg(?![a-z0-9])/i],
  ['PGlite', /(?<![a-z0-9])pglite(?![a-z0-9])/i], ['k3s', /(?<![a-z0-9])k3s(?![a-z0-9])/i],
].map(([label, re]) => ({ label, re }))

const INTERNAL_LEAK_RULES = [
  ['internal PR number', /\bPR\s*#?\d+\b/i],
  ['internal issue/PR ref', /(?:^|[\s（(])#\d{2,}\b/],
  ['internal repo path', /\b(?:apps|packages)\/[a-z0-9._-]+\//i],
  ['internal server path', /\bserver\/[a-z0-9._-]+\//i],
  ['internal source filename', /\b[a-z0-9_-]+\.(?:ts|tsx|mjs|cjs)\b/i],
].map(([label, re]) => ({ label, re }))

export function findBannedJargon(text) {
  const s = String(text ?? '')
  return [...BANNED_JARGON_RULES, ...INTERNAL_LEAK_RULES]
    .filter((rule) => rule.re.test(s))
    .map((rule) => rule.label)
}

function checkCopyField(value, fieldName, maxChars, errors) {
  if (typeof value !== 'string') {
    errors.push(`${fieldName}: must be a string`)
    return
  }
  try {
    sanitizePublicReleaseText(value, { maxChars, strict: true, fieldName })
  } catch (err) {
    errors.push(`${fieldName}: ${err instanceof Error ? err.message : String(err)}`)
  }
  const hits = findBannedJargon(value)
  if (hits.length > 0) errors.push(`${fieldName}: banned jargon or internal ref (${hits.join(', ')})`)
}

export function validateChangelogManifest(manifest, options = {}) {
  const { requireDay1Ids = true } = options
  const errors = []
  const releases = Array.isArray(manifest)
    ? manifest
    : manifest && typeof manifest === 'object' && Array.isArray(manifest.releases)
      ? manifest.releases
      : null
  if (!releases) return { ok: false, errors: ['Manifest must have a "releases" array'], releases: [] }
  if (!Array.isArray(manifest) && manifest.schemaVersion !== 1) {
    errors.push(`manifest.schemaVersion must be 1 (got ${JSON.stringify(manifest.schemaVersion)})`)
  }
  if (releases.length === 0) errors.push('Manifest "releases" array cannot be empty')

  const seenIds = new Set()
  const seenAnchors = new Set()
  let prevTs = Infinity
  let prevId = ''

  for (let i = 0; i < releases.length; i += 1) {
    const rel = releases[i]
    const prefix = `releases[${i}]`
    if (!rel || typeof rel !== 'object') {
      errors.push(`${prefix}: entry must be an object`)
      continue
    }
    const id = typeof rel.id === 'string' ? rel.id.trim() : ''
    if (!id || !RELEASE_ID_RE.test(id)) errors.push(`${prefix}.id: invalid release id "${rel.id}"`)
    else if (isPrivateAnchorId(id) || findPrivateIdPrefixes(id).length > 0) errors.push(`${prefix}.id: private ID prefix in "${id}"`)
    else if (seenIds.has(id)) errors.push(`${prefix}.id: duplicate release id "${id}"`)
    else seenIds.add(id)

    const label = id || prefix
    if (typeof rel.versionTag !== 'string' || !rel.versionTag.trim()) errors.push(`${label}.versionTag: required`)
    else checkCopyField(rel.versionTag, `${label}.versionTag`, 120, errors)

    if (typeof rel.publishedAt !== 'string' || !ISO_TZ_RE.test(rel.publishedAt) || Number.isNaN(Date.parse(rel.publishedAt))) {
      errors.push(`${label}.publishedAt: invalid ISO-8601 datetime "${rel.publishedAt}"`)
    } else {
      const ts = Date.parse(rel.publishedAt)
      if (ts > prevTs || (ts === prevTs && id > prevId)) {
        errors.push(`${label}.publishedAt: out of descending chronological order (${rel.publishedAt} after ${prevId})`)
      }
      prevTs = ts
      prevId = id
    }

    if (typeof rel.title !== 'string' || !rel.title.trim()) errors.push(`${label}.title: required`)
    else checkCopyField(rel.title, `${label}.title`, 200, errors)
    checkCopyField(rel.summary, `${label}.summary`, 1600, errors)

    if (rel.prNumber !== null && rel.prNumber !== undefined && (!Number.isInteger(rel.prNumber) || rel.prNumber <= 0)) {
      errors.push(`${label}.prNumber: must be positive integer or null`)
    }
    if (rel.buildHash !== null && rel.buildHash !== undefined && (typeof rel.buildHash !== 'string' || !rel.buildHash.trim() || rel.buildHash.length > 64)) {
      errors.push(`${label}.buildHash: must be non-empty string (<=64 chars) or null`)
    }
    if (rel.status !== 'published') errors.push(`${label}.status: must be "published" (got "${rel.status}")`)

    if (!Array.isArray(rel.items) || rel.items.length === 0 || rel.items.length > 100) {
      errors.push(`${label}.items: must be a non-empty array (1..100 items)`)
      continue
    }
    for (let j = 0; j < rel.items.length; j += 1) {
      const item = rel.items[j]
      const ip = `${label}.items[${j}]`
      if (!item || typeof item !== 'object') {
        errors.push(`${ip}: must be an object`)
        continue
      }
      const anchor = typeof item.anchorId === 'string' ? item.anchorId.trim() : ''
      if (!anchor || !ANCHOR_ID_RE.test(anchor)) errors.push(`${ip}.anchorId: invalid slug "${item.anchorId}"`)
      else if (isPrivateAnchorId(anchor)) errors.push(`${ip}.anchorId: forbidden private ID prefix in "${anchor}"`)
      else if (seenAnchors.has(anchor)) errors.push(`${ip}.anchorId: duplicate anchorId "${anchor}" across manifest`)
      else seenAnchors.add(anchor)

      if (!VALID_CATEGORIES.has(item.category)) errors.push(`${ip}.category: invalid "${item.category}"`)
      if (typeof item.title !== 'string' || !item.title.trim()) errors.push(`${ip}.title: required`)
      else checkCopyField(item.title, `${ip}(${anchor}).title`, 200, errors)
      checkCopyField(item.summary, `${ip}(${anchor}).summary`, 800, errors)
    }
  }

  if (requireDay1Ids) {
    for (const day1Id of REQUIRED_DAY1_IDS) {
      if (!seenIds.has(day1Id)) errors.push(`Missing required Day-1 release "${day1Id}"`)
    }
  }
  return { ok: errors.length === 0, errors, releases }
}

function formatCstVersionTag(isoTimestamp) {
  const dt = new Date(Date.parse(isoTimestamp) + 8 * 60 * 60 * 1000)
  const pad = (n) => String(n).padStart(2, '0')
  return `v${dt.getUTCFullYear()}.${pad(dt.getUTCMonth() + 1)}.${pad(dt.getUTCDate())} · ${pad(dt.getUTCHours())}:${pad(dt.getUTCMinutes())}`
}

export function buildReleaseEntryFromPr(pr, overrides = {}) {
  const prNumber = Number(pr.number)
  if (!Number.isInteger(prNumber) || prNumber <= 0) throw new Error(`Invalid PR number: ${pr.number}`)
  const bodyStr = String(pr.body ?? '')
  const parsedNotes = parseReleaseNotes(bodyStr, { prNumber, strict: true })
  if (!parsedNotes.foundSection || parsedNotes.items.length === 0) {
    throw new Error(`PR #${prNumber} does not contain a valid public-safe Release-Notes: block`)
  }
  const publishedAt = (pr.mergedAt ? new Date(pr.mergedAt).toISOString() : new Date().toISOString()).replace(/\.\d{3}Z$/, '.000Z')
  const datePart = publishedAt.slice(0, 10).replace(/-/g, '')
  const bodyTitle = bodyStr.match(/^\s*Release-Title:\s*(.+)$/im)?.[1]?.trim()
  const bodySummary = bodyStr.match(/^\s*Release-Summary:\s*(.+)$/im)?.[1]?.trim()
  const fallbackTitle = String(pr.title ?? '').replace(/^[a-z]+(?:\([^)]+\))?:\s*/i, '').replace(/\s*\(#\d+\)\s*$/, '').trim()

  const entry = {
    id: overrides.id || `rel_${datePart}_pr${prNumber}`,
    versionTag: overrides.versionTag || formatCstVersionTag(publishedAt),
    publishedAt,
    title: overrides.title || bodyTitle || fallbackTitle,
    summary: overrides.summary ?? bodySummary ?? (parsedNotes.items[0]?.summary || ''),
    prNumber,
    buildHash: pr.mergeCommit?.oid ? String(pr.mergeCommit.oid).slice(0, 7) : null,
    status: 'published',
    items: parsedNotes.items,
  }
  const check = validateChangelogManifest({ schemaVersion: 1, releases: [entry] }, { requireDay1Ids: false })
  if (!check.ok) throw new Error(`PR #${prNumber} failed public-copy gate:\n  - ${check.errors.join('\n  - ')}`)
  return entry
}

function loadEnvFileMap(envPath) {
  const map = {}
  if (!envPath || !existsSync(envPath)) return map
  for (const rawLine of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    let val = line.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1)
    map[line.slice(0, eq).trim()] = val
  }
  return map
}

export async function publishManifestLive({
  manifestPath = DEFAULT_MANIFEST_PATH,
  bridgeUrl,
  bridgeToken,
  dryRun = false,
  fetchImpl = fetch,
}) {
  const check = validateChangelogManifest(JSON.parse(readFileSync(manifestPath, 'utf8')))
  if (!check.ok) throw new Error(`Manifest failed validation before publish:\n  - ${check.errors.join('\n  - ')}`)

  const baseUrl = String(bridgeUrl ?? '').trim().replace(/\/+$/, '')
  const token = String(bridgeToken ?? '').trim()
  if (!baseUrl) throw new Error('AR_BRIDGE_URL is required for --publish-live')
  if (!dryRun && !token) throw new Error('AR_OPERATOR_TOKEN (or AR_ADMIN_TOKEN) is required for --publish-live')

  const results = []
  for (const rel of [...check.releases].reverse()) {
    const payload = {
      id: rel.id,
      versionTag: rel.versionTag,
      title: rel.title,
      summary: rel.summary,
      publishedAt: rel.publishedAt,
      prNumber: rel.prNumber ?? null,
      buildHash: rel.buildHash ?? null,
      status: 'published',
      items: rel.items,
      strictPublicCopy: true,
      linkedSignals: [],
      resolveSignals: false,
    }
    if (dryRun) {
      results.push({ id: rel.id, title: rel.title, status: 'dry-run', created: false })
      continue
    }
    const resp = await fetchImpl(`${baseUrl}/api/bridge/v1/releases`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Agent-Id': 'changelog-manifest-sync' },
      body: JSON.stringify(payload),
    })
    if (!resp.ok) {
      const errText = await resp.text().catch(() => '')
      throw new Error(`Publish failed for ${rel.id}: HTTP ${resp.status} ${errText.slice(0, 240)}`)
    }
    const body = await resp.json()
    results.push({ id: rel.id, title: rel.title, httpStatus: resp.status, created: Boolean(body.created) })
  }
  return results
}

function parseCliArgs(argv) {
  const opts = { mode: '', manifestPath: DEFAULT_MANIFEST_PATH, prNumber: null, repo: DEFAULT_GH_REPO, title: '', summary: '', envFile: '', dryRun: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--check') opts.mode = 'check'
    else if (a === '--publish-live') opts.mode = 'publish-live'
    else if (a === '--from-pr' && argv[i + 1]) { opts.mode = 'from-pr'; opts.prNumber = Number(argv[++i]) }
    else if (a.startsWith('--from-pr=')) { opts.mode = 'from-pr'; opts.prNumber = Number(a.slice('--from-pr='.length)) }
    else if (a === '--manifest' && argv[i + 1]) opts.manifestPath = path.resolve(argv[++i])
    else if (a === '--repo' && argv[i + 1]) opts.repo = argv[++i]
    else if (a === '--title' && argv[i + 1]) opts.title = argv[++i]
    else if (a === '--summary' && argv[i + 1]) opts.summary = argv[++i]
    else if (a === '--env-file' && argv[i + 1]) opts.envFile = path.resolve(argv[++i])
    else if (a === '--dry-run') opts.dryRun = true
    else { console.error(`[changelog-sync] Unknown or incomplete argument: ${a}`); process.exit(2) }
  }
  return opts
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (!opts.mode) {
    console.error('Usage: node scripts/sync-changelog-manifest.mjs --check | --from-pr <N> | --publish-live')
    process.exit(2)
  }

  if (opts.mode === 'check') {
    const res = validateChangelogManifest(JSON.parse(readFileSync(opts.manifestPath, 'utf8')))
    if (!res.ok) {
      console.error(`[changelog-sync] FAIL (${res.errors.length} error(s)):`)
      for (const e of res.errors) console.error(`  - ${e}`)
      process.exit(1)
    }
    const items = res.releases.reduce((acc, r) => acc + r.items.length, 0)
    console.log(`[changelog-sync] PASS: ${res.releases.length} releases, ${items} public-safe items (zero private IDs, zero banned jargon).`)
    return
  }

  if (opts.mode === 'from-pr') {
    if (!Number.isInteger(opts.prNumber) || opts.prNumber <= 0) {
      console.error('[changelog-sync] --from-pr requires a positive PR number')
      process.exit(2)
    }
    const rawPr = execFileSync(
      'gh',
      ['pr', 'view', String(opts.prNumber), '--repo', opts.repo, '--json', 'number,title,mergedAt,body,mergeCommit'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const entry = buildReleaseEntryFromPr(JSON.parse(rawPr), { title: opts.title || undefined, summary: opts.summary || undefined })
    const manifest = JSON.parse(readFileSync(opts.manifestPath, 'utf8'))
    const nextReleases = [...(manifest.releases ?? []).filter((r) => r.id !== entry.id), entry].sort(
      (a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt) || b.id.localeCompare(a.id),
    )
    const nextManifest = { schemaVersion: 1, releases: nextReleases }
    const check = validateChangelogManifest(nextManifest)
    if (!check.ok) {
      console.error(`[changelog-sync] FAIL after merging PR #${opts.prNumber}:\n  - ${check.errors.join('\n  - ')}`)
      process.exit(1)
    }
    if (!opts.dryRun) writeFileSync(opts.manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`, 'utf8')
    console.log(`[changelog-sync] ${opts.dryRun ? 'DRY-RUN' : 'UPDATED'}: ${entry.id} (${entry.versionTag}) — ${entry.title} [${entry.items.length} items]`)
    return
  }

  if (opts.mode === 'publish-live') {
    const env = opts.envFile ? loadEnvFileMap(opts.envFile) : {}
    const bridgeUrl = process.env.AR_BRIDGE_URL || env.AR_BRIDGE_URL || ''
    const bridgeToken =
      process.env.AR_OPERATOR_TOKEN || process.env.OPERATOR_TOKEN || process.env.AR_ADMIN_TOKEN || process.env.ADMIN_TOKEN ||
      env.AR_OPERATOR_TOKEN || env.OPERATOR_TOKEN || env.AR_ADMIN_TOKEN || env.ADMIN_TOKEN || ''
    const results = await publishManifestLive({ manifestPath: opts.manifestPath, bridgeUrl, bridgeToken, dryRun: opts.dryRun })
    const created = results.filter((r) => r.created).length
    console.log(`[changelog-sync] ${opts.dryRun ? 'DRY-RUN' : 'PUBLISHED'}: ${results.length} releases (${created} created, ${results.length - created} upserted, linkedSignals=[]).`)
    for (const r of results) console.log(`  - ${r.id} [${r.created ? 'created' : r.status || 'updated'}] ${r.title}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`[changelog-sync] ERROR: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
}
