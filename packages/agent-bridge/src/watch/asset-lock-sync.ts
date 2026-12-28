// Standalone decoupled Cloud Asset-Lock Sync Adapter for Watch (`packages/agent-bridge/src/watch/`).
// Projects locked cloud `rule` and `skill` assets strictly inside `<sandboxDir>/.agents/workspace-pack/`
// and `<sandboxDir>/AGENTS.md`, honoring `agy 1.6.4` workspace confinement, 304 ETag zero-write
// KV-cache stability, local sha256 verification, and graceful local_fallback resilience.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import {
  ASSET_BLOBS_BATCH_MAX_ITEMS,
  COGNITIVE_ASSET_SLUG_REGEX,
  LocalAssetLockFileSchema,
  RULE_BUDGET_MAX_BYTES,
  type AssetBlobsBatchItemRequest,
  type BridgeAgentProfileResponse,
  type ContainerDefinition,
  type LocalAssetLockFile,
  type ResolvedLockAssetItem,
} from '@agentrouter-top/container-protocol'
import { fetchAssetBlobsBatch, getProjectAssetLock, type AssetClientTarget } from '../client-assets.ts'
import {
  CLOUD_WORKSPACE_AGENTS_MD_FILENAME,
  ensureCloudWorkspaceAgentsMd,
  mergeCloudWorkspaceAgentsMd,
  renderManagedAgentsMdBlock,
} from './workspace-agents-md.ts'
import { withPathLock, writeTextFileAtomicIfChanged } from './workspace-pack.ts'
import {
  CLOUD_WORKSPACE_PACK_SKILLS_DIR_SEGMENTS,
  CLOUD_WORKSPACE_PACK_SKILLS_ENTRY_PATH,
  CLOUD_WORKSPACE_SKILL_FILENAME,
  CLOUD_WORKSPACE_SKILLS_DIR_SEGMENTS,
  CLOUD_WORKSPACE_SKILLS_JSON_SEGMENTS,
  cleanupLegacyStampedDuplicateIfPure,
  upsertSkillsJson,
} from './workspace-skills.ts'

export const LOCAL_ASSET_LOCK_SEGMENTS = ['.agents', 'asset-lock.json'] as const
export const CLOUD_WORKSPACE_PACK_RULES_DIR_SEGMENTS = ['.agents', 'workspace-pack', 'rules'] as const

export interface LocalAssetLockMeta {
  assetLockVersion: number
  assetLockSha256: string
}

export interface SyncProjectAssetLockOptions {
  sandboxDir: string
  projectId: string
  projectTitle?: string | null
  container?: Pick<ContainerDefinition, 'id' | 'name' | 'version' | 'branding'> | null
  agentProfile?: Pick<BridgeAgentProfileResponse, 'recipe' | 'coordinatorLabel'> | null
  client: AssetClientTarget
  fetchImpl?: typeof fetch
  requestTimeoutMs?: number
  getLockFn?: typeof getProjectAssetLock
  fetchBlobsFn?: typeof fetchAssetBlobsBatch
  onWarn?: (event: string, fields: Record<string, string | number | boolean | null | undefined>) => void
}

export interface SyncProjectAssetLockResult {
  changed: boolean
  source: 'cloud_lock' | 'local_fallback'
  activeLock: LocalAssetLockFile | null
  fetchedBlobCount: number
  writtenSkillCount: number
  removedSkillCount: number
  agentsMdWritten: boolean
  errorCode?: string
}

const sha256Hex = (content: string): string => createHash('sha256').update(content, 'utf8').digest('hex')
const assetKey = (item: Pick<ResolvedLockAssetItem, 'assetId' | 'version'>): string => `${item.assetId}@${item.version}`
const rulePriority = (item: ResolvedLockAssetItem): number =>
  typeof item.meta?.priority === 'number' && Number.isFinite(item.meta.priority) ? item.meta.priority : 100

function resolveConfinedPath(rootDir: string, ...segments: string[]): string | null {
  const root = path.resolve(rootDir)
  const target = path.resolve(root, ...segments)
  return target.startsWith(`${root}${path.sep}`) ? target : null
}

