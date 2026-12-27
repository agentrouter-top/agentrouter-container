// Durable per-project AgentEvents Mesh & External Ingest Inbox (`.ar-mesh-inbox.json`),
// Watch-side hop & trust clamping, PR #94 Frontdesk Reserve (`reserve_only`) wakeup deferral,
// and zero-trust `<agent_mesh_message>` / zero-prose `<external_ingest_hint>` prompt builders.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  AGENT_PULSE_SYSTEM_FROM_URI,
  AGENT_PULSE_TOPIC,
  CANONICAL_MESH_TOPICS,
  MESH_MAX_HOPS_HARD_CAP,
  MeshAttachmentRefSchema,
  MeshTrustLevelSchema,
  MeshWakeupPolicySchema,
  isProjectQuotaBlocked,
  tryParseEndpointUri,
  type MeshAttachmentRef,
  type MeshTrustLevel,
  type MeshWakeupPolicy,
  type PlatformSignal,
  type Project,
} from '@agentrouter-top/container-protocol'
import { collectRuntimeSecrets, scrubSignalText } from '../tools-signals.ts'
import {
  formatMeshInboxPromptSection,
  normalizeOfficeVerifyMeta,
  sanitizeMeshPromptText,
  type OfficeVerifySafeMeta,
} from './mesh-prompt-format.ts'
import {
  evaluatePulseItemWakeup,
  normalizeAgentPulseMeta,
  parsePulseSignalToInboxItem,
  type AgentPulseSafeMeta,
} from './pulse-inbox-format.ts'
import { renameWithRetry } from './state.ts'

export { formatMeshInboxPromptSection, type AgentPulseSafeMeta, type OfficeVerifySafeMeta }

export const WATCH_MESH_TOPICS: readonly string[] = [...CANONICAL_MESH_TOPICS]
export const MESH_INBOX_FILENAME = '.ar-mesh-inbox.json'
export const WATCH_MESH_CURSOR_FILENAME = '.ar-watch-mesh-cursor.json'
export const MAX_PENDING_MESH_ITEMS = 30
export const MAX_PROCESSED_MESH_KEYS = 500
export const MAX_MESH_DELIVERY_ATTEMPTS = 3

export interface ExternalIngestSafeFileRef {
  fileId: string
  mimeType: string
  bytes: number
  sha256Prefix: string | null
}

export interface ExternalIngestCandidateProject {
  projectId: string
  title: string
}

export interface PendingMeshInboxItem {
  kind: 'agent_mesh' | 'external_ingest'
  dedupeKey: string
  deliveryId: string | null
  signalId: string
  signalSeq: number
  topic: string
  fromUri: string
  toUri: string
  projectId: string
  traceId: string
  hopCount: number
  maxHops: number
  expectReply: boolean
  wakeupPolicy: MeshWakeupPolicy
  trustLevel: MeshTrustLevel
  /** Present ONLY for `agent_mesh` items; strictly null for `external_ingest`! */
  title: string | null
  /** Present ONLY for `agent_mesh` items; strictly null for `external_ingest`! */
  summary: string | null
  attachments: MeshAttachmentRef[]
  /** Present ONLY for `external_ingest` items (aggregate metadata ONLY — ZERO raw prose!) */
  externalMeta: {
    batchId: string | null
    sourceKind: string
    itemCount: number
    archivedFolder: string | null
    contentKindCounts: Record<string, number>
    fileRefs: ExternalIngestSafeFileRef[]
    reauthRequired?: boolean
    errorCode?: string | null
    replyEndpointId?: string | null
    replyChannelKind?: string | null
    canReplyInWechat?: boolean
    routedToPersonalInbox?: boolean
    candidateProjects?: ExternalIngestCandidateProject[]
    senderUri?: string | null
    conversationId?: string | null
  } | null
  /** Present ONLY for `system://office_verify` completion notices (aggregate numeric metrics ONLY — ZERO raw document prose!) */
  officeVerifyMeta?: OfficeVerifySafeMeta | null
  /** Present ONLY for `system://agent_pulse` situational cues (`agent.pulse.fired`) */
  agentPulseMeta?: AgentPulseSafeMeta | null
  untrustedTelemetry: true
  receivedAt: string
  attempts: number
}

