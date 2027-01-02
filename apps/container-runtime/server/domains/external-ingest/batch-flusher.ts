// External Ingest Batch Flusher (`batch-flusher.ts`):
// Archives staged batch items into `sandbox_files` (`01-原始资料/外部收件/...`) or Personal Space
// (`外部收件箱/...`), generates concise `00_收件摘要.md` manifests, refreshes 0-token `dir-index`,
// emits ONE zero-prose `external.ingest.batch` mesh event, and sends best-effort connector receipts.
import type { Pool } from 'pg'
import {
  computeDmConversationId,
  formatWechatHumanUri,
  tryParseEndpointUri,
} from '@agentrouter-top/container-protocol'
import type {
  ExternalEndpointKind,
  ExternalIngestContentKind,
  ExternalIngestTargetKind,
  ExternalIngestWakeupPolicy,
} from '../../../../../packages/container-protocol/src/external-ingest.ts'
import type { SandboxStorage } from '../../storage.ts'
import type { ContainerStore } from '../../store.ts'
import { buildProjectDirectoryIndex } from '../spaces/dir-index-builder.ts'
import {
  parseProjectIdFromTargetUri,
  type ChannelAuthority,
} from './channel-authority.ts'
import type {
  EmitExternalMeshEventFn,
  ExternalEndpointRecord,
  ExternalIngestMeshAttachment,
  IngestConnector,
} from './connector-types.ts'
import {
  buildArchiveFilePath,
  buildArchiveFolderPath,
  buildSourceEndpointUri,
  buildTargetEndpointUri,
} from './ingest-router.ts'
import { mapExternalEndpointRecord } from './lease-manager.ts'
import { appendWechatTimelineEvent } from './wechat-timeline-sync.ts'

export interface FlushBatchResult {
  batchId: string
  endpointId: string
  ownerSubject: string
  targetKind: ExternalIngestTargetKind
  targetProjectId: string | null
  archivedFolder: string
  archivedPaths: string[]
  archivedItems: Array<{
    itemId: string
    fileId: string
    path: string
    filename: string
    mimeType: string
    bytes: number
    sha256: string
    contentKind: ExternalIngestContentKind
  }>
  meshSignalId: string | null
  directoryIndexSignature: string | null
  receiptSent: boolean
}

export interface BatchFlusherDeps {
  pool: Pool
  store: ContainerStore
  storage: SandboxStorage
  emitMeshEvent?: EmitExternalMeshEventFn
  maxProjectStorageBytes: number
  maxUploadBytes: number
  nowFn: () => Date
  getConnector: (kind: ExternalEndpointKind) => IngestConnector | undefined
  decryptEndpointCredentials: (endpoint: ExternalEndpointRecord) => Record<string, unknown> | null
  channelAuthority?: ChannelAuthority
}

const CONTENT_KIND_LABELS: Readonly<Record<ExternalIngestContentKind, string>> = Object.freeze({
  text: '文本笔记',
  image: '图片',
  voice: '语音',
  file: '文件附件',
  video: '视频',
  url_article: '网页正文',
  meeting_transcript: '会议纪要',
})

function parseJsonObject(val: unknown): Record<string, unknown> {
  if (val && typeof val === 'object' && !Array.isArray(val)) return val as Record<string, unknown>
  if (typeof val === 'string' && val.trim()) {
    try {
      const parsed = JSON.parse(val)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // ignore
    }
  }
  return {}
}