export async function readLocalAssetLockFile(
  sandboxDir: string,
  expectedProjectId?: string,
): Promise<LocalAssetLockFile | null> {
  try {
    const raw = await readFile(path.join(sandboxDir, ...LOCAL_ASSET_LOCK_SEGMENTS), 'utf8')
    const parsed = LocalAssetLockFileSchema.safeParse(JSON.parse(raw))
    if (!parsed.success || (expectedProjectId && parsed.data.projectId !== expectedProjectId)) return null
    return parsed.data
  } catch {
    return null
  }
}

export function readLocalAssetLockMetaSync(
  sandboxDir: string,
  expectedProjectId?: string,
): LocalAssetLockMeta | null {
  try {
    const raw = readFileSync(path.join(sandboxDir, ...LOCAL_ASSET_LOCK_SEGMENTS), 'utf8')
    const parsed = LocalAssetLockFileSchema.safeParse(JSON.parse(raw))
    if (!parsed.success || (expectedProjectId && parsed.data.projectId !== expectedProjectId)) return null
    return { assetLockVersion: parsed.data.lockVersion, assetLockSha256: parsed.data.lockSha256 }
  } catch {
    return null
  }
}

function makeNoopResult(
  source: 'cloud_lock' | 'local_fallback',
  activeLock: LocalAssetLockFile | null,
  errorCode?: string,
): SyncProjectAssetLockResult {
  return {
    changed: false,
    source,
    activeLock,
    fetchedBlobCount: 0,
    writtenSkillCount: 0,
    removedSkillCount: 0,
    agentsMdWritten: false,
    ...(errorCode ? { errorCode } : {}),
  }
}

async function pruneDirectoryExcept(dirPath: string, keepNames: ReadonlySet<string>, dirsOnly: boolean): Promise<number> {
  let removed = 0
  try {
    for (const entry of await readdir(dirPath, { withFileTypes: true })) {
      if (dirsOnly && !entry.isDirectory()) continue
      if (keepNames.has(entry.name)) continue
      await rm(path.join(dirPath, entry.name), { recursive: true, force: true })
      removed += 1
    }
  } catch {
    // ignore transient directory read error
  }
  return removed
}

