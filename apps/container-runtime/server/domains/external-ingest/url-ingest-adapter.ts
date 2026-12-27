// Built-In SSRF-Hardened `url_ingest` Endpoint Adapter (`url-ingest-adapter.ts`).
// Orchestrates: `ssrf-fetch` -> `html-to-markdown` (or PDF/text passthrough) -> `ExternalIngestService`
// (with immediate flush, 0-token `dir-index` refresh, and `external.ingest.batch` mesh emission).
import { createHash } from 'node:crypto'
import path from 'node:path'
import {
  UrlIngestRequestSchema,
  type ExternalIngestContentKind,
  type UrlIngestExtractionStatus,
  type UrlIngestResponse,
} from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { HttpError } from '../../errors.ts'
import { sanitizeSegment } from '../../path-safety.ts'
import type { IngestConnector } from './connector-types.ts'
import { extractHtmlToMarkdown, wrapTextFetchToMarkdown } from './html-to-markdown.ts'
import type { ExternalIngestService } from './ingest-batcher.ts'
import { ssrfFetch, type SsrfFetchOptions } from './ssrf-fetch.ts'

export interface UrlIngestAdapterOptions {
  ingestService: ExternalIngestService
  fetchOptions?: SsrfFetchOptions
  dedupeWithinHours?: number
  now?: () => Date
}

export interface ExtractedUrlMaterial {
  title: string
  sourceUrl: string
  finalUrl: string
  redirectCount: number
  upstreamStatus: number
  extractionStatus: UrlIngestExtractionStatus
  gateReason: string | null
  contentKind: ExternalIngestContentKind
  filename: string
  mimeType: string
  payloadBytes: Uint8Array
  rawSourceHash: string
}

