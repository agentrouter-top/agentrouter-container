// Barrel Export & `ExternalIngestDomain` Facade Factory (`server/domains/external-ingest/index.ts`).
// Designed for zero-friction wiring into `server/{db,config,http,index,store}.ts` by `@mesh-blue-core`.
import type { Pool } from 'pg'
import {
  EXTERNAL_INGEST_DEFAULTS,
  type ExternalEndpointSummary,
  type ExternalIngestBatchSummary,
  type UrlIngestResponse,
} from '../../../../../packages/container-protocol/src/external-ingest.ts'
import type { AuthMode, RuntimeConfig } from '../../config.ts'
import type { SandboxStorage } from '../../storage.ts'
import type { ContainerStore } from '../../store.ts'
import type {
  EmitExternalMeshEventFn,
  EnqueueExternalItemResult,
  IngestConnector,
  NormalizedIngestItem,
} from './connector-types.ts'
import { ExternalCredentialVault } from './credential-vault.ts'
import {
  EXTERNAL_INGEST_SCHEMA_STATEMENTS,
  ensureExternalIngestSchema,
} from './external-ingest-schema.ts'
import { ExternalIngestService, type FlushBatchResult } from './ingest-batcher.ts'
import { PollerLeaseManager } from './lease-manager.ts'
import { parseAllowedPortsEnv, type SsrfFetchOptions } from './ssrf-fetch.ts'
import { UrlIngestAdapter } from './url-ingest-adapter.ts'

export {
  EXTERNAL_INGEST_SCHEMA_STATEMENTS,
  ensureExternalIngestSchema,
} from './external-ingest-schema.ts'
export {
  ExternalCredentialVault,
  inspectEncryptedCredentialMeta,
  type CredentialVaultAadContext,
  type CredentialVaultOptions,
  type EncryptedCredentialEnvelope,
} from './credential-vault.ts'
export {
  PollerLeaseManager,
  mapExternalEndpointRecord,
  mapExternalEndpointSummary,
  type ClaimedEndpointLease,
  type PollerLeaseManagerOptions,
  type PollerRunnerHooks,
} from './lease-manager.ts'
export type {
  ActiveLeaseHandle,
  BatchReceiptContext,
  EmitExternalMeshEventFn,
  EnqueueExternalItemResult,
  ExternalEndpointRecord,
  ExternalIngestMeshAttachment,
  ExternalIngestMeshEventInput,
  IngestConnector,
  IngestConnectorMode,
  NormalizedIngestItem,
  PollerRunContext,
} from './connector-types.ts'
export {
  buildArchiveFilePath,
  buildArchiveFolderPath,
  buildSourceEndpointUri,
  buildTargetEndpointUri,
  parseHashProjectTag,
  resolveIngestDestination,
  sanitizeExternalIngestFile,
  verifyExternalFileMagicBytes,
  type ParsedHashProjectTag,
  type ResolvedIngestDestination,
  type ResolveIngestDestinationInput,
} from './ingest-router.ts'
export {
  ExternalEndpointsRepo,
  mapBatchSummary,
  type ExternalEndpointsRepoOptions,
} from './endpoints-repo.ts'
export {
  ExternalIngestService,
  type ExternalIngestServiceOptions,
  type FlushBatchResult,
} from './ingest-batcher.ts'
export {
  isPublicIpAddress,
  parseAllowedPortsEnv,
  ssrfFetch,
  validateAndResolveUrlHop,
  type ResolvedDnsRecord,
  type SsrfFetchOptions,
  type SsrfFetchResult,
  type SsrfLookupFn,
  type ValidatedHopTarget,
} from './ssrf-fetch.ts'
export {
  decodeBytesWithCharset,
  decodeHtmlEntities,
  detectAntiBotGate,
  extractHtmlToMarkdown,
  wrapTextFetchToMarkdown,
  type HtmlExtractionInput,
  type HtmlExtractionResult,
} from './html-to-markdown.ts'
export { UrlIngestAdapter, type UrlIngestAdapterOptions } from './url-ingest-adapter.ts'

export interface ExternalIngestConfig {
  masterKey: string | null
  previousMasterKeys: string | null
  batchPollIntervalMs: number
  urlIngestMaxBytes: number
  urlIngestTimeoutMs: number
  urlIngestAllowedPorts: Set<number>
  isProduction: boolean
  authMode?: AuthMode
  sessionSecret?: string
}

function parseBoundedIntEnv(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[key]?.trim()
  if (!raw) return fallback
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(min, Math.min(max, Math.floor(parsed)))
}