export interface MeshInboxState {
  version: 1
  projectId: string
  lastSignalSeq: number
  pending: PendingMeshInboxItem[]
  processedKeys: string[]
  updatedAt: string
}

export interface WatchMeshCursorState {
  version: 1
  lastSeq: number
  updatedAt: string
}

export interface ParsedMeshSignalResult {
  item: PendingMeshInboxItem
  hopClamped: boolean
  wakeupClamped: boolean
}

export type MeshWakeupDecision =
  | 'passive_index'
  | 'deferred_quota'
  | 'wake_when_idle'
  | 'wake_urgent'

const meshInboxMutexes = new Map<string, Promise<void>>()

async function withMeshInboxLock<T>(keyPath: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(keyPath)
  const prev = meshInboxMutexes.get(key) ?? Promise.resolve()
  let release!: () => void
  const chained = prev.then(() => new Promise<void>((r) => { release = r }))
  meshInboxMutexes.set(key, chained)
  await prev
  try { return await fn() } finally {
    release()
    if (meshInboxMutexes.get(key) === chained) meshInboxMutexes.delete(key)
  }
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
  await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  await renameWithRetry(tmpPath, filePath)
}

export const getWatchMeshCursorPath = (workDir: string): string => path.join(workDir, WATCH_MESH_CURSOR_FILENAME)
export const getMeshInboxPath = (sandboxDir: string): string => path.join(sandboxDir, MESH_INBOX_FILENAME)

export async function readWatchMeshCursor(workDir: string): Promise<WatchMeshCursorState | null> {
  try {
    const parsed = JSON.parse(await readFile(getWatchMeshCursorPath(workDir), 'utf8')) as Record<string, unknown>
    const lastSeq = typeof parsed.lastSeq === 'number' && Number.isInteger(parsed.lastSeq) && parsed.lastSeq >= 0 ? parsed.lastSeq : 0
    return { version: 1, lastSeq, updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString() }
  } catch { return null }
}

export async function writeWatchMeshCursorAtomic(workDir: string, lastSeq: number, nowMs = Date.now()): Promise<WatchMeshCursorState> {
  const cursorPath = getWatchMeshCursorPath(workDir)
  return withMeshInboxLock(cursorPath, async () => {
    const existing = await readWatchMeshCursor(workDir)
    const state: WatchMeshCursorState = {
      version: 1,
      lastSeq: Math.max(existing?.lastSeq ?? 0, Math.max(0, Math.floor(lastSeq))),
      updatedAt: new Date(nowMs).toISOString(),
    }
    await writeJsonAtomic(cursorPath, state)
    return state
  })
}

const makeEmptyMeshInboxState = (projectId = ''): MeshInboxState => ({
  version: 1, projectId, lastSignalSeq: 0, pending: [], processedKeys: [], updatedAt: new Date(0).toISOString(),
})

function clampProcessedKeys(keys: readonly string[]): string[] {
  const deduped: string[] = []
  const seen = new Set<string>()
  for (const raw of keys) {
    const k = typeof raw === 'string' ? raw.trim() : ''
    if (!k || seen.has(k)) continue
    seen.add(k)
    deduped.push(k)
  }
  return deduped.length <= MAX_PROCESSED_MESH_KEYS ? deduped : deduped.slice(deduped.length - MAX_PROCESSED_MESH_KEYS)
}

const sanitizeSafeToken = (raw: unknown, fallback: string, maxLen = 64): string =>
  typeof raw === 'string'
    ? raw.replace(/[^A-Za-z0-9._:/-]/g, '').slice(0, maxLen) || fallback
    : fallback

const SAFE_ARCHIVED_FOLDER_RE =
  /^(?:01-原始资料\/外部收件|外部收件箱)\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9._-]{1,64}$/