export async function syncProjectAssetLock(
  options: SyncProjectAssetLockOptions,
): Promise<SyncProjectAssetLockResult> {
  const existingLocal = await readLocalAssetLockFile(options.sandboxDir, options.projectId)
  const getLock = options.getLockFn ?? getProjectAssetLock
  const fetchBlobs = options.fetchBlobsFn ?? fetchAssetBlobsBatch
  const reqOpts = {
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.requestTimeoutMs !== undefined ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
  }

  let lockResp: Awaited<ReturnType<typeof getProjectAssetLock>>
  try {
    lockResp = await getLock(options.client, options.projectId, existingLocal?.lockSha256 ?? null, reqOpts)
  } catch (err) {
    options.onWarn?.('asset_lock_sync_fallback', {
      projectId: options.projectId,
      reason: err instanceof Error ? err.message : String(err),
    })
    return makeNoopResult('local_fallback', existingLocal, 'network_error')
  }
  if (lockResp.status === 'not_modified') return makeNoopResult('cloud_lock', existingLocal)
  if (lockResp.status === 'fallback') return makeNoopResult('local_fallback', existingLocal)

  const lock = lockResp.lock
  const localSkillsDir = path.join(options.sandboxDir, ...CLOUD_WORKSPACE_SKILLS_DIR_SEGMENTS)
  const packSkillsDir = path.join(options.sandboxDir, ...CLOUD_WORKSPACE_PACK_SKILLS_DIR_SEGMENTS)
  const packRulesDir = path.join(options.sandboxDir, ...CLOUD_WORKSPACE_PACK_RULES_DIR_SEGMENTS)
  const skillsJsonPath = path.join(options.sandboxDir, ...CLOUD_WORKSPACE_SKILLS_JSON_SEGMENTS)
  const lockPath = path.join(options.sandboxDir, ...LOCAL_ASSET_LOCK_SEGMENTS)

  const skillItems: ResolvedLockAssetItem[] = []
  const ruleItems: ResolvedLockAssetItem[] = []
  const seenKindSlugs = new Set<string>()
  for (const item of lock.assets) {
    if (item.kind !== 'skill' && item.kind !== 'rule') continue
    if (!COGNITIVE_ASSET_SLUG_REGEX.test(item.slug)) {
      options.onWarn?.('asset_lock_invalid_slug', { projectId: options.projectId, slug: item.slug })
      return makeNoopResult('local_fallback', existingLocal, 'invalid_slug')
    }
    const ks = `${item.kind}:${item.slug}`
    if (seenKindSlugs.has(ks)) {
      options.onWarn?.('asset_lock_duplicate_slug', { projectId: options.projectId, kindSlug: ks })
      return makeNoopResult('local_fallback', existingLocal, 'duplicate_slug')
    }
    seenKindSlugs.add(ks)
    ;(item.kind === 'skill' ? skillItems : ruleItems).push(item)
  }

  // Reuse already-materialized blobs inside `<sandboxDir>/.agents/workspace-pack/` when sha256 matches
  const bodies = new Map<string, string>()
  const missingItems: ResolvedLockAssetItem[] = []
  const inspectExisting = async (item: ResolvedLockAssetItem, filePath: string | null) => {
    if (!filePath) return false
    try {
      const content = await readFile(filePath, 'utf8')
      if (sha256Hex(content) === item.sha256) {
        bodies.set(assetKey(item), content)
        return true
      }
    } catch { /* missing */ }
    return false
  }
  for (const item of skillItems) {
    const fp = resolveConfinedPath(packSkillsDir, item.slug, CLOUD_WORKSPACE_SKILL_FILENAME)
    if (!fp) return makeNoopResult('local_fallback', existingLocal, 'invalid_slug')
    if (!(await inspectExisting(item, fp))) missingItems.push(item)
  }
  for (const item of ruleItems) {
    const fp = resolveConfinedPath(packRulesDir, `${item.slug}.md`)
    if (!fp) return makeNoopResult('local_fallback', existingLocal, 'invalid_slug')
    if (!(await inspectExisting(item, fp))) missingItems.push(item)
  }

  // Selectively fetch ONLY missing blobs and verify sha256 locally BEFORE writing anything
  let fetchedBlobCount = 0
  if (missingItems.length > 0) {
    const fetchedByKey = new Map<string, { kind: string; slug: string; sha256: string; bodyMd: string }>()
    try {
      for (let i = 0; i < missingItems.length; i += ASSET_BLOBS_BATCH_MAX_ITEMS) {
        const chunk: AssetBlobsBatchItemRequest[] = missingItems
          .slice(i, i + ASSET_BLOBS_BATCH_MAX_ITEMS)
          .map((m) => ({ assetId: m.assetId, version: m.version }))
        const batch = await fetchBlobs(options.client, options.projectId, chunk, reqOpts)
        for (const blob of batch.blobs) fetchedByKey.set(`${blob.assetId}@${blob.version}`, blob)
      }
    } catch (err) {
      options.onWarn?.('asset_lock_blob_fetch_failed', {
        projectId: options.projectId,
        reason: err instanceof Error ? err.message : String(err),
      })
      return makeNoopResult('local_fallback', existingLocal, 'blob_fetch_failed')
    }
    for (const item of missingItems) {
      const key = assetKey(item)
      const blob = fetchedByKey.get(key)
      if (!blob || blob.kind !== item.kind || blob.slug !== item.slug) {
        options.onWarn?.('asset_lock_missing_blob', { projectId: options.projectId, assetId: item.assetId })
        return makeNoopResult('local_fallback', existingLocal, 'missing_blob')
      }
      const computedSha = sha256Hex(blob.bodyMd)
      if (computedSha !== item.sha256 || computedSha !== blob.sha256) {
        options.onWarn?.('asset_lock_sha256_mismatch', {
          projectId: options.projectId,
          assetId: item.assetId,
          expectedSha256: item.sha256.slice(0, 12),
          actualSha256: computedSha.slice(0, 12),
        })
        return makeNoopResult('local_fallback', existingLocal, 'blob_sha256_mismatch')
      }
      bodies.set(key, blob.bodyMd)
      fetchedBlobCount += 1
    }
  }

  // Enforce 16 KiB rule budget locally before writing
  const totalRuleBytes = ruleItems.reduce((sum, r) => sum + Buffer.byteLength(bodies.get(assetKey(r)) ?? '', 'utf8'), 0)
  if (totalRuleBytes > RULE_BUDGET_MAX_BYTES) {
    options.onWarn?.('asset_lock_rule_budget_exceeded', { projectId: options.projectId, totalRuleBytes })
    return makeNoopResult('local_fallback', existingLocal, 'rule_budget_exceeded')
  }

  // Atomically materialize skills inside `<sandboxDir>/.agents/workspace-pack/skills/`
  await mkdir(packSkillsDir, { recursive: true })
  const expectedSkillSlugs = new Set<string>()
  let writtenSkillCount = 0
  for (const item of skillItems) {
    expectedSkillSlugs.add(item.slug)
    const fp = resolveConfinedPath(packSkillsDir, item.slug, CLOUD_WORKSPACE_SKILL_FILENAME)!
    const { written } = await withPathLock(fp, () => writeTextFileAtomicIfChanged(fp, bodies.get(assetKey(item))!))
    if (written) writtenSkillCount += 1
    await cleanupLegacyStampedDuplicateIfPure(localSkillsDir, item.slug)
  }
  const removedSkillCount = await pruneDirectoryExcept(packSkillsDir, expectedSkillSlugs, true)
  await upsertSkillsJson(skillsJsonPath, CLOUD_WORKSPACE_PACK_SKILLS_ENTRY_PATH)

  // Materialize cached rule blobs & project deterministic `<sandboxDir>/AGENTS.md`
  await mkdir(packRulesDir, { recursive: true })
  const sortedRules = [...ruleItems].sort(
    (a, b) => rulePriority(a) - rulePriority(b) || a.slug.localeCompare(b.slug) || a.assetId.localeCompare(b.assetId),
  )
  const expectedRuleFiles = new Set<string>()
  for (const item of sortedRules) {
    const filename = `${item.slug}.md`
    expectedRuleFiles.add(filename)
    const fp = resolveConfinedPath(packRulesDir, filename)!
    await withPathLock(fp, () => writeTextFileAtomicIfChanged(fp, bodies.get(assetKey(item))!))
  }
  await pruneDirectoryExcept(packRulesDir, expectedRuleFiles, false)

  let agentsMdWritten = false
  if (sortedRules.length > 0) {
    const combinedRules = sortedRules.map((item) => (bodies.get(assetKey(item)) ?? '').trim()).filter(Boolean).join('\n\n')
    const agentsPath = path.join(options.sandboxDir, CLOUD_WORKSPACE_AGENTS_MD_FILENAME)
    agentsMdWritten = await withPathLock(agentsPath, async () => {
      let existingAgents: string | null = null
      try { existingAgents = await readFile(agentsPath, 'utf8') } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
      }
      const { content } = mergeCloudWorkspaceAgentsMd(existingAgents, renderManagedAgentsMdBlock(options, combinedRules))
      return (await writeTextFileAtomicIfChanged(agentsPath, content)).written
    })
  } else {
    agentsMdWritten = (await ensureCloudWorkspaceAgentsMd(options)).written
  }

  const lockChanged =
    !existingLocal || existingLocal.lockSha256 !== lock.lockSha256 || existingLocal.lockVersion !== lock.lockVersion
  const nextLock: LocalAssetLockFile = LocalAssetLockFileSchema.parse({
    schemaVersion: 1,
    projectId: lock.projectId,
    lockVersion: lock.lockVersion,
    lockSha256: lock.lockSha256,
    syncedAt: lockChanged ? new Date().toISOString() : existingLocal.syncedAt,
    pack: lock.pack,
    assets: lock.assets,
  })
  if (lockChanged) {
    await withPathLock(lockPath, () => writeTextFileAtomicIfChanged(lockPath, `${JSON.stringify(nextLock, null, 2)}\n`))
  }

  return {
    changed: lockChanged || writtenSkillCount > 0 || removedSkillCount > 0 || agentsMdWritten,
    source: 'cloud_lock',
    activeLock: nextLock,
    fetchedBlobCount,
    writtenSkillCount,
    removedSkillCount,
    agentsMdWritten,
  }
}