/**
 * Loads PR-M1 additive External Ingest env config:
 * - `EXTERNAL_ENDPOINT_MASTER_KEY`
 * - `EXTERNAL_ENDPOINT_PREVIOUS_MASTER_KEYS`
 * - `EXTERNAL_INGEST_BATCH_POLL_MS` (default `2000`; `0` disables timer)
 * - `URL_INGEST_MAX_BYTES` (default `5242880`)
 * - `URL_INGEST_TIMEOUT_MS` (default `15000`)
 * - `URL_INGEST_ALLOWED_PORTS` (default `'80,443'`)
 */
export function loadExternalIngestConfig(
  env: Record<string, string | undefined> = process.env,
  runtimeHints: {
    authMode?: AuthMode
    sessionSecret?: string
    isProduction?: boolean
  } = {},
): ExternalIngestConfig {
  return {
    masterKey: env.EXTERNAL_ENDPOINT_MASTER_KEY?.trim() || null,
    previousMasterKeys: env.EXTERNAL_ENDPOINT_PREVIOUS_MASTER_KEYS?.trim() || null,
    batchPollIntervalMs: parseBoundedIntEnv(
      env,
      'EXTERNAL_INGEST_BATCH_POLL_MS',
      EXTERNAL_INGEST_DEFAULTS.BATCH_POLL_INTERVAL_MS,
      0,
      300_000,
    ),
    urlIngestMaxBytes: parseBoundedIntEnv(
      env,
      'URL_INGEST_MAX_BYTES',
      EXTERNAL_INGEST_DEFAULTS.URL_INGEST_MAX_BYTES,
      1_024,
      50 * 1024 * 1024,
    ),
    urlIngestTimeoutMs: parseBoundedIntEnv(
      env,
      'URL_INGEST_TIMEOUT_MS',
      EXTERNAL_INGEST_DEFAULTS.URL_INGEST_TIMEOUT_MS,
      500,
      120_000,
    ),
    urlIngestAllowedPorts: parseAllowedPortsEnv(env.URL_INGEST_ALLOWED_PORTS),
    isProduction: runtimeHints.isProduction ?? env.NODE_ENV === 'production',
    authMode: runtimeHints.authMode,
    sessionSecret: runtimeHints.sessionSecret,
  }
}

export interface CreateExternalIngestDomainOptions {
  pool: Pool
  store: ContainerStore
  storage: SandboxStorage
  config?: Partial<ExternalIngestConfig> | Pick<RuntimeConfig, 'authMode' | 'sessionSecret' | 'maxUploadBytes' | 'maxProjectStorageBytes'>
  env?: Record<string, string | undefined>
  emitMeshEvent?: EmitExternalMeshEventFn
  leaseOwner?: string
  claimScanIntervalMs?: number
  now?: () => Date
  fetchOptions?: SsrfFetchOptions
  onWarn?: (message: string) => void
}

export class ExternalIngestDomain {
  readonly config: ExternalIngestConfig
  readonly vault: ExternalCredentialVault
  readonly leaseManager: PollerLeaseManager
  readonly ingestService: ExternalIngestService
  readonly urlIngest: UrlIngestAdapter

