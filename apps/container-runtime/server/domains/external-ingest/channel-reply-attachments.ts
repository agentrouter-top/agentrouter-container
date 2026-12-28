// Attachment Security Validation, Filename Sanitization & Fallback Formatting for `ChannelReplyService`.
// Keeps `channel-reply-service.ts` cleanly modular and strictly enforces PR #105 Red-Team parity:
// - Strict project ownership (zero cross-project IDOR) + active/non-deleted/non-purged checks
// - Blocks `.ar-*`, `.ar-audio/*`, `.git/*`, `.env*`, all dotfiles, `audio/*`, `voice/*`, and `..` traversal
// - Enforces `manual_release` working-area protection and configurable max attachments per reply (<= 5)
import type { Pool } from 'pg'
import { classifyArtifactPreviewKind } from '@agentrouter-top/container-protocol'
import {
  EXTERNAL_INGEST_DEFAULTS,
  type ExternalChannelAttachmentResult,
  type ExternalChannelSharedLink,
} from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { HttpError } from '../../errors.ts'
import type { SandboxStorage } from '../../storage.ts'
import type { ContainerStore } from '../../store.ts'
import { isHiddenProjectFile } from '../spaces/tree-taxonomy.ts'
import { normalizePublicBaseUrl, scrubOutboundWechatText } from './channel-reply-helpers.ts'
import type { ExternalEndpointRecord } from './connector-types.ts'
import type { WechatIlinkStoredCredentials } from './wechat-ilink-connector.ts'
import type { WechatIlinkProtocolClient } from './wechat-ilink-protocol.ts'
import {
  ILINK_UPLOAD_MEDIA_TYPE,
  classifyOutboundWechatAttachmentKind,
  sendWechatIlinkFileMessage,
  sendWechatIlinkImageMessage,
  uploadWechatIlinkFile,
  type UploadedWechatIlinkFile,
  type WechatCdnUploadSecurityOptions,
} from './wechat-ilink-upload.ts'

const CONTROL_AND_BIDI_RE =
  /[\u0000-\u001f\u007f\u202A-\u202E\u2066-\u2069]/g

export interface ValidatedAttachmentTarget {
  fileId: string
  artifactId?: string
  title: string
  filename: string
  path: string
  area: string
  mimeType: string
  bytes: number
  sha256: string
  storageRelPath: string
}

/**
 * Hard security exclusion for outbound file attachments.
 * Blocks hidden/internal files (`.ar-*`, `.ar-audio/*`, `.git/*`, `.env*`, any dotfile segment),
 * raw audio/voice internal recordings, null/control characters, and path traversal (`..`).
 */
export function isDisallowedOutboundAttachmentFile(file: {
  filename: string
  path: string
  mimeType?: string | null
}): boolean {
  if (isHiddenProjectFile(file)) return true

  const rawFilename = String(file.filename ?? '')
  const rawPath = String(file.path ?? '')
  if (!rawFilename.trim() || /[\u0000-\u001f\u007f]/.test(rawFilename) || /[\u0000-\u001f\u007f]/.test(rawPath)) {
    return true
  }

  // Block path separators in filename or path traversal anywhere
  if (rawFilename.includes('/') || rawFilename.includes('\\') || rawFilename.includes('..')) {
    return true
  }
  const trimmedName = rawFilename.trim()
  if (trimmedName.startsWith('.')) {
    return true
  }

  const segments = rawPath.split(/[/\\]+/).filter((seg) => seg.length > 0)
  for (const rawSeg of segments) {
    const seg = rawSeg.trim()
    if (!seg || seg === '.' || seg === '..' || seg.includes('..') || seg.startsWith('.')) {
      return true
    }
  }

  return false
}