function buildBatchManifestMarkdown(input: {
  sourceKind: ExternalEndpointKind
  capturedAt: Date
  items: ReadonlyArray<{ filename: string; contentKind: ExternalIngestContentKind; bytes: number }>
}): string {
  const lines = [
    '# 外部收件摘要',
    '',
    `- 收件时间：${input.capturedAt.toISOString().replace('T', ' ').slice(0, 16)} UTC`,
    `- 收件渠道：${input.sourceKind}`,
    `- 收录数量：${input.items.length} 项`,
    '',
    '| 序号 | 类型 | 文件名 | 大小 |',
    '| ---: | --- | --- | ---: |',
  ]
  for (let i = 0; i < input.items.length; i += 1) {
    const it = input.items[i]!
    const sizeLabel =
      it.bytes >= 1024 * 1024
        ? `${(it.bytes / (1024 * 1024)).toFixed(1)} MB`
        : it.bytes >= 1024
          ? `${(it.bytes / 1024).toFixed(1)} KB`
          : `${it.bytes} B`
    lines.push(
      `| ${i + 1} | ${CONTENT_KIND_LABELS[it.contentKind]} | \`${it.filename.replace(/[`|]/g, '_')}\` | ${sizeLabel} |`,
    )
  }
  lines.push('')
  return lines.join('\n')
}