  constructor(options: CreateExternalIngestDomainOptions) {
    const env = options.env ?? process.env
    const cfgObj = options.config ?? {}
    const loaded = loadExternalIngestConfig(env, {
      authMode: 'authMode' in cfgObj ? cfgObj.authMode : undefined,
      sessionSecret: 'sessionSecret' in cfgObj ? cfgObj.sessionSecret : undefined,
      isProduction: 'isProduction' in cfgObj ? cfgObj.isProduction : undefined,
    })

    const resolvedConfig: ExternalIngestConfig = {
      ...loaded,
      ...('masterKey' in cfgObj && cfgObj.masterKey !== undefined ? { masterKey: cfgObj.masterKey } : {}),
      ...('previousMasterKeys' in cfgObj && cfgObj.previousMasterKeys !== undefined
        ? { previousMasterKeys: cfgObj.previousMasterKeys }
        : {}),
      ...('batchPollIntervalMs' in cfgObj && cfgObj.batchPollIntervalMs !== undefined
        ? { batchPollIntervalMs: cfgObj.batchPollIntervalMs }
        : {}),
      ...('urlIngestMaxBytes' in cfgObj && cfgObj.urlIngestMaxBytes !== undefined
        ? { urlIngestMaxBytes: cfgObj.urlIngestMaxBytes }
        : {}),
      ...('urlIngestTimeoutMs' in cfgObj && cfgObj.urlIngestTimeoutMs !== undefined
        ? { urlIngestTimeoutMs: cfgObj.urlIngestTimeoutMs }
        : {}),
      ...('urlIngestAllowedPorts' in cfgObj && cfgObj.urlIngestAllowedPorts !== undefined
        ? { urlIngestAllowedPorts: cfgObj.urlIngestAllowedPorts }
        : {}),
    }
    this.config = resolvedConfig

    this.vault = new ExternalCredentialVault({
      masterKey: resolvedConfig.masterKey,
      previousMasterKeys: resolvedConfig.previousMasterKeys,
      sessionSecret: resolvedConfig.sessionSecret,
      authMode: resolvedConfig.authMode,
      isProduction: resolvedConfig.isProduction,
      onWarn: options.onWarn,
    })

    this.leaseManager = new PollerLeaseManager(options.pool, {
      leaseOwner: options.leaseOwner,
      claimScanIntervalMs: options.claimScanIntervalMs,
      now: options.now,
    })

    const maxUploadBytes =
      'maxUploadBytes' in cfgObj && typeof cfgObj.maxUploadBytes === 'number'
        ? cfgObj.maxUploadBytes
        : undefined
    const maxProjectStorageBytes =
      'maxProjectStorageBytes' in cfgObj && typeof cfgObj.maxProjectStorageBytes === 'number'
        ? cfgObj.maxProjectStorageBytes
        : undefined

    this.ingestService = new ExternalIngestService({
      pool: options.pool,
      store: options.store,
      storage: options.storage,
      vault: this.vault,
      leaseManager: this.leaseManager,
      emitMeshEvent: options.emitMeshEvent,
      maxUploadBytes,
      maxProjectStorageBytes,
      batchPollIntervalMs: resolvedConfig.batchPollIntervalMs,
      now: options.now,
    })

    this.urlIngest = new UrlIngestAdapter({
      ingestService: this.ingestService,
      fetchOptions: {
        maxBytes: resolvedConfig.urlIngestMaxBytes,
        timeoutMs: resolvedConfig.urlIngestTimeoutMs,
        allowedPorts: resolvedConfig.urlIngestAllowedPorts,
        ...options.fetchOptions,
      },
      now: options.now,
    })

    this.ingestService.registerConnector(this.urlIngest)
  }

  registerConnector(connector: IngestConnector): void {
    this.ingestService.registerConnector(connector)
  }

  start(): void {
    this.ingestService.start()
  }

  async stop(): Promise<void> {
    await this.ingestService.stop()
  }

  // ---- Convenience Facade Methods -----------------------------------------------------------------------

  ingestUrl(
    ownerSubject: string,
    rawInput: unknown,
    fetchOverrides?: SsrfFetchOptions,
  ): Promise<UrlIngestResponse> {
    return this.urlIngest.ingestUrl(ownerSubject, rawInput, fetchOverrides)
  }

  listEndpoints(ownerSubject: string): Promise<ExternalEndpointSummary[]> {
    return this.ingestService.listEndpoints(ownerSubject)
  }

  getEndpoint(ownerSubject: string, endpointId: string): Promise<ExternalEndpointSummary> {
    return this.ingestService.getEndpointSummary(ownerSubject, endpointId)
  }

  createEndpoint(
    ownerSubject: string,
    rawBody: unknown,
    credentials?: Record<string, unknown> | null,
  ): Promise<ExternalEndpointSummary> {
    return this.ingestService.createEndpoint(ownerSubject, rawBody, credentials)
  }

  updateEndpoint(
    ownerSubject: string,
    endpointId: string,
    rawBody: unknown,
  ): Promise<ExternalEndpointSummary> {
    return this.ingestService.updateEndpoint(ownerSubject, endpointId, rawBody)
  }

  revokeEndpoint(
    ownerSubject: string,
    endpointId: string,
  ): Promise<{ ok: true; id: string; status: 'revoked' }> {
    return this.ingestService.revokeEndpoint(ownerSubject, endpointId)
  }

  listBatches(
    ownerSubject: string,
    filters?: { endpointId?: string; targetProjectId?: string; limit?: number },
  ): Promise<ExternalIngestBatchSummary[]> {
    return this.ingestService.listBatches(ownerSubject, filters)
  }

  enqueueItem(item: NormalizedIngestItem): Promise<EnqueueExternalItemResult> {
    return this.ingestService.enqueueItem(item)
  }

  flushDueBatchesOnce(nowOverride?: Date, maxBatches?: number): Promise<FlushBatchResult[]> {
    return this.ingestService.flushDueBatchesOnce(nowOverride, maxBatches)
  }
}

export function createExternalIngestDomain(
  options: CreateExternalIngestDomainOptions,
): ExternalIngestDomain {
  return new ExternalIngestDomain(options)
}