/** Produces a clean, single-segment WeChat attachment filename stripped of control/bidi chars and secrets. */
export function sanitizeOutboundAttachmentFilename(
  rawFilename: string,
  runtimeSecrets: readonly string[] = [],
): { filename: string; scrubApplied: boolean } {
  const base = String(rawFilename ?? '')
    .split(/[/\\]/)
    .pop()
    ?.replace(CONTROL_AND_BIDI_RE, '')
    .trim() ?? ''
  const scrubbed = scrubOutboundWechatText(base, runtimeSecrets)
  let clean = scrubbed.text.replace(/[/\\<>:"|?*]/g, '_').trim()
  while (clean.startsWith('.')) {
    clean = clean.slice(1).trim()
  }
  if (!clean) {
    clean = 'attachment.bin'
  }
  if (clean.length > 200) {
    const dotIdx = clean.lastIndexOf('.')
    const ext = dotIdx > 0 && clean.length - dotIdx <= 16 ? clean.slice(dotIdx) : ''
    clean = `${clean.slice(0, 200 - ext.length)}${ext}`
  }
  return { filename: clean, scrubApplied: scrubbed.scrubApplied }
}

/**
 * Atomically resolves and validates all requested `attachArtifactIds` and `attachFileIds`
 * BEFORE rate-limit consumption, share minting, or CDN upload.
 */
export async function validateRequestedAttachmentTargets(input: {
  pool: Pool
  projectId: string
  manualReleaseActive: boolean
  attachArtifactIds: readonly string[]
  attachFileIds: readonly string[]
  maxAttachments: number
}): Promise<ValidatedAttachmentTarget[]> {
  const attachArtifactIds = input.attachArtifactIds.map((s) => s.trim()).filter(Boolean)
  const attachFileIds = input.attachFileIds.map((s) => s.trim()).filter(Boolean)
  if (attachArtifactIds.length === 0 && attachFileIds.length === 0) return []

  const targets: ValidatedAttachmentTarget[] = []
  const seenFileIds = new Set<string>()

  const assertAttachable = (meta: {
    area: string
    filename: string
    path: string
    mimeType: string
  }): void => {
    if (input.manualReleaseActive && meta.area === 'working') {
      throw new HttpError(403, 'working_area_hidden', '人工把关模式下过程文件不可直接发送给客户')
    }
    if (
      isDisallowedOutboundAttachmentFile({
        filename: meta.filename,
        path: meta.path,
        mimeType: meta.mimeType,
      })
    ) {
      throw new HttpError(
        403,
        'hidden_file_not_attachable',
        '内部隐藏文件、配置文件或原始音频不可作为微信附件发送',
      )
    }
  }

  for (const aid of attachArtifactIds) {
    const artRes = await input.pool.query(
      `SELECT pa.id, pa.project_id, pa.file_id, pa.title, pa.status,
              sf.area, sf.filename, sf.path, sf.mime_type, sf.bytes, sf.sha256,
              sf.storage_rel_path, sf.deleted_at, sf.purged_at
       FROM project_artifacts pa
       INNER JOIN sandbox_files sf ON sf.id = pa.file_id AND sf.project_id = pa.project_id
       WHERE pa.id = $1
       LIMIT 1`,
      [aid],
    )
    const row = artRes.rows[0]
    if (!row) {
      throw new HttpError(404, 'artifact_not_found', `Artifact not found: ${aid}`)
    }
    if (String(row.project_id) !== input.projectId) {
      throw new HttpError(
        403,
        'forbidden',
        `Artifact ${aid} does not belong to project ${input.projectId}`,
      )
    }
    if (String(row.status) !== 'active' || row.deleted_at || row.purged_at) {
      throw new HttpError(404, 'artifact_not_found', `Artifact is no longer active: ${aid}`)
    }
    const meta = {
      area: String(row.area),
      filename: String(row.filename),
      path: String(row.path),
      mimeType: String(row.mime_type),
    }
    assertAttachable(meta)

    const fileId = String(row.file_id)
    if (!seenFileIds.has(fileId)) {
      seenFileIds.add(fileId)
      targets.push({
        fileId,
        artifactId: aid,
        title: String(row.title || row.filename),
        filename: meta.filename,
        path: meta.path,
        area: meta.area,
        mimeType: meta.mimeType,
        bytes: Math.max(0, Number(row.bytes ?? 0)),
        sha256: String(row.sha256 ?? ''),
        storageRelPath: String(row.storage_rel_path ?? ''),
      })
    }
  }

  for (const fid of attachFileIds) {
    if (seenFileIds.has(fid)) continue
    const fRes = await input.pool.query(
      `SELECT id, project_id, area, filename, path, mime_type, bytes, sha256,
              storage_rel_path, deleted_at, purged_at
       FROM sandbox_files
       WHERE id = $1
       LIMIT 1`,
      [fid],
    )
    const fRow = fRes.rows[0]
    if (!fRow || fRow.deleted_at || fRow.purged_at) {
      throw new HttpError(404, 'file_not_found', `File not found: ${fid}`)
    }
    if (String(fRow.project_id) !== input.projectId) {
      throw new HttpError(
        403,
        'forbidden',
        `File ${fid} does not belong to project ${input.projectId}`,
      )
    }
    const meta = {
      area: String(fRow.area),
      filename: String(fRow.filename),
      path: String(fRow.path),
      mimeType: String(fRow.mime_type),
    }
    assertAttachable(meta)

    seenFileIds.add(fid)
    targets.push({
      fileId: fid,
      title: meta.filename,
      filename: meta.filename,
      path: meta.path,
      area: meta.area,
      mimeType: meta.mimeType,
      bytes: Math.max(0, Number(fRow.bytes ?? 0)),
      sha256: String(fRow.sha256 ?? ''),
      storageRelPath: String(fRow.storage_rel_path ?? ''),
    })
  }

  if (targets.length > input.maxAttachments) {
    throw new HttpError(
      400,
      'too_many_attachments',
      `Too many outbound attachments (${targets.length} > max ${input.maxAttachments} per reply)`,
    )
  }

  return targets
}

/** Formats crisp Chinese fallback share-link lines for oversized or transiently failed attachments. */
export function formatFallbackLinksTextSection(
  fallbackLinks: ReadonlyArray<{ filename: string; link: ExternalChannelSharedLink; reason: string }>,
  runtimeSecrets: readonly string[],
  includeLeadingBlankLine: boolean,
): { section: string; scrubApplied: boolean } {
  if (fallbackLinks.length === 0) return { section: '', scrubApplied: false }
  let scrubApplied = false
  const lines: string[] = includeLeadingBlankLine
    ? ['', '以下文件较大或暂无法直传，已生成只读查看链接：']
    : ['以下文件较大或暂无法直传，已生成只读查看链接：']
  for (const item of fallbackLinks) {
    const labelRaw = item.filename || item.link.title || '查看文件'
    const cleanLabel = scrubOutboundWechatText(labelRaw, runtimeSecrets)
    if (cleanLabel.scrubApplied) scrubApplied = true
    lines.push(`• ${cleanLabel.text || '查看文件'}`, item.link.url)
  }
  return { section: lines.join('\n'), scrubApplied }
}

export interface ReadyOutboundAttachment {
  index: number
  target: ValidatedAttachmentTarget
  cleanFilename: string
  mediaKind?: 'image' | 'file'
  uploaded: UploadedWechatIlinkFile
}

export interface FallbackLinkRecord {
  filename: string
  link: ExternalChannelSharedLink
  reason: string
}

export type MintAttachmentFallbackFn = (
  target: ValidatedAttachmentTarget,
  cleanFilename: string,
  reason: string,
) => Promise<{ result: ExternalChannelAttachmentResult; link?: ExternalChannelSharedLink }>

/**
 * Creates a policy-enforced fallback share minter for oversized or transiently failed attachments.
 * Reuses PR #98 read-only `/share/:token` links and strictly preserves `invalid_public_base_url` errors.
 */
export function createAttachmentFallbackMinter(input: {
  fallbackToShareLink: boolean
  normalizedBaseUrl: string
  rawPublicBaseUrl?: string | null
  projectStatus: string
  store: ContainerStore
  mintSingleShare: (target: ValidatedAttachmentTarget, baseUrl: string) => Promise<ExternalChannelSharedLink | undefined>
}): MintAttachmentFallbackFn {
  return async (target, cleanFilename, reason) => {
    if (!input.fallbackToShareLink) {
      return {
        result: {
          fileId: target.fileId,
          ...(target.artifactId ? { artifactId: target.artifactId } : {}),
          filename: cleanFilename,
          bytes: target.bytes,
          mode: 'skipped',
          reason,
        },
      }
    }
    try {
      const baseUrlForFallback =
        input.normalizedBaseUrl || normalizePublicBaseUrl(input.rawPublicBaseUrl)
      const sharePolicy = input.store.artifacts.getConfig().sharePolicy
      if (!sharePolicy.enabled || (!sharePolicy.allowLiveHead && !sharePolicy.allowLockedSnapshot)) {
        throw new HttpError(403, 'artifact_shares_disabled', '公开只读分享未启用')
      }
      if (input.projectStatus === 'cancelled') {
        throw new HttpError(409, 'project_closed', '项目已取消')
      }
      if (sharePolicy.requirePasscode) {
        throw new HttpError(400, 'passcode_required', '公开分享要求设置访问密码')
      }
      if (target.area === 'inputs') {
        throw new HttpError(403, 'inputs_not_shareable', '原始输入材料不可公开分享')
      }
      if (
        !sharePolicy.allowHtmlDraftShare &&
        classifyArtifactPreviewKind(target.filename, target.mimeType) === 'html_draft'
      ) {
        throw new HttpError(403, 'html_draft_share_disabled', '不允许公开分享 HTML 设计稿')
      }
      const link = await input.mintSingleShare(target, baseUrlForFallback)
      if (!link) {
        throw new HttpError(500, 'fallback_share_mint_empty', 'Failed to mint fallback share link')
      }
      return {
        link,
        result: {
          fileId: target.fileId,
          artifactId: link.artifactId,
          filename: cleanFilename,
          bytes: target.bytes,
          mode: 'share_link_fallback',
          reason,
          shareUrl: link.url,
          shareId: link.shareId,
        },
      }
    } catch (err) {
      if (err instanceof HttpError && err.code === 'invalid_public_base_url') {
        throw err
      }
      const errCode = err instanceof HttpError ? err.code : 'fallback_share_failed'
      return {
        result: {
          fileId: target.fileId,
          ...(target.artifactId ? { artifactId: target.artifactId } : {}),
          filename: cleanFilename,
          bytes: target.bytes,
          mode: 'skipped',
          reason: `${reason}:${errCode}`,
        },
      }
    }
  }
}

/**
 * Reads & uploads validated attachments to WeChat CDN BEFORE sending the text bubble so any
 * oversized or transiently failing attachments can seamlessly append `/share/:token` links.
 */
export async function prepareAndUploadReplyAttachments(input: {
  targets: readonly ValidatedAttachmentTarget[]
  projectId: string
  ownerSubject: string
  endpoint: ExternalEndpointRecord
  creds: WechatIlinkStoredCredentials
  defaultCdnBaseUrl: string
  outboundFileMaxBytes: number
  outboundUploadTimeoutMs: number
  outboundLargeFileThresholdBytes?: number
  outboundLargeFileTimeoutMs?: number
  outboundTotalUploadBudgetMs?: number
  storage?: SandboxStorage
  store: ContainerStore
  wechatProtocol: WechatIlinkProtocolClient
  cdnUploadOptions?: WechatCdnUploadSecurityOptions
  runtimeSecrets: readonly string[]
  tryMintFallbackShare: MintAttachmentFallbackFn
  onStaleToken?: (endpoint: ExternalEndpointRecord, errorCode: string) => Promise<void>
}): Promise<{
  attachmentResults: Array<ExternalChannelAttachmentResult | null>
  fallbackLinks: FallbackLinkRecord[]
  readyToSendFiles: ReadyOutboundAttachment[]
  filenameScrubApplied: boolean
}> {
  const attachmentResults: Array<ExternalChannelAttachmentResult | null> = input.targets.map(
    () => null,
  )
  const fallbackLinks: FallbackLinkRecord[] = []
  const readyToSendFiles: ReadyOutboundAttachment[] = []
  let filenameScrubApplied = false
  const totalBudgetMs = Math.max(
    500,
    Math.floor(
      input.outboundTotalUploadBudgetMs ??
        Math.max(input.outboundUploadTimeoutMs, EXTERNAL_INGEST_DEFAULTS.WECHAT_OUTBOUND_TOTAL_UPLOAD_BUDGET_MS),
    ),
  )
  const totalDeadlineMs = Date.now() + totalBudgetMs

  // Phase 1: Pre-read & strictly validate magic bytes across ALL targets BEFORE starting any CDN
  // uploads or minting fallback shares (prevents partial uploads when e.g. item 2 is a spoofed SVG).
  type PreparedItem =
    | { index: number; target: ValidatedAttachmentTarget; cleanFilename: string; preFallbackReason: string }
    | { index: number; target: ValidatedAttachmentTarget; cleanFilename: string; plaintext: Uint8Array; mediaKind: 'image' | 'file' }

  const preparedItems: PreparedItem[] = []
  for (let i = 0; i < input.targets.length; i += 1) {
    const target = input.targets[i]!
    const sanitized = sanitizeOutboundAttachmentFilename(target.filename, input.runtimeSecrets)
    if (sanitized.scrubApplied) filenameScrubApplied = true

    const head =
      input.storage && target.storageRelPath && typeof input.storage.headStoredFile === 'function'
        ? await input.storage.headStoredFile(target.storageRelPath)
        : null
    if (Math.max(target.bytes, head?.bytes ?? 0) > input.outboundFileMaxBytes) {
      preparedItems.push({ index: i, target, cleanFilename: sanitized.filename, preFallbackReason: 'file_too_large' })
      continue
    }

    let plaintext: Uint8Array
    try {
      if (input.storage && target.storageRelPath) {
        plaintext = await input.storage.readStoredFile(target.storageRelPath, target.sha256)
      } else {
        const downloaded = await input.store.getFileForDownload(
          input.projectId,
          target.fileId,
          input.ownerSubject,
        )
        plaintext = downloaded.bytes
      }
    } catch {
      preparedItems.push({ index: i, target, cleanFilename: sanitized.filename, preFallbackReason: 'storage_read_failed' })
      continue
    }

    if (plaintext.byteLength > input.outboundFileMaxBytes) {
      preparedItems.push({ index: i, target, cleanFilename: sanitized.filename, preFallbackReason: 'file_too_large' })
      continue
    }

    const mediaKind = classifyOutboundWechatAttachmentKind(sanitized.filename, plaintext)
    preparedItems.push({ index: i, target, cleanFilename: sanitized.filename, plaintext, mediaKind })
  }

  // Phase 2: Upload validated blobs (or mint fallback share links) with redacted failure telemetry.
  for (const item of preparedItems) {
    const { index: i, target, cleanFilename } = item
    if ('preFallbackReason' in item) {
      const fb = await input.tryMintFallbackShare(target, cleanFilename, item.preFallbackReason)
      attachmentResults[i] = fb.result
      if (fb.link) {
        fallbackLinks.push({ filename: cleanFilename, link: fb.link, reason: item.preFallbackReason })
      }
      continue
    }

    const { plaintext, mediaKind } = item
    const remainingTotalMs = totalDeadlineMs - Date.now()
    if (remainingTotalMs < 500) {
      const fb = await input.tryMintFallbackShare(target, cleanFilename, 'upload_budget_exhausted')
      attachmentResults[i] = fb.result
      if (fb.link) {
        fallbackLinks.push({ filename: cleanFilename, link: fb.link, reason: 'upload_budget_exhausted' })
      }
      continue
    }

    const uploadStartedAt = Date.now()
    try {
      const uploaded = await uploadWechatIlinkFile({
        protocolClient: input.wechatProtocol,
        botToken: input.creds.bot_token,
        toUserId: input.creds.ilink_user_id,
        plaintext,
        mediaType:
          mediaKind === 'image' ? ILINK_UPLOAD_MEDIA_TYPE.IMAGE : ILINK_UPLOAD_MEDIA_TYPE.FILE,
        baseUrlOverride: input.creds.baseurl,
        cdnBaseUrl: input.creds.cdn_baseurl || input.defaultCdnBaseUrl,
        maxBytes: input.outboundFileMaxBytes,
        timeoutMs: Math.min(input.outboundUploadTimeoutMs, remainingTotalMs),
        largeFileThresholdBytes: input.outboundLargeFileThresholdBytes,
        largeFileTimeoutMs: input.outboundLargeFileTimeoutMs,
        cdnUploadOptions: input.cdnUploadOptions,
      })
      readyToSendFiles.push({ index: i, target, cleanFilename, mediaKind, uploaded })
    } catch (err) {
      if (err instanceof HttpError && err.code === 'wechat_ilink_stale_token') {
        await input.onStaleToken?.(input.endpoint, 'ilink_stale_token_-14').catch(() => {})
        throw new HttpError(
          409,
          'external_channel_reauth_required',
          'WeChat channel session has expired and requires re-authorization',
        )
      }
      if (
        err instanceof HttpError &&
        (err.code === 'wechat_cdn_ssrf_blocked' || err.code === 'wechat_ilink_redirect_blocked')
      ) {
        throw err
      }
      const elapsedMs = Math.max(0, Date.now() - uploadStartedAt)
      const errCode = err instanceof HttpError ? err.code : 'unknown_error'
      const upstreamStatus =
        err instanceof HttpError && typeof err.details?.upstreamStatus === 'number'
          ? err.details.upstreamStatus
          : null
      const socketCode =
        err instanceof HttpError && typeof err.details?.socketErrorCode === 'string'
          ? err.details.socketErrorCode
          : null
      process.stderr.write(
        `[external-ingest:wechat-upload] fallback fileId=${target.fileId} bytes=${plaintext.byteLength} mediaKind=${mediaKind} code=${errCode}${upstreamStatus !== null ? ` upstreamStatus=${upstreamStatus}` : ''}${socketCode ? ` socketCode=${socketCode}` : ''} elapsedMs=${elapsedMs}\n`,
      )
      const reason =
        err instanceof HttpError && err.code === 'wechat_outbound_file_too_large'
          ? 'file_too_large'
          : err instanceof HttpError &&
              (err.code === 'wechat_cdn_upload_timeout' ||
                err.code === 'wechat_ilink_timeout' ||
                err.code === 'url_ingest_timeout')
            ? 'cdn_upload_timeout'
            : 'cdn_upload_failed'
      const fb = await input.tryMintFallbackShare(target, cleanFilename, reason)
      attachmentResults[i] = fb.result
      if (fb.link) fallbackLinks.push({ filename: cleanFilename, link: fb.link, reason })
    }
  }

  return { attachmentResults, fallbackLinks, readyToSendFiles, filenameScrubApplied }
}

/**
 * Sends each uploaded media item as its own native `IMAGE` (`type: 2`) or `FILE` (`type: 4`)
 * `sendmessage` call sharing the same fresh `context_token`, with automatic fallback to a crisp
 * Chinese share-link message if `sendmessage` fails transiently.
 */
export async function dispatchUploadedReplyAttachments(input: {
  readyToSendFiles: readonly ReadyOutboundAttachment[]
  attachmentResults: Array<ExternalChannelAttachmentResult | null>
  fallbackLinks: FallbackLinkRecord[]
  idemHash: string | null
  endpoint: ExternalEndpointRecord
  creds: WechatIlinkStoredCredentials
  wechatProtocol: WechatIlinkProtocolClient
  runtimeSecrets: readonly string[]
  tryMintFallbackShare: MintAttachmentFallbackFn
  onStaleToken?: (endpoint: ExternalEndpointRecord, errorCode: string) => Promise<void>
}): Promise<void> {
  for (const item of input.readyToSendFiles) {
    let sendFileOk = false
    try {
      const fileSendRes =
        item.mediaKind === 'image'
          ? await sendWechatIlinkImageMessage({
              protocolClient: input.wechatProtocol,
              botToken: input.creds.bot_token,
              toUserId: input.creds.ilink_user_id,
              contextToken: input.creds.context_token!,
              uploaded: item.uploaded,
              clientId: input.idemHash ? `xz_att_${input.idemHash}_${item.index}` : undefined,
              baseUrlOverride: input.creds.baseurl,
            })
          : await sendWechatIlinkFileMessage({
              protocolClient: input.wechatProtocol,
              botToken: input.creds.bot_token,
              toUserId: input.creds.ilink_user_id,
              contextToken: input.creds.context_token!,
              fileName: item.cleanFilename,
              uploaded: item.uploaded,
              clientId: input.idemHash ? `xz_att_${input.idemHash}_${item.index}` : undefined,
              baseUrlOverride: input.creds.baseurl,
            })
      if (fileSendRes.staleToken) {
        await input.onStaleToken?.(input.endpoint, 'ilink_stale_token_-14').catch(() => {})
        throw new HttpError(
          409,
          'external_channel_reauth_required',
          'WeChat channel session has expired and requires re-authorization',
        )
      }
      sendFileOk = fileSendRes.ok
    } catch (err) {
      if (err instanceof HttpError && err.code === 'external_channel_reauth_required') {
        throw err
      }
      sendFileOk = false
    }

    if (sendFileOk) {
      input.attachmentResults[item.index] = {
        fileId: item.target.fileId,
        ...(item.target.artifactId ? { artifactId: item.target.artifactId } : {}),
        filename: item.cleanFilename,
        bytes: item.uploaded.rawSize,
        mode: 'native_attachment',
        ...(item.mediaKind === 'image' ? { mediaKind: 'image' as const } : {}),
      }
      continue
    }

    const fb = await input.tryMintFallbackShare(
      item.target,
      item.cleanFilename,
      'wechat_send_failed',
    )
    if (fb.link) {
      const followUp = formatFallbackLinksTextSection(
        [{ filename: item.cleanFilename, link: fb.link, reason: 'wechat_send_failed' }],
        input.runtimeSecrets,
        false,
      )
      try {
        const fbSend = await input.wechatProtocol.sendMessage({
          botToken: input.creds.bot_token,
          toUserId: input.creds.ilink_user_id,
          text: followUp.section,
          contextToken: input.creds.context_token!,
          clientId: input.idemHash ? `xz_afb_${input.idemHash}_${item.index}` : undefined,
          baseUrlOverride: input.creds.baseurl,
        })
        if (fbSend.staleToken) {
          await input.onStaleToken?.(input.endpoint, 'ilink_stale_token_-14').catch(() => {})
          throw new HttpError(
            409,
            'external_channel_reauth_required',
            'WeChat channel session has expired and requires re-authorization',
          )
        }
        if (fbSend.ok) {
          input.attachmentResults[item.index] = fb.result
          input.fallbackLinks.push({
            filename: item.cleanFilename,
            link: fb.link,
            reason: 'wechat_send_failed',
          })
          continue
        }
      } catch (err) {
        if (err instanceof HttpError && err.code === 'external_channel_reauth_required') {
          throw err
        }
        // Fall through to skipped status if follow-up text also fails
      }
    }
    input.attachmentResults[item.index] = {
      fileId: item.target.fileId,
      ...(item.target.artifactId ? { artifactId: item.target.artifactId } : {}),
      filename: item.cleanFilename,
      bytes: item.uploaded.rawSize,
      mode: 'skipped',
      reason: 'wechat_send_failed',
    }
  }
}