export async function executeClaimedBatchFlush(
  deps: BatchFlusherDeps,
  batchId: string,
): Promise<FlushBatchResult | null> {
  const { pool, store, storage } = deps
  const batchRes = await pool.query(`SELECT * FROM external_ingest_batches WHERE id = $1`, [batchId])
  const batchRow = batchRes.rows[0]
  if (!batchRow) return null

  const endpointId = String(batchRow.endpoint_id)
  const ownerSubject = String(batchRow.owner_subject)
  const targetProjectId = batchRow.target_project_id ? String(batchRow.target_project_id) : null
  const targetKind: ExternalIngestTargetKind = targetProjectId ? 'project' : 'personal_space'

  const epRes = await pool.query(`SELECT * FROM external_endpoints WHERE id = $1`, [endpointId])
  if (!epRes.rows[0]) {
    await pool.query(
      `UPDATE external_ingest_batches SET status = 'failed', updated_at = NOW() WHERE id = $1`,
      [batchId],
    )
    return null
  }
  const endpoint = mapExternalEndpointRecord(epRes.rows[0])
  const itemsRes = await pool.query(
    `SELECT * FROM external_ingest_items WHERE batch_id = $1 AND status = 'staged' ORDER BY created_at ASC`,
    [batchId],
  )
  const now = deps.nowFn()
  const folderPath = buildArchiveFolderPath({ targetKind, sourceKind: endpoint.kind, batchId, now })

  const archivedItems: FlushBatchResult['archivedItems'] = []
  const archivedPaths: string[] = []
  const attachments: ExternalIngestMeshAttachment[] = []
  const kindCounts: Partial<Record<ExternalIngestContentKind, number>> = {}
  let routingFallbackReason: string | null = null
  let itemWakeupOverride: 'passive_index' | 'when_idle' | null = null
  let batchSenderUri: string | null = null
  const textExcerpts: string[] = []

  try {
    for (let i = 0; i < itemsRes.rows.length; i += 1) {
      const row = itemsRes.rows[i]!
      const itemId = String(row.id)
      const stagingKey = String(row.storage_rel_path ?? '')
      const sha256 = String(row.sha256)
      const mimeType = String(row.mime_type)
      const contentKind = String(row.content_kind) as ExternalIngestContentKind
      const meta = parseJsonObject(row.raw_meta_json)
      const origFilename = typeof meta.filename === 'string' && meta.filename ? meta.filename : 'item.bin'
      if (!routingFallbackReason && typeof meta.fallbackReason === 'string' && meta.fallbackReason) {
        routingFallbackReason = meta.fallbackReason
      }
      if (!batchSenderUri && typeof meta.senderUri === 'string' && tryParseEndpointUri(meta.senderUri)) {
        batchSenderUri = meta.senderUri.trim()
      }
      if (meta.wakeupPolicyOverride === 'when_idle') {
        itemWakeupOverride = 'when_idle'
      } else if (!itemWakeupOverride && meta.wakeupPolicyOverride === 'passive_index') {
        itemWakeupOverride = 'passive_index'
      }

      const data = await storage.readStoredFile(stagingKey, sha256)
      if (contentKind === 'text' && textExcerpts.length < 3 && data.byteLength <= 64 * 1024) {
        const rawText = Buffer.from(data).toString('utf8').trim()
        if (rawText) textExcerpts.push(rawText.slice(0, 600))
      }
      const { relativePath, filename } = buildArchiveFilePath({
        folderPath,
        indexOneBased: i + 1,
        safeFilename: origFilename,
      })

      // Neutralize control-plane mesh attachment label so ZERO attacker-controlled external titles
      // or untrusted raw filenames can ever enter `platform_signals` / `<external_ingest_hint>`!
      const safeExtMatch = filename.match(/(\.[a-zA-Z0-9]{1,10})$/)
      const neutralAttachmentName = `${String(i + 1).padStart(2, '0')}_${contentKind}${safeExtMatch?.[1]?.toLowerCase() ?? '.bin'}`

      let archivedFileId: string
      let finalPath: string
      if (targetProjectId) {
        const uploaded = await store.uploadFile({
          projectId: targetProjectId,
          expectedSubject: ownerSubject,
          area: 'inputs',
          lifecycleBucket: 'input',
          relativePath,
          filename,
          mimeType,
          uploadedBy: 'customer',
          data,
          expectedSha256: sha256,
          ...(deps.maxProjectStorageBytes > 0
            ? { maxProjectStorageBytes: deps.maxProjectStorageBytes }
            : {}),
        })
        archivedFileId = uploaded.id
        finalPath = uploaded.path
        attachments.push({
          kind: 'sandbox_file',
          fileId: uploaded.id,
          projectId: targetProjectId,
          relPath: folderPath,
          filename: neutralAttachmentName,
          mimeType: uploaded.mimeType,
          bytes: uploaded.bytes,
          sha256: uploaded.sha256,
        })
      } else {
        const uploaded = await store.uploadSpaceFile({
          scope: 'shared_customer',
          ownerSubject,
          relativePath,
          filename,
          mimeType,
          uploadedBy: 'customer',
          tags: ['external_ingest', endpoint.kind],
          data,
          expectedSha256: sha256,
          maxFileBytes: deps.maxUploadBytes,
        })
        archivedFileId = uploaded.id
        finalPath = uploaded.path
        attachments.push({
          kind: 'space_file',
          fileId: uploaded.id,
          relPath: folderPath,
          filename: neutralAttachmentName,
          mimeType: uploaded.mimeType,
          bytes: uploaded.sizeBytes,
          sha256: uploaded.sha256,
        })
      }

      await pool.query(
        `UPDATE external_ingest_items SET status = 'archived', archived_file_id = $2, storage_rel_path = $3 WHERE id = $1`,
        [itemId, archivedFileId, finalPath],
      )
      await storage.deleteStoredFile(stagingKey).catch(() => {})

      archivedPaths.push(finalPath)
      kindCounts[contentKind] = (kindCounts[contentKind] ?? 0) + 1
      archivedItems.push({
        itemId,
        fileId: archivedFileId,
        path: finalPath,
        filename,
        mimeType,
        bytes: data.byteLength,
        sha256,
        contentKind,
      })
    }

    // Generate concise plain-Chinese `00_收件摘要.md` manifest for multi-item batches
    if (archivedItems.length > 1) {
      const manifestBytes = Buffer.from(
        buildBatchManifestMarkdown({ sourceKind: endpoint.kind, capturedAt: now, items: archivedItems }),
        'utf8',
      )
      const manifestRelPath = `${folderPath}/00_收件摘要.md`
      if (targetProjectId) {
        const uploaded = await store.uploadFile({
          projectId: targetProjectId,
          expectedSubject: ownerSubject,
          area: 'inputs',
          lifecycleBucket: 'input',
          relativePath: manifestRelPath,
          filename: '00_收件摘要.md',
          mimeType: 'text/markdown; charset=utf-8',
          uploadedBy: 'customer',
          data: manifestBytes,
        })
        archivedPaths.unshift(uploaded.path)
      } else {
        const uploaded = await store.uploadSpaceFile({
          scope: 'shared_customer',
          ownerSubject,
          relativePath: manifestRelPath,
          filename: '00_收件摘要.md',
          mimeType: 'text/markdown; charset=utf-8',
          uploadedBy: 'customer',
          tags: ['external_ingest', endpoint.kind, 'manifest'],
          data: manifestBytes,
        })
        archivedPaths.unshift(uploaded.path)
      }
    }

    // Automatic 0-token `dir-index` refresh for project targets
    let directoryIndexSignature: string | null = null
    let targetProjectTitle: string | null = null
    let meshTargetProjectId: string | null = targetProjectId
    let meshToUri = buildTargetEndpointUri(targetProjectId, ownerSubject)
    let routedToPersonalInbox = false
    let candidateProjects: Array<{ projectId: string; title: string }> | undefined
    let agentTargetDeferred = false

    const isProjectDeferredForWakeup = (
      proj: {
        deliveryReleaseMode?: string | null
        usageSummary?: {
          blocked?: boolean
          laneQuota?: { workerQuotaState?: string | null } | null
        } | null
      } | null,
    ): boolean => {
      if (!proj) return false
      if (proj.deliveryReleaseMode === 'manual_release') return true
      if (proj.usageSummary?.blocked) return true
      const qState = proj.usageSummary?.laneQuota?.workerQuotaState
      return qState === 'reserve_only' || qState === 'exhausted'
    }

    if (targetProjectId) {
      const proj = await store.getProjectOrThrow(targetProjectId, ownerSubject).catch(() => null)
      targetProjectTitle = proj?.title ?? null
      agentTargetDeferred = isProjectDeferredForWakeup(proj)
      // Preserve custom role from endpoint.defaultTargetUri if it targets this exact project
      const boundTarget = parseProjectIdFromTargetUri(endpoint.defaultTargetUri)
      if (boundTarget && boundTarget.projectId === targetProjectId && endpoint.defaultTargetUri) {
        meshToUri = endpoint.defaultTargetUri
      }
      const projectFiles = await store.listProjectFiles(targetProjectId)
      directoryIndexSignature = buildProjectDirectoryIndex({
        projectId: targetProjectId,
        files: projectFiles,
        hideWorking: false,
      }).filesSignature
    } else if (endpoint.kind === 'wechat_ilink' && deps.channelAuthority) {
      // Multi-project / unpinned Personal Inbox archival: wake user's most recently updated active
      // project Frontdesk as personal concierge without polluting any project's file tree!
      routedToPersonalInbox = true
      const activeProjects = await deps.channelAuthority.listActiveProjectsForSubject(ownerSubject, 8)
      if (activeProjects.length > 0) {
        const concierge = activeProjects[0]!
        meshTargetProjectId = concierge.projectId
        meshToUri = buildTargetEndpointUri(concierge.projectId, ownerSubject)
        candidateProjects = activeProjects.map((p) => ({
          projectId: p.projectId,
          title: p.title,
        }))
        const conciergeProj = await store
          .getProjectOrThrow(concierge.projectId, ownerSubject)
          .catch(() => null)
        agentTargetDeferred = isProjectDeferredForWakeup(conciergeProj)
      }
    }

    // Safe wakeup clamping (never 'urgent' unless explicitly opted-in)
    let effectiveWakeup: ExternalIngestWakeupPolicy = itemWakeupOverride ?? endpoint.wakeupPolicy
    if (effectiveWakeup === 'urgent' && endpoint.config.allowUrgentWakeup !== true) {
      effectiveWakeup = 'when_idle'
    }

    const canReplyInWechat = Boolean(
      endpoint.kind === 'wechat_ilink' &&
        deps.channelAuthority?.hasValidReplyWindow(endpoint, now.getTime()),
    )

    if (!batchSenderUri && endpoint.kind === 'wechat_ilink') {
      const creds = deps.decryptEndpointCredentials(endpoint)
      const rawUserId =
        typeof creds?.ilink_user_id === 'string'
          ? creds.ilink_user_id.trim()
          : typeof creds?.ilinkUserId === 'string'
            ? creds.ilinkUserId.trim()
            : ''
      if (rawUserId) {
        batchSenderUri = formatWechatHumanUri(rawUserId)
      }
    }
    const batchConversationId =
      batchSenderUri && tryParseEndpointUri(meshToUri)
        ? computeDmConversationId(meshToUri, batchSenderUri)
        : null

    // Emit ONE zero-prose `external.ingest.batch` mesh event via decoupled callback
    let meshSignalId: string | null = null
    if (deps.emitMeshEvent && archivedItems.length > 0) {
      const emitted = await deps.emitMeshEvent({
        fromUri: buildSourceEndpointUri(ownerSubject, endpoint.kind, endpoint.id),
        toUri: meshToUri,
        topic: 'external.ingest.batch',
        severity: 'info',
        title: `外部收件已归档（${archivedItems.length} 项）`,
        summary: `来源 ${endpoint.kind}，共归档 ${archivedItems.length} 项资料至 ${folderPath}`,
        payload: {
          batchId,
          endpointId: endpoint.id,
          sourceKind: endpoint.kind,
          targetKind,
          targetProjectId,
          archivedFolder: folderPath,
          itemCount: archivedItems.length,
          kindCounts,
          routingFallbackReason,
          ...(endpoint.kind === 'wechat_ilink'
            ? {
                replyEndpointId: endpoint.id,
                replyChannelKind: endpoint.kind,
                canReplyInWechat,
                routedToPersonalInbox,
                ...(batchSenderUri ? { senderUri: batchSenderUri } : {}),
                ...(batchConversationId ? { conversationId: batchConversationId } : {}),
                ...(candidateProjects && candidateProjects.length > 0 ? { candidateProjects } : {}),
              }
            : {}),
        },
        attachments: attachments.slice(0, 32),
        wakeupPolicy: effectiveWakeup,
        allowUrgentWakeup: endpoint.config.allowUrgentWakeup === true,
        trustLevel: 'untrusted_external',
        ownerSubject,
        targetProjectId: meshTargetProjectId,
        ...(batchSenderUri ? { senderUri: batchSenderUri } : {}),
        ...(batchConversationId ? { conversationId: batchConversationId } : {}),
        idempotencyKey: `ext_batch:${batchId}`,
      })
      meshSignalId = emitted.signalId
    }

    await pool.query(
      `UPDATE external_ingest_batches
       SET status = 'completed', archived_paths_json = $2::jsonb, mesh_signal_id = $3, updated_at = $4::timestamptz
       WHERE id = $1`,
      [batchId, JSON.stringify(archivedPaths), meshSignalId, deps.nowFn().toISOString()],
    )

    // WeChat <-> Web timeline consistency: record an idempotent, v2-allowlisted customer summary
    // event into `project_events` (`meta.channel = 'wechat'`, `noAutoWake: true`) whenever an
    // inbound WeChat batch targets a Space directly.
    if (endpoint.kind === 'wechat_ilink' && targetProjectId && archivedItems.length > 0) {
      try {
        const kindSummaryParts = (Object.entries(kindCounts) as Array<[ExternalIngestContentKind, number]>)
          .filter(([, count]) => count > 0)
          .map(([k, count]) => `${count} 项${CONTENT_KIND_LABELS[k] ?? k}`)
        const excerptText = textExcerpts.join('\n').trim()
        const body = excerptText
          ? archivedItems.length > textExcerpts.length
            ? `${excerptText}\n\n（同时附带 ${archivedItems.length - textExcerpts.length} 项材料，已归档至 ${folderPath}）`
            : excerptText
          : `通过微信发送了 ${kindSummaryParts.join('、') || `${archivedItems.length} 项材料`}，已归档至 ${folderPath}`
        await appendWechatTimelineEvent({
          pool,
          eventsBus: store.eventsBus,
          projectId: targetProjectId,
          actor: { role: 'customer', id: ownerSubject },
          body,
          attachments: archivedItems.slice(0, 12).map((it) => ({
            fileId: it.fileId,
            filename: it.filename,
            mimeType: it.mimeType,
            bytes: it.bytes,
            kind:
              it.contentKind === 'image'
                ? 'image'
                : it.contentKind === 'voice'
                  ? 'voice'
                  : 'file',
          })),
          meta: {
            channel: 'wechat',
            direction: 'inbound',
            endpointId: endpoint.id,
            batchId,
            archivedFolder: folderPath,
            itemCount: archivedItems.length,
            noAutoWake: true,
          },
          idempotencyKey: `wechat_in:${batchId}`,
        })
      } catch {
        // Timeline sync must never fail or roll back completed WeChat archival
      }
    }

    // Suppress redundant hardcoded auto-receipt when waking an active non-deferred Agent so
    // the Agent's natural conversational reply is the clean single response in WeChat.
    // Keep calm auto-receipt fallback for `passive_index`, no active project, or deferred Agent!
    const suppressAutoReceipt =
      effectiveWakeup !== 'passive_index' &&
      Boolean(meshTargetProjectId) &&
      Boolean(meshSignalId) &&
      !agentTargetDeferred

    // Best-effort non-blocking typing indicator (`status: 1`) when waking an active Agent to reply
    let receiptSent = false
    const connector = deps.getConnector(endpoint.kind)
    if (suppressAutoReceipt && connector?.sendTypingIndicator && archivedItems.length > 0) {
      void connector
        .sendTypingIndicator({
          endpoint,
          credentials: deps.decryptEndpointCredentials(endpoint),
          status: 1,
        })
        .catch(() => {})
    }

    // Best-effort 1-line connector receipt (NEVER fails or reverts archival!)
    if (!suppressAutoReceipt && connector?.sendBatchReceipt && archivedItems.length > 0) {
      try {
        const rec = await connector.sendBatchReceipt({
          endpoint,
          credentials: deps.decryptEndpointCredentials(endpoint),
          batchId,
          targetKind,
          targetProjectId,
          targetProjectTitle,
          itemCount: archivedItems.length,
          kindCounts,
          archivedPaths,
        })
        if (rec.sent) {
          receiptSent = true
          await pool.query(
            `UPDATE external_ingest_batches SET receipt_sent_at = $2::timestamptz WHERE id = $1`,
            [batchId, deps.nowFn().toISOString()],
          )
        }
      } catch {
        // Receipt failure is strictly non-fatal
      }
    }

    return {
      batchId,
      endpointId: endpoint.id,
      ownerSubject,
      targetKind,
      targetProjectId,
      archivedFolder: folderPath,
      archivedPaths,
      archivedItems,
      meshSignalId,
      directoryIndexSignature,
      receiptSent,
    }
  } catch (err) {
    const errCode =
      err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
        ? String((err as { code: string }).code).slice(0, 64)
        : 'flush_failed'
    // Clean up any remaining unarchived staging blobs & mark remaining staged items `'failed'`
    // so retries are never permanently poisoned by `idx_external_ingest_items_active_msg_id`!
    try {
      const remainingRes = await pool.query(
        `UPDATE external_ingest_items
         SET status = 'failed', error_code = $2
         WHERE batch_id = $1 AND status = 'staged'
         RETURNING storage_rel_path`,
        [batchId, errCode],
      )
      await Promise.allSettled(
        remainingRes.rows
          .map((r) => (typeof r.storage_rel_path === 'string' ? r.storage_rel_path : ''))
          .filter(Boolean)
          .map((key) => storage.deleteStoredFile(key)),
      )
    } catch {
      // best-effort cleanup
    }
    await pool
      .query(
        `UPDATE external_ingest_batches SET status = 'failed', updated_at = $2::timestamptz WHERE id = $1`,
        [batchId, deps.nowFn().toISOString()],
      )
      .catch(() => {})
    throw err
  }
}