function buildSafeDocumentFilename(title: string, ext: '.md' | '.pdf', finalUrl: string): string {
  const cleaned = sanitizeSegment(
    title
      .replace(/[\s/\\:*?"<>|]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, ''),
  )
  const fallback = sanitizeSegment(new URL(finalUrl).hostname.replace(/\./g, '_')) || 'webpage'
  const stem = (cleaned && cleaned !== 'file' ? cleaned : fallback).slice(0, 64)
  return stem.toLowerCase().endsWith(ext) ? stem : `${stem}${ext}`
}

function derivePdfTitle(finalUrl: string, titleOverride?: string): string {
  if (titleOverride?.trim()) return titleOverride.trim().slice(0, 180)
  try {
    const u = new URL(finalUrl)
    const rawBase = decodeURIComponent(path.posix.basename(u.pathname) || '')
    const stem = rawBase.replace(/\.pdf$/i, '').trim()
    if (stem) return stem.slice(0, 180)
    return u.hostname
  } catch {
    return '网页PDF文档'
  }
}

export class UrlIngestAdapter implements IngestConnector {
  readonly kind = 'url_ingest' as const
  readonly mode = 'pull' as const

  private readonly ingestService: ExternalIngestService
  private readonly defaultFetchOptions: SsrfFetchOptions
  private readonly dedupeWithinHours: number
  private readonly nowFn: () => Date

  constructor(options: UrlIngestAdapterOptions) {
    this.ingestService = options.ingestService
    this.defaultFetchOptions = options.fetchOptions ?? {}
    this.dedupeWithinHours = Math.max(0, Number(options.dedupeWithinHours ?? 24))
    this.nowFn = options.now ?? (() => new Date())
  }

  /**
   * Fetches and extracts an external URL via SSRF-hardened `ssrfFetch` + HTML->Markdown / PDF
   * passthrough without persisting it directly. Reused by both standalone `ingestUrl()` and
   * `wechat_ilink` auto-URL chaining so both share one SSRF + extraction pipeline.
   */
  async extractUrlMaterial(
    rawUrl: string,
    options: { title?: string; fetchOverrides?: SsrfFetchOptions } = {},
  ): Promise<ExtractedUrlMaterial> {
    const fetchResult = await ssrfFetch(rawUrl, {
      ...this.defaultFetchOptions,
      ...options.fetchOverrides,
    })

    const capturedAt = this.nowFn()
    let title: string
    let extractionStatus: UrlIngestExtractionStatus
    let contentKind: ExternalIngestContentKind
    let filename: string
    let mimeType: string
    let payloadBytes: Uint8Array
    let gateReason: string | null = null

    if (
      fetchResult.statusCode >= 200 &&
      fetchResult.statusCode < 300 &&
      fetchResult.baseMimeType === 'application/pdf'
    ) {
      title = derivePdfTitle(fetchResult.finalUrl, options.title)
      extractionStatus = 'pdf_passthrough'
      contentKind = 'file'
      filename = buildSafeDocumentFilename(title, '.pdf', fetchResult.finalUrl)
      mimeType = 'application/pdf'
      payloadBytes = fetchResult.body
    } else if (
      fetchResult.statusCode >= 200 &&
      fetchResult.statusCode < 300 &&
      (fetchResult.baseMimeType === 'text/plain' ||
        fetchResult.baseMimeType === 'text/markdown' ||
        fetchResult.baseMimeType === 'application/json')
    ) {
      const wrapped = wrapTextFetchToMarkdown({
        bytes: fetchResult.body,
        sourceUrl: fetchResult.sourceUrl,
        finalUrl: fetchResult.finalUrl,
        baseMimeType: fetchResult.baseMimeType,
        headerCharset: fetchResult.charset,
        titleOverride: options.title,
        capturedAt,
      })
      title = wrapped.title
      extractionStatus = 'text_passthrough'
      contentKind = 'url_article'
      filename = buildSafeDocumentFilename(title, '.md', fetchResult.finalUrl)
      mimeType = 'text/markdown; charset=utf-8'
      payloadBytes = Buffer.from(wrapped.markdown, 'utf8')
    } else {
      const extracted = extractHtmlToMarkdown({
        bytes: fetchResult.body,
        sourceUrl: fetchResult.sourceUrl,
        finalUrl: fetchResult.finalUrl,
        statusCode: fetchResult.statusCode,
        headerCharset: fetchResult.charset,
        titleOverride: options.title,
        capturedAt,
      })
      title = extracted.title
      extractionStatus = extracted.extractionStatus
      gateReason = extracted.gateReason
      contentKind = 'url_article'
      filename = buildSafeDocumentFilename(title, '.md', fetchResult.finalUrl)
      mimeType = 'text/markdown; charset=utf-8'
      payloadBytes = Buffer.from(extracted.markdown, 'utf8')
    }

    const rawSourceHash = createHash('sha256').update(fetchResult.body).digest('hex')
    return {
      title,
      sourceUrl: fetchResult.sourceUrl,
      finalUrl: fetchResult.finalUrl,
      redirectCount: fetchResult.redirectCount,
      upstreamStatus: fetchResult.statusCode,
      extractionStatus,
      gateReason,
      contentKind,
      filename,
      mimeType,
      payloadBytes,
      rawSourceHash,
    }
  }

  async ingestUrl(
    ownerSubject: string,
    rawInput: unknown,
    fetchOverrides?: SsrfFetchOptions,
  ): Promise<UrlIngestResponse> {
    const req = UrlIngestRequestSchema.parse(rawInput)
    const endpoint = await this.ingestService.ensureBuiltInUrlIngestEndpoint(ownerSubject)

    // Pre-verify explicit projectId BEFORE performing any outbound network fetch (prevents SSRF/probe waste)
    if (req.projectId) {
      await this.ingestService.store.getProjectOrThrow(req.projectId, ownerSubject)
    }

    const mat = await this.extractUrlMaterial(req.url, {
      title: req.title,
      fetchOverrides,
    })

    // Unique external_msg_id per (finalUrl, targetProject, rawSourceHash) so re-ingesting an
    // unchanged URL into the same target deduplicates cleanly even across different minutes,
    // while updated page content or archival into a different project creates a fresh item.
    const targetScopeKey = req.projectId ?? endpoint.defaultProjectId ?? 'personal_space'
    const externalMsgId = `url:${createHash('sha256')
      .update(`${mat.finalUrl}\0${targetScopeKey}\0${mat.rawSourceHash}`)
      .digest('hex')
      .slice(0, 32)}`

    const enqueued = await this.ingestService.enqueueItem({
      endpointId: endpoint.id,
      ownerSubject,
      externalMsgId,
      contentKind: mat.contentKind,
      filename: mat.filename,
      mimeType: mat.mimeType,
      data: mat.payloadBytes,
      explicitProjectId: req.projectId,
      flushImmediately: true,
      wakeupPolicyOverride: req.wakeupPolicy,
      dedupeWithinHours: this.dedupeWithinHours,
      rawMeta: {
        sourceUrl: mat.sourceUrl,
        finalUrl: mat.finalUrl,
        redirectCount: mat.redirectCount,
        upstreamStatus: mat.upstreamStatus,
        extractionStatus: mat.extractionStatus,
        ...(mat.gateReason ? { gateReason: mat.gateReason } : {}),
      },
    })

    if (!enqueued.archivedFileId || !enqueued.archivedPath) {
      throw new HttpError(500, 'url_ingest_archive_failed', 'Failed to archive fetched URL material')
    }

    return {
      ok: true,
      endpointId: enqueued.endpointId,
      batchId: enqueued.batchId,
      itemId: enqueued.itemId,
      targetKind: enqueued.targetKind,
      targetProjectId: enqueued.targetProjectId,
      archivedFileId: enqueued.archivedFileId,
      archivedPath: enqueued.archivedPath,
      title: mat.title,
      sourceUrl: mat.sourceUrl,
      finalUrl: mat.finalUrl,
      extractionStatus: mat.extractionStatus,
      bytes: enqueued.bytes,
      sha256: enqueued.sha256,
      meshSignalId: enqueued.meshSignalId,
      deduplicated: enqueued.deduplicated,
      directoryIndexSignature: enqueued.directoryIndexSignature,
    }
  }
}