const sanitizeArchivedFolder = (raw: unknown): string | null => {
  const s = typeof raw === 'string' ? raw.trim() : ''
  return s && !s.includes('..') && SAFE_ARCHIVED_FOLDER_RE.test(s) ? s : null
}
const sanitizeErrorCode = (raw: unknown): string | null => {
  const s = typeof raw === 'string' ? raw.trim() : ''
  return SAFE_ERROR_CODE_RE.test(s) ? s : null
}
const sanitizeCandidateTitle = (raw: unknown, secrets: readonly string[]): string => {
  const cleaned = sanitizeMeshPromptText(
    scrubSignalText(String(raw ?? ''), secrets).replace(/[\u0000-\u001f\u007f\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim(),
  )
  return !cleaned ? '未命名项目' : cleaned.length > 64 ? `${cleaned.slice(0, 63).trimEnd()}…` : cleaned
}

const readObj = (raw: unknown): Record<string, unknown> =>
  raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}

const readStr = (obj: Record<string, unknown>, key: string): string | null =>
  typeof obj[key] === 'string' && obj[key].trim().length > 0 ? obj[key].trim() : null

function extractAttachments(raw: unknown): MeshAttachmentRef[] {
  if (!Array.isArray(raw)) return []
  const out: MeshAttachmentRef[] = []
  for (const entry of raw.slice(0, 32)) {
    const parsed = MeshAttachmentRefSchema.safeParse(entry)
    if (parsed.success) out.push(parsed.data)
  }
  return out
}

function normalizeExternalMeta(
  raw: unknown,
  secrets: readonly string[] = [],
): NonNullable<PendingMeshInboxItem['externalMeta']> {
  const em = readObj(raw)
  const contentKindCounts: Record<string, number> = {}
  for (const [k, v] of Object.entries(readObj(em.contentKindCounts))) {
    const cleanKey = sanitizeSafeToken(k, '', 32)
    if (cleanKey && typeof v === 'number' && Number.isInteger(v) && v >= 0) {
      contentKindCounts[cleanKey] = v
    }
  }
  const fileRefs: ExternalIngestSafeFileRef[] = []
  if (Array.isArray(em.fileRefs)) {
    for (const ref of em.fileRefs.slice(0, 32)) {
      const r = readObj(ref)
      const fileId = sanitizeSafeToken(r.fileId, '', 128)
      if (!fileId) continue
      fileRefs.push({
        fileId,
        mimeType: sanitizeSafeToken(r.mimeType, 'application/octet-stream', 120),
        bytes: typeof r.bytes === 'number' && Number.isFinite(r.bytes) && r.bytes >= 0 ? Math.floor(r.bytes) : 0,
        sha256Prefix:
          typeof r.sha256Prefix === 'string' && /^[a-f0-9]{6,16}$/i.test(r.sha256Prefix)
            ? r.sha256Prefix.toLowerCase()
            : null,
      })
    }
  }
  const candidateProjects: ExternalIngestCandidateProject[] = []
  if (Array.isArray(em.candidateProjects)) {
    for (const rawCand of em.candidateProjects.slice(0, 8)) {
      const c = readObj(rawCand)
      const pid = sanitizeSafeToken(c.projectId, '', 128)
      if (!pid) continue
      candidateProjects.push({
        projectId: pid,
        title: sanitizeCandidateTitle(c.title, secrets),
      })
    }
  }
  const replyEndpointId = em.replyEndpointId
    ? sanitizeSafeToken(em.replyEndpointId, '', 64) || null
    : null
  const replyChannelKind = em.replyChannelKind
    ? sanitizeSafeToken(em.replyChannelKind, '', 32) || null
    : null
  const senderUri =
    typeof em.senderUri === 'string' && tryParseEndpointUri(em.senderUri) ? em.senderUri.trim() : null
  const conversationId =
    typeof em.conversationId === 'string' && /^conv:(?:dm|group):[a-f0-9]{16,32}$/.test(em.conversationId.trim())
      ? em.conversationId.trim()
      : null
  return {
    batchId: em.batchId ? sanitizeSafeToken(em.batchId, '', 64) || null : null,
    sourceKind: sanitizeSafeToken(em.sourceKind, 'external', 32),
    itemCount:
      typeof em.itemCount === 'number' && Number.isInteger(em.itemCount) && em.itemCount >= 0
        ? em.itemCount
        : fileRefs.length,
    archivedFolder: sanitizeArchivedFolder(em.archivedFolder),
    contentKindCounts,
    fileRefs,
    ...(em.reauthRequired === true ? { reauthRequired: true } : {}),
    ...(sanitizeErrorCode(em.errorCode) ? { errorCode: sanitizeErrorCode(em.errorCode) } : {}),
    ...(replyEndpointId ? { replyEndpointId } : {}),
    ...(replyChannelKind ? { replyChannelKind } : {}),
    ...(em.canReplyInWechat === true ? { canReplyInWechat: true } : {}),
    ...(em.routedToPersonalInbox === true ? { routedToPersonalInbox: true } : {}),
    ...(candidateProjects.length > 0 ? { candidateProjects } : {}),
    ...(senderUri ? { senderUri } : {}),
    ...(conversationId ? { conversationId } : {}),
  }
}

function normalizeMeshInboxState(raw: unknown, fallbackProjectId = ''): MeshInboxState {
  const obj = readObj(raw)
  const projectId = readStr(obj, 'projectId') ?? fallbackProjectId
  const lastSignalSeq =
    typeof obj.lastSignalSeq === 'number' && Number.isInteger(obj.lastSignalSeq) && obj.lastSignalSeq >= 0
      ? obj.lastSignalSeq
      : 0

  const pending: PendingMeshInboxItem[] = []
  if (Array.isArray(obj.pending)) {
    for (const rawEntry of obj.pending) {
      const e = readObj(rawEntry)
      const dedupeKey = readStr(e, 'dedupeKey')
      const signalId = readStr(e, 'signalId')
      const fromUri = readStr(e, 'fromUri')
      const toUri = readStr(e, 'toUri')
      const itemProjectId = readStr(e, 'projectId') ?? projectId
      if (!dedupeKey || !signalId || !fromUri || !toUri || !itemProjectId) continue

      const kind = e.kind === 'external_ingest' ? 'external_ingest' : 'agent_mesh'
      const trustParsed = MeshTrustLevelSchema.safeParse(e.trustLevel)
      const trustLevel: MeshTrustLevel =
        kind === 'external_ingest'
          ? 'untrusted_external'
          : trustParsed.success
            ? trustParsed.data
            : 'untrusted_external'
      const wakeParsed = MeshWakeupPolicySchema.safeParse(e.wakeupPolicy)
      let wakeupPolicy: MeshWakeupPolicy = wakeParsed.success ? wakeParsed.data : 'passive_index'
      if (trustLevel === 'untrusted_external' && wakeupPolicy === 'urgent') {
        wakeupPolicy = 'when_idle'
      }
      const hopCount =
        typeof e.hopCount === 'number' && Number.isInteger(e.hopCount) && e.hopCount >= 0 ? e.hopCount : 0
      const maxHops = Math.max(
        1,
        Math.min(
          MESH_MAX_HOPS_HARD_CAP,
          typeof e.maxHops === 'number' && Number.isInteger(e.maxHops)
            ? e.maxHops
            : MESH_MAX_HOPS_HARD_CAP,
        ),
      )

      const officeVerifyMeta =
        kind === 'agent_mesh' && fromUri === 'system://office_verify'
          ? normalizeOfficeVerifyMeta(e.officeVerifyMeta)
          : null
      const agentPulseMeta =
        kind === 'agent_mesh' && fromUri === AGENT_PULSE_SYSTEM_FROM_URI
          ? normalizeAgentPulseMeta(e.agentPulseMeta)
          : null
      if (agentPulseMeta && wakeupPolicy === 'urgent') {
        wakeupPolicy = 'when_idle'
      }

      pending.push({
        kind,
        dedupeKey,
        deliveryId: readStr(e, 'deliveryId'),
        signalId,
        signalSeq: typeof e.signalSeq === 'number' && Number.isInteger(e.signalSeq) && e.signalSeq > 0 ? e.signalSeq : 0,
        topic: readStr(e, 'topic') ?? 'agent.mesh_message',
        fromUri,
        toUri,
        projectId: itemProjectId,
        traceId: readStr(e, 'traceId') ?? `trc_${signalId}`,
        hopCount,
        maxHops,
        expectReply:
          kind === 'external_ingest' || officeVerifyMeta !== null || agentPulseMeta !== null || hopCount >= maxHops
            ? false
            : e.expectReply === true,
        wakeupPolicy,
        trustLevel,
        title:
          kind === 'agent_mesh' && !officeVerifyMeta && !agentPulseMeta ? (readStr(e, 'title') ?? '[Untitled]') : null,
        summary: kind === 'agent_mesh' && !officeVerifyMeta && !agentPulseMeta ? (readStr(e, 'summary') ?? '') : null,
        attachments: kind === 'agent_mesh' && !officeVerifyMeta && !agentPulseMeta ? extractAttachments(e.attachments) : [],
        externalMeta: kind === 'external_ingest' ? normalizeExternalMeta(e.externalMeta) : null,
        ...(officeVerifyMeta ? { officeVerifyMeta } : {}),
        ...(agentPulseMeta ? { agentPulseMeta } : {}),
        untrustedTelemetry: true,
        receivedAt: readStr(e, 'receivedAt') ?? new Date(0).toISOString(),
        attempts: typeof e.attempts === 'number' && Number.isInteger(e.attempts) && e.attempts >= 0 ? e.attempts : 0,
      })
    }
  }

  return {
    version: 1,
    projectId,
    lastSignalSeq,
    pending,
    processedKeys: Array.isArray(obj.processedKeys)
      ? clampProcessedKeys(obj.processedKeys.filter((x): x is string => typeof x === 'string'))
      : [],
    updatedAt: readStr(obj, 'updatedAt') ?? new Date(0).toISOString(),
  }
}

export async function readMeshInbox(sandboxDir: string, projectId = ''): Promise<MeshInboxState> {
  try { return normalizeMeshInboxState(JSON.parse(await readFile(getMeshInboxPath(sandboxDir), 'utf8')), projectId) }
  catch { return makeEmptyMeshInboxState(projectId) }
}
export async function readPendingMeshItems(sandboxDir: string): Promise<PendingMeshInboxItem[]> {
  return (await readMeshInbox(sandboxDir)).pending
}

/**
 * Parses an incoming `platform_signal` on mesh / external-ingest topics into a durable,
 * Watch-clamped `PendingMeshInboxItem`.
 * For `external_ingest`, ZERO raw external titles, prose, message bodies, or raw filenames are stored!
 */
export function parseMeshSignalToInboxItem(
  signal: PlatformSignal,
  options: { secrets?: readonly string[]; receivedAt?: string } = {},
): ParsedMeshSignalResult | null {
  if (!WATCH_MESH_TOPICS.includes(signal.topic)) return null
  // Strictly require top-level server-authoritative `fromUri` and `toUri` columns —
  // NEVER trust forged `payload.mesh.fromUri` / `payload.mesh.toUri` on non-mesh signals!
  const rawFromUri =
    typeof signal.fromUri === 'string' && signal.fromUri.trim().length > 0
      ? signal.fromUri.trim()
      : null
  const rawToUri =
    typeof signal.toUri === 'string' && signal.toUri.trim().length > 0
      ? signal.toUri.trim()
      : null
  if (!rawFromUri || !rawToUri) return null

  const parsedFrom = tryParseEndpointUri(rawFromUri)
  const parsedTo = tryParseEndpointUri(rawToUri)
  if (!parsedFrom || !parsedTo) return null
  if (parsedTo.kind !== 'project_agent') return null

  const targetProjectId = parsedTo.projectId
  if (signal.projectId?.trim() && signal.projectId.trim() !== targetProjectId) {
    return null
  }
  if (signal.topic === AGENT_PULSE_TOPIC) {
    return parsePulseSignalToInboxItem(signal, parsedFrom, parsedTo, options)
  }

  const payload = readObj(signal.payload)
  const meshMeta = readObj(payload.mesh)
  const fromUri = parsedFrom.uri
  const toUri = parsedTo.uri

  const rawTrust = signal.trustLevel ?? readStr(meshMeta, 'trustLevel')
  const trustParsed = MeshTrustLevelSchema.safeParse(rawTrust)
  const isReauthRequired = signal.topic === 'external.endpoint.reauth_required'
  const isExternal =
    signal.topic === 'external.ingest.batch' ||
    isReauthRequired ||
    parsedFrom.kind === 'external_source' ||
    (trustParsed.success && trustParsed.data === 'untrusted_external')

  const trustLevel: MeshTrustLevel = isExternal
    ? 'untrusted_external'
    : trustParsed.success
      ? trustParsed.data
      : parsedFrom.kind === 'platform_agent'
        ? 'trusted_platform'
        : parsedFrom.kind === 'system'
          ? 'trusted_system'
          : 'trusted_project'

  const wakeParsed = MeshWakeupPolicySchema.safeParse(
    signal.wakeupPolicy ?? readStr(meshMeta, 'wakeupPolicy'),
  )
  let wakeupPolicy: MeshWakeupPolicy = wakeParsed.success
    ? wakeParsed.data
    : isExternal
      ? 'passive_index'
      : 'when_idle'
  let wakeupClamped = false
  if (trustLevel === 'untrusted_external' && wakeupPolicy === 'urgent') {
    wakeupPolicy = 'when_idle'
    wakeupClamped = true
  }

  const rawHop =
    typeof signal.hopCount === 'number'
      ? signal.hopCount
      : typeof meshMeta.hopCount === 'number'
        ? meshMeta.hopCount
        : 0
  const hopCount = Number.isFinite(rawHop) && rawHop >= 0 ? Math.floor(rawHop) : 0
  const rawMaxHops =
    typeof signal.maxHops === 'number'
      ? signal.maxHops
      : typeof meshMeta.maxHops === 'number'
        ? meshMeta.maxHops
        : MESH_MAX_HOPS_HARD_CAP
  const maxHops = Math.max(1, Math.min(MESH_MAX_HOPS_HARD_CAP, Math.floor(rawMaxHops)))
  const rawExpectReply = meshMeta.expectReply === true
  const hopClamped =
    (hopCount >= maxHops && rawExpectReply) || rawMaxHops > MESH_MAX_HOPS_HARD_CAP
  const expectReply = isExternal || hopCount >= maxHops ? false : rawExpectReply

  const deliveryId = readStr(meshMeta, 'deliveryId')
  const traceId = signal.traceId ?? readStr(meshMeta, 'traceId') ?? `trc_${signal.id}`
  const dedupeKey = deliveryId ? `mesh_del:${deliveryId}` : `mesh_sig:${signal.id}`
  const receivedAt = options.receivedAt ?? new Date().toISOString()

  if (isExternal) {
    const secrets = collectRuntimeSecrets(options.secrets ?? [])
    const fileRefs: ExternalIngestSafeFileRef[] = isReauthRequired
      ? []
      : extractAttachments(meshMeta.attachments ?? payload.attachments)
          .filter((a) => Boolean(a.fileId || a.artifactId))
          .map((a) => ({
            fileId: sanitizeSafeToken(a.fileId ?? a.artifactId ?? '', 'unknown', 128),
            mimeType: sanitizeSafeToken(a.mimeType, 'application/octet-stream', 120),
            bytes: Math.max(0, Math.floor(a.bytes)),
            sha256Prefix: a.sha256 ? a.sha256.slice(0, 8).toLowerCase() : null,
          }))

    const sourceKind =
      parsedFrom.kind === 'external_source'
        ? parsedFrom.sourceKind
        : sanitizeSafeToken(payload.sourceKind ?? payload.endpointKind, 'external', 32)
    const itemCount = isReauthRequired
      ? 0
      : typeof payload.itemCount === 'number' && Number.isInteger(payload.itemCount) && payload.itemCount >= 0
        ? payload.itemCount
        : Math.max(1, fileRefs.length)

    return {
      item: {
        kind: 'external_ingest',
        dedupeKey,
        deliveryId,
        signalId: signal.id,
        signalSeq: signal.seq,
        topic: signal.topic,
        fromUri,
        toUri,
        projectId: targetProjectId,
        traceId,
        hopCount,
        maxHops,
        expectReply: false,
        wakeupPolicy,
        trustLevel: 'untrusted_external',
        title: null,
        summary: null,
        attachments: [],
        externalMeta: normalizeExternalMeta(
          {
            batchId: readStr(payload, 'batchId'),
            sourceKind,
            itemCount,
            archivedFolder: isReauthRequired ? null : (payload.archivedFolder ?? payload.folderPath),
            contentKindCounts: isReauthRequired ? {} : (payload.contentKindCounts ?? payload.kindCounts),
            fileRefs,
            reauthRequired: isReauthRequired,
            errorCode: isReauthRequired ? sanitizeErrorCode(payload.errorCode ?? payload.reason) : null,
            replyEndpointId: isReauthRequired ? null : (payload.replyEndpointId ?? payload.endpointId),
            replyChannelKind: isReauthRequired ? null : (payload.replyChannelKind ?? sourceKind),
            canReplyInWechat: isReauthRequired ? false : payload.canReplyInWechat === true,
            routedToPersonalInbox: isReauthRequired ? false : payload.routedToPersonalInbox === true,
            candidateProjects: isReauthRequired ? [] : payload.candidateProjects,
            senderUri: isReauthRequired ? null : (signal.senderUri ?? payload.senderUri),
            conversationId: isReauthRequired ? null : (signal.conversationId ?? payload.conversationId),
          },
          secrets,
        ),
        untrustedTelemetry: true,
        receivedAt,
        attempts: 0,
      },
      hopClamped,
      wakeupClamped,
    }
  }

  if (parsedFrom.kind === 'system' && parsedFrom.subsystem === 'office_verify') {
    const officeVerifyMeta = normalizeOfficeVerifyMeta(payload)
    if (officeVerifyMeta) {
      return {
        item: {
          kind: 'agent_mesh',
          dedupeKey,
          deliveryId,
          signalId: signal.id,
          signalSeq: signal.seq,
          topic: signal.topic,
          fromUri,
          toUri,
          projectId: targetProjectId,
          traceId,
          hopCount,
          maxHops,
          expectReply: false,
          wakeupPolicy,
          trustLevel: 'trusted_system',
          title: null,
          summary: null,
          attachments: [],
          externalMeta: null,
          officeVerifyMeta,
          untrustedTelemetry: true,
          receivedAt,
          attempts: 0,
        },
        hopClamped,
        wakeupClamped,
      }
    }
  }

  const secrets = collectRuntimeSecrets(options.secrets ?? [])
  return {
    item: {
      kind: 'agent_mesh',
      dedupeKey,
      deliveryId,
      signalId: signal.id,
      signalSeq: signal.seq,
      topic: signal.topic,
      fromUri,
      toUri,
      projectId: targetProjectId,
      traceId,
      hopCount,
      maxHops,
      expectReply,
      wakeupPolicy,
      trustLevel,
      title:
        sanitizeMeshPromptText(scrubSignalText(signal.title ?? '', secrets)).trim().slice(0, 200) ||
        '[Untitled]',
      summary: sanitizeMeshPromptText(scrubSignalText(signal.summary ?? '', secrets))
        .trim()
        .slice(0, 1000),
      attachments: extractAttachments(meshMeta.attachments ?? payload.attachments),
      externalMeta: null,
      untrustedTelemetry: true,
      receivedAt,
      attempts: 0,
    },
    hopClamped,
    wakeupClamped,
  }
}

export function evaluateMeshItemWakeup(
  item: Pick<PendingMeshInboxItem, 'wakeupPolicy' | 'trustLevel'> & {
    topic?: string
    agentPulseMeta?: AgentPulseSafeMeta | null
  },
  project: Pick<Project, 'deliveryReleaseMode' | 'usageSummary'>,
): MeshWakeupDecision {
  if (item.topic === AGENT_PULSE_TOPIC || item.agentPulseMeta) {
    return evaluatePulseItemWakeup(item, project)
  }
  if (item.wakeupPolicy === 'passive_index') return 'passive_index'

  const isManualRelease = project.deliveryReleaseMode === 'manual_release'
  const quotaBlocked = isProjectQuotaBlocked(project)
  const workerQuotaState = project.usageSummary?.laneQuota?.workerQuotaState
  const isReserveOrExhausted =
    workerQuotaState === 'reserve_only' || workerQuotaState === 'exhausted' || quotaBlocked

  if (item.trustLevel === 'untrusted_external') {
    return isManualRelease || isReserveOrExhausted ? 'deferred_quota' : 'wake_when_idle'
  }
  if (item.wakeupPolicy === 'urgent') {
    if (item.trustLevel === 'trusted_platform' || item.trustLevel === 'trusted_system') {
      return isManualRelease || quotaBlocked ? 'deferred_quota' : 'wake_urgent'
    }
    return isManualRelease || isReserveOrExhausted ? 'deferred_quota' : 'wake_urgent'
  }
  return isManualRelease || isReserveOrExhausted ? 'deferred_quota' : 'wake_when_idle'
}

export function hasWakeableMeshItems(
  items: readonly Pick<PendingMeshInboxItem, 'wakeupPolicy' | 'trustLevel'>[],
  project: Pick<Project, 'deliveryReleaseMode' | 'usageSummary'>,
): boolean {
  return items.some((item) => {
    const decision = evaluateMeshItemWakeup(item, project)
    return decision === 'wake_when_idle' || decision === 'wake_urgent'
  })
}

export async function enqueueMeshItemAtomic(
  sandboxDir: string,
  item: PendingMeshInboxItem,
  nowMs = Date.now(),
): Promise<{ enqueued: boolean; reason?: 'duplicate'; state: MeshInboxState }> {
  const inboxPath = getMeshInboxPath(sandboxDir)
  return withMeshInboxLock(inboxPath, async () => {
    const state = await readMeshInbox(sandboxDir, item.projectId)
    if (
      state.processedKeys.includes(item.dedupeKey) ||
      state.pending.some((p) => p.dedupeKey === item.dedupeKey)
    ) {
      return { enqueued: false, reason: 'duplicate', state }
    }
    const nextPending = [...state.pending, item]
    const nextProcessed = [...state.processedKeys]
    while (nextPending.length > MAX_PENDING_MESH_ITEMS) {
      const evicted = nextPending.shift()
      if (evicted) nextProcessed.push(evicted.dedupeKey)
    }
    const nextState: MeshInboxState = {
      version: 1,
      projectId: state.projectId || item.projectId,
      lastSignalSeq: Math.max(state.lastSignalSeq, item.signalSeq),
      pending: nextPending,
      processedKeys: clampProcessedKeys(nextProcessed),
      updatedAt: new Date(nowMs).toISOString(),
    }
    await writeJsonAtomic(inboxPath, nextState)
    return { enqueued: true, state: nextState }
  })
}

export async function markMeshItemsConsumedAtomic(
  sandboxDir: string,
  dedupeKeys: readonly string[],
  nowMs = Date.now(),
): Promise<MeshInboxState> {
  const inboxPath = getMeshInboxPath(sandboxDir)
  const keySet = new Set(dedupeKeys.map((k) => k.trim()).filter(Boolean))
  return withMeshInboxLock(inboxPath, async () => {
    const state = await readMeshInbox(sandboxDir)
    if (keySet.size === 0) return state
    const nextState: MeshInboxState = {
      ...state,
      pending: state.pending.filter((item) => !keySet.has(item.dedupeKey)),
      processedKeys: clampProcessedKeys([...state.processedKeys, ...keySet]),
      updatedAt: new Date(nowMs).toISOString(),
    }
    await writeJsonAtomic(inboxPath, nextState)
    return nextState
  })
}

export async function recordMeshItemAttemptAtomic(
  sandboxDir: string,
  dedupeKeys: readonly string[],
  nowMs = Date.now(),
): Promise<{ state: MeshInboxState; dropped: PendingMeshInboxItem[] }> {
  const inboxPath = getMeshInboxPath(sandboxDir)
  const keySet = new Set(dedupeKeys.map((k) => k.trim()).filter(Boolean))
  return withMeshInboxLock(inboxPath, async () => {
    const state = await readMeshInbox(sandboxDir)
    if (keySet.size === 0) return { state, dropped: [] }
    const nextPending: PendingMeshInboxItem[] = []
    const dropped: PendingMeshInboxItem[] = []
    const nextProcessed = [...state.processedKeys]
    for (const item of state.pending) {
      if (!keySet.has(item.dedupeKey)) {
        nextPending.push(item)
        continue
      }
      const updated = { ...item, attempts: item.attempts + 1 }
      if (updated.attempts >= MAX_MESH_DELIVERY_ATTEMPTS) {
        dropped.push(updated)
        nextProcessed.push(updated.dedupeKey)
      } else {
        nextPending.push(updated)
      }
    }
    const nextState: MeshInboxState = {
      ...state,
      pending: nextPending,
      processedKeys: clampProcessedKeys(nextProcessed),
      updatedAt: new Date(nowMs).toISOString(),
    }
    await writeJsonAtomic(inboxPath, nextState)
    return { state: nextState, dropped }
  })
}
