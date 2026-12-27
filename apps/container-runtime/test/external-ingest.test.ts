import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_GENERIC_CONTAINER } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import {
  ExternalCredentialVault,
  PollerLeaseManager,
  createExternalIngestDomain,
  ensureExternalIngestSchema,
  parseHashProjectTag,
  type ExternalIngestMeshEventInput,
  type IngestConnector,
} from '../server/domains/external-ingest/index.ts'
import { HttpError } from '../server/errors.ts'
import { buildProjectDirectoryIndex, clearDirectoryIndexCache } from '../server/domains/spaces/dir-index-builder.ts'
import { SandboxStorage } from '../server/storage.ts'
import { ContainerStore } from '../server/store.ts'
import type { Pool } from 'pg'

async function createPglitePool(): Promise<{ pool: Pool; close: () => Promise<void> }> {
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const match = socketServer.getServerConn().match(/:(\d+)$/)
  if (!match) throw new Error('Failed to parse PGLiteSocketServer port')
  const pool = createDatabasePool(`postgres://postgres@127.0.0.1:${match[1]}/postgres`)
  await bootstrapSchema(pool)
  await ensureExternalIngestSchema(pool)
  return {
    pool,
    close: async () => {
      await pool.end()
      await socketServer.stop()
      await pglite.close()
    },
  }
}

describe('External Ingest Substrate — Vault, Lease Manager, Debounce Batcher, Router & Tenant Isolation', () => {
  let pool: Pool
  let closeDb: () => Promise<void>
  let tmpDir: string
  let storage: SandboxStorage
  let store: ContainerStore

  beforeAll(async () => {
    const db = await createPglitePool()
    pool = db.pool
    closeDb = db.close
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-ext-ingest-'))
    storage = new SandboxStorage(tmpDir)
    await storage.ensureWritable()
    store = new ContainerStore({
      pool,
      storage,
      container: DEFAULT_GENERIC_CONTAINER,
    })
    await store.syncContainerConfig()
  })

  afterAll(async () => {
    clearDirectoryIndexCache()
    await closeDb()
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('encrypts/decrypts credentials with AES-256-GCM + HKDF + AAD, supports rotation, fails closed in prod, and never leaks secrets', () => {
    const masterHex = 'a'.repeat(64)
    const oldHex = 'b'.repeat(64)

    const oldVault = new ExternalCredentialVault({
      masterKey: oldHex,
      isProduction: true,
    })
    const aad = {
      endpointId: 'eep_112233445566',
      ownerSubject: 'usr_alice',
      kind: 'wechat_ilink' as const,
    }
    const secretPayload = {
      botToken: 'super_secret_ilink_bot_token_999',
      contextToken: 'ctx_secret_888',
    }
    const encryptedWithOld = oldVault.encryptEndpointCredentials(secretPayload, aad)
    expect(encryptedWithOld).not.toContain('super_secret_ilink_bot_token_999')
    expect(encryptedWithOld).not.toContain('ctx_secret_888')
    const parsedOld = JSON.parse(encryptedWithOld) as Record<string, unknown>
    expect(String(parsedOld.kid)).toMatch(/^k_[a-f0-9]{12}$/)

    // P1-2: Real zero-downtime key rotation WITHOUT mutating stored DB envelopes
    const rotatedVault = new ExternalCredentialVault({
      masterKey: masterHex,
      previousMasterKeys: `v0:${oldHex}`,
      isProduction: true,
    })
    expect(rotatedVault.decryptEndpointCredentials(encryptedWithOld, aad)).toEqual(secretPayload)
    // Also supports legacy `kid: "primary"` envelopes encrypted by old key
    const legacyPrimaryEnvelope = JSON.stringify({ ...parsedOld, kid: 'primary' })
    expect(rotatedVault.decryptEndpointCredentials(legacyPrimaryEnvelope, aad)).toEqual(secretPayload)

    // Primary round-trip
    const encrypted = rotatedVault.encryptEndpointCredentials(secretPayload, aad)
    expect(rotatedVault.decryptEndpointCredentials(encrypted, aad)).toEqual(secretPayload)

    // AAD tamper checks (cross-tenant ownerSubject, cross-endpoint endpointId, cross-kind)
    for (const badAad of [
      { ...aad, ownerSubject: 'usr_bob' },
      { ...aad, endpointId: 'eep_deadbeefcafe' },
      { ...aad, kind: 'webhook' as const },
    ]) {
      let caught: unknown
      try {
        rotatedVault.decryptEndpointCredentials(encrypted, badAad)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(HttpError)
      expect((caught as HttpError).status).toBe(403)
      expect((caught as HttpError).code).toBe('credential_aad_mismatch_or_corrupt')
      expect((caught as HttpError).message).not.toContain('super_secret')
    }

    // Ciphertext bit-flip tamper check
    const tamperedObj = JSON.parse(encrypted) as { ct: string }
    const ctBuf = Buffer.from(tamperedObj.ct, 'base64url')
    ctBuf[0] = ctBuf[0]! ^ 0xff
    tamperedObj.ct = ctBuf.toString('base64url')
    expect(() => rotatedVault.decryptEndpointCredentials(JSON.stringify(tamperedObj), aad)).toThrow(
      HttpError,
    )

    // Production & OIDC hard fail-closed guard when EXTERNAL_ENDPOINT_MASTER_KEY is missing
    const warnings: string[] = []
    const prodUnconfigured = new ExternalCredentialVault({
      masterKey: null,
      isProduction: true,
      onWarn: (m) => warnings.push(m),
    })
    expect(prodUnconfigured.isConfigured()).toBe(false)
    expect(warnings.some((w) => w.includes('EXTERNAL_ENDPOINT_MASTER_KEY'))).toBe(true)
    try {
      prodUnconfigured.encryptEndpointCredentials(secretPayload, aad)
      expect.unreachable('should fail closed with 503')
    } catch (err) {
      expect(err).toBeInstanceOf(HttpError)
      expect((err as HttpError).status).toBe(503)
      expect((err as HttpError).code).toBe('credential_vault_unconfigured')
    }

    const oidcUnconfigured = new ExternalCredentialVault({
      masterKey: '',
      isProduction: false,
      authMode: 'oidc',
      onWarn: () => {},
    })
    expect(oidcUnconfigured.isConfigured()).toBe(false)
  })

  it('enforces single-active poller lease mutual exclusion, monotonic fencing, expiry takeover, and instant SIGTERM release', async () => {
    let clockMs = Date.parse('2026-12-27T10:00:00.000Z')
    const now = () => new Date(clockMs)

    const domain = createExternalIngestDomain({
      pool,
      store,
      storage,
      config: {
        masterKey: 'c'.repeat(64),
        batchPollIntervalMs: 0,
      },
      claimScanIntervalMs: 0,
      now,
    })

    const ep = await domain.createEndpoint(
      'usr_lease',
      {
        kind: 'wechat_ilink',
        displayName: '微信速递',
        status: 'active',
      },
      { botToken: 'tok_lease_secret' },
    )
    // Verify DTO never leaks secrets
    expect(ep.hasCredentials).toBe(true)
    expect(ep.credentialKid).toMatch(/^k_[a-f0-9]{12}$/)
    expect(JSON.stringify(ep)).not.toContain('tok_lease_secret')

    const podA = new PollerLeaseManager(pool, {
      leaseOwner: 'pod-a:1001:aaaa',
      leaseTtlMs: 45_000,
      claimScanIntervalMs: 0,
      now,
    })
    const podB = new PollerLeaseManager(pool, {
      leaseOwner: 'pod-b:1002:bbbb',
      leaseTtlMs: 45_000,
      claimScanIntervalMs: 0,
      now,
    })

    // Concurrent race between Pod A and Pod B -> strictly ONE wins
    const [claimsA, claimsB] = await Promise.all([
      podA.claimAvailableLeases(['wechat_ilink'], 4),
      podB.claimAvailableLeases(['wechat_ilink'], 4),
    ])
    const totalClaimed = claimsA.length + claimsB.length
    expect(totalClaimed).toBe(1)

    const winner = claimsA.length === 1 ? podA : podB
    const loser = claimsA.length === 1 ? podB : podA
    const firstLease = (claimsA[0] ?? claimsB[0])!
    expect(firstLease.endpoint.id).toBe(ep.id)
    expect(firstLease.fencingToken).toBe(1)

    // Winner renews cleanly with exact fencing token; stale token rejected
    clockMs += 15_000
    expect((await winner.renewLease(ep.id, 1)).renewed).toBe(true)
    expect((await winner.renewLease(ep.id, 0)).renewed).toBe(false)
    expect(await winner.verifyFencingToken(ep.id, 1)).toBe(true)

    // Loser cannot steal before expiry
    expect((await loser.claimAvailableLeases(['wechat_ilink'], 4)).length).toBe(0)

    // Advance past 45s TTL -> P1-3: expired lease CANNOT be resurrected by old owner BEFORE takeover!
    clockMs += 50_000
    expect((await winner.renewLease(ep.id, 1)).renewed).toBe(false)

    // Loser takes over cleanly with incremented fencing token = 2
    const takeover = await loser.claimAvailableLeases(['wechat_ilink'], 4)
    expect(takeover.length).toBe(1)
    expect(takeover[0]!.fencingToken).toBe(2)

    // Old winner attempting to renew with token 1 fails fencing check immediately
    expect((await winner.renewLease(ep.id, 1)).renewed).toBe(false)
    expect(await winner.verifyFencingToken(ep.id, 1)).toBe(false)
    expect(await loser.verifyFencingToken(ep.id, 2)).toBe(true)

    // Graceful SIGTERM drain: releaseAllForOwner() releases immediately so pod C claims at T+0ms
    const releasedCount = await loser.releaseAllForOwner()
    expect(releasedCount).toBe(1)

    const podC = new PollerLeaseManager(pool, {
      leaseOwner: 'pod-c:1003:cccc',
      leaseTtlMs: 45_000,
      claimScanIntervalMs: 0,
      now,
    })
    const immediateClaim = await podC.claimAvailableLeases(['wechat_ilink'], 4)
    expect(immediateClaim.length).toBe(1)
    expect(immediateClaim[0]!.fencingToken).toBe(3)

    // Verify live start()/scanAndSpawnOnce() spawns poller & revokes AbortSignal on stop()
    const epLive = await domain.createEndpoint(
      'usr_lease_live',
      {
        kind: 'wechat_ilink',
        displayName: 'Live Poller',
        status: 'active',
      },
      { botToken: 'tok_live_poller' },
    )
    let pollerStarted = false
    let pollerAborted = false
    let liveReleaseCalled = false
    const livePod = new PollerLeaseManager(pool, {
      leaseOwner: 'pod-live:2001:dddd',
      leaseTtlMs: 45_000,
      renewIntervalMs: 60_000,
      claimScanIntervalMs: 0,
      now,
    })
    const liveConnectors = new Map<
      'wechat_ilink',
      IngestConnector
    >([
      [
        'wechat_ilink',
        {
          kind: 'wechat_ilink',
          mode: 'long_poll',
          runPoller: async (ctx) => {
            pollerStarted = true
            await new Promise<void>((resolve) => {
              if (ctx.signal.aborted) {
                pollerAborted = true
                resolve()
                return
              }
              ctx.signal.addEventListener(
                'abort',
                () => {
                  pollerAborted = true
                  resolve()
                },
                { once: true },
              )
            })
          },
          onLeaseRelease: async () => {
            liveReleaseCalled = true
          },
        },
      ],
    ])
    livePod.start(liveConnectors, {
      decryptCredentials: (e) => domain.ingestService.decryptEndpointCredentials(e),
      enqueueItem: (it) => domain.enqueueItem(it),
      updateCursorState: async () => {},
      updateCredentials: async () => {},
      markReauthRequired: async () => {},
    })
    const spawned = await livePod.scanAndSpawnOnce()
    expect(spawned).toBe(1)
    expect(pollerStarted).toBe(true)
    expect(livePod.getActivePollerIds()).toContain(epLive.id)
    await livePod.stop()
    expect(pollerAborted).toBe(true)
    expect(liveReleaseCalled).toBe(true)
    const afterStopRow = await pool.query(`SELECT lease_owner FROM external_endpoints WHERE id = $1`, [
      epLive.id,
    ])
    expect(afterStopRow.rows[0]?.lease_owner).toBeNull()

    // Revoke endpoint wipes credentials, cursor state, and lease atomically
    let releaseHookCalled = false
    const dummyConn: IngestConnector = {
      kind: 'wechat_ilink',
      mode: 'long_poll',
      onLeaseRelease: async () => {
        releaseHookCalled = true
      },
    }
    domain.registerConnector(dummyConn)
    await domain.revokeEndpoint('usr_lease', ep.id)
    expect(releaseHookCalled).toBe(true)

    const rawRow = await pool.query(`SELECT * FROM external_endpoints WHERE id = $1`, [ep.id])
    expect(rawRow.rows[0]?.status).toBe('revoked')
    expect(rawRow.rows[0]?.encrypted_credentials_json).toBeNull()
    expect(rawRow.rows[0]?.lease_owner).toBeNull()
    expect(rawRow.rows[0]?.lease_expires_at).toBeNull()
  })

  it('collapses rapid bursts with 20s sliding / 90s capped debounce, deduplicates msg_id & sha256, routes #project & Personal Space, and refreshes 0-token dir-index', async () => {
    let clockMs = Date.parse('2026-12-27T11:00:00.000Z')
    const now = () => new Date(clockMs)

    const { project: projAlpha } = await store.createProject('usr_alice', { title: '华东政务云投标' })
    const { project: projBeta } = await store.createProject('usr_alice', { title: '华东智慧园区方案' })
    const { project: projBob } = await store.createProject('usr_bob', { title: '华东政务云投标' })

    const emittedEvents: ExternalIngestMeshEventInput[] = []
    const receipts: Array<{ batchId: string; itemCount: number }> = []

    const domain = createExternalIngestDomain({
      pool,
      store,
      storage,
      config: {
        masterKey: 'd'.repeat(64),
        batchPollIntervalMs: 0,
      },
      claimScanIntervalMs: 0,
      now,
      emitMeshEvent: async (evt) => {
        emittedEvents.push(evt)
        return { signalId: `sig_mesh_${emittedEvents.length}` }
      },
    })
    domain.registerConnector({
      kind: 'wechat_ilink',
      mode: 'long_poll',
      sendBatchReceipt: async (ctx) => {
        receipts.push({ batchId: ctx.batchId, itemCount: ctx.itemCount })
        return { sent: true }
      },
    })

    const ep = await domain.createEndpoint(
      'usr_alice',
      {
        kind: 'wechat_ilink',
        displayName: 'Alice 微信速递',
        status: 'active',
        defaultProjectId: projAlpha.id,
        debounceWindowMs: 20_000,
        wakeupPolicy: 'passive_index',
      },
      { botToken: 'tok_alice_1' },
    )

    // Capture initial 0-token dir-index signature before external ingest
    const beforeFiles = await store.listProjectFiles(projAlpha.id)
    const beforeIndex = buildProjectDirectoryIndex({
      projectId: projAlpha.id,
      files: beforeFiles,
      hideWorking: false,
    })

    // Enqueue 6 rapid items across 75 seconds -> sliding +20s, capped strictly at created_at + 90s
    const batchIds = new Set<string>()
    for (let i = 0; i < 6; i += 1) {
      clockMs = Date.parse('2026-12-27T11:00:00.000Z') + i * 15_000 // 0s, 15s, 30s, 45s, 60s, 75s
      const res = await domain.enqueueItem({
        endpointId: ep.id,
        ownerSubject: 'usr_alice',
        externalMsgId: `wx_msg_${i + 1}`,
        contentKind: 'text',
        filename: `note_${i + 1}.md`,
        mimeType: 'text/markdown; charset=utf-8',
        data: Buffer.from(`CONFIDENTIAL_RAW_PROSE_SHOULD_NOT_LEAK_${i + 1}`, 'utf8'),
      })
      expect(res.deduplicated).toBe(false)
      expect(res.flushed).toBe(false)
      expect(res.targetProjectId).toBe(projAlpha.id)
      batchIds.add(res.batchId)
    }
    expect(batchIds.size).toBe(1)
    const singleBatchId = [...batchIds][0]!

    // Verify dedupe check 1: duplicate external_msg_id
    const dupMsg = await domain.enqueueItem({
      endpointId: ep.id,
      ownerSubject: 'usr_alice',
      externalMsgId: 'wx_msg_1',
      contentKind: 'text',
      filename: 'note_1.md',
      mimeType: 'text/markdown; charset=utf-8',
      data: Buffer.from('CONFIDENTIAL_RAW_PROSE_SHOULD_NOT_LEAK_1', 'utf8'),
    })
    expect(dupMsg.deduplicated).toBe(true)
    expect(dupMsg.dedupeReason).toBe('external_msg_id')

    // Verify dedupe check 2: different external_msg_id with identical SHA-256 inside collecting batch
    const dupSha = await domain.enqueueItem({
      endpointId: ep.id,
      ownerSubject: 'usr_alice',
      externalMsgId: 'wx_msg_dup_sha',
      contentKind: 'text',
      filename: 'copy_note_1.md',
      mimeType: 'text/markdown; charset=utf-8',
      data: Buffer.from('CONFIDENTIAL_RAW_PROSE_SHOULD_NOT_LEAK_1', 'utf8'),
    })
    expect(dupSha.deduplicated).toBe(true)
    expect(dupSha.dedupeReason).toBe('sha256')

    // Verify 90s cap: item 6 arrived at T=75s (75+20=95s), so flush_after_at MUST be capped at T=90s!
    const batchRow = await pool.query(`SELECT * FROM external_ingest_batches WHERE id = $1`, [
      singleBatchId,
    ])
    expect(Number(batchRow.rows[0]?.item_count)).toBe(6)
    expect(new Date(String(batchRow.rows[0]?.flush_after_at)).toISOString()).toBe(
      '2026-12-27T11:01:30.000Z',
    )

    // At T=89s: NOT due yet
    clockMs = Date.parse('2026-12-27T11:01:29.000Z')
    expect((await domain.flushDueBatchesOnce()).length).toBe(0)

    // At T=90s: Flushes all 6 items + 00_收件摘要.md as ONE batch & ONE zero-prose mesh event!
    clockMs = Date.parse('2026-12-27T11:01:30.000Z')
    const flushed = await domain.flushDueBatchesOnce()
    expect(flushed.length).toBe(1)
    expect(flushed[0]!.batchId).toBe(singleBatchId)
    expect(flushed[0]!.archivedItems.length).toBe(6)
    expect(flushed[0]!.archivedPaths.some((p) => p.endsWith('/00_收件摘要.md'))).toBe(true)
    expect(flushed[0]!.archivedFolder.startsWith('01-原始资料/外部收件/2026-12-27_wechat_ilink_')).toBe(
      true,
    )
    expect(flushed[0]!.receiptSent).toBe(true)
    expect(receipts.length).toBe(1)

    // Verify 0-token dir-index automatically refreshed with new filesSignature!
    const afterFiles = await store.listProjectFiles(projAlpha.id)
    const afterIndex = buildProjectDirectoryIndex({
      projectId: projAlpha.id,
      files: afterFiles,
      hideWorking: false,
    })
    expect(afterIndex.filesSignature).not.toBe(beforeIndex.filesSignature)
    expect(flushed[0]!.directoryIndexSignature).toBe(afterIndex.filesSignature)
    expect(afterIndex.byBucket.input.fileCount).toBe(7) // 6 items + 00_收件摘要.md

    // Verify Zero-Prose Mesh Event Guarantee
    expect(emittedEvents.length).toBe(1)
    const evt = emittedEvents[0]!
    expect(evt.topic).toBe('external.ingest.batch')
    expect(evt.trustLevel).toBe('untrusted_external')
    expect(evt.wakeupPolicy).toBe('passive_index')
    expect(evt.fromUri).toBe(`source://usr_alice/wechat_ilink/${ep.id}`)
    expect(evt.toUri).toBe(`agent://project/${projAlpha.id}/frontdesk`)
    expect(evt.attachments.length).toBe(6)
    expect(JSON.stringify(evt)).not.toContain('CONFIDENTIAL_RAW_PROSE_SHOULD_NOT_LEAK')

    // Verify `#项目名` unique substring override routes to projBeta instead of default projAlpha!
    expect(parseHashProjectTag('#智慧园区 现场纪要').tag).toBe('智慧园区')
    const tagRes = await domain.enqueueItem({
      endpointId: ep.id,
      ownerSubject: 'usr_alice',
      externalMsgId: 'wx_msg_tag_beta',
      contentKind: 'text',
      filename: 'site_notes.md',
      mimeType: 'text/markdown; charset=utf-8',
      routingText: '#智慧园区 现场补充材料',
      data: Buffer.from('园区补充材料正文', 'utf8'),
      flushImmediately: true,
    })
    expect(tagRes.targetKind).toBe('project')
    expect(tagRes.targetProjectId).toBe(projBeta.id)
    expect(tagRes.archivedPath).toContain('01-原始资料/外部收件/')

    // Verify Personal Space fallback when endpoint has no defaultProjectId and tag is unmatched/ambiguous
    await domain.updateEndpoint('usr_alice', ep.id, { defaultProjectId: null })
    const psRes = await domain.enqueueItem({
      endpointId: ep.id,
      ownerSubject: 'usr_alice',
      externalMsgId: 'wx_msg_personal',
      contentKind: 'text',
      filename: 'loose_note.md',
      mimeType: 'text/markdown; charset=utf-8',
      routingText: '#华东 两个项目都匹配所以歧义回退个人空间',
      data: Buffer.from('个人收件箱备忘内容', 'utf8'),
      flushImmediately: true,
    })
    expect(psRes.targetKind).toBe('personal_space')
    expect(psRes.targetProjectId).toBeNull()
    expect(psRes.archivedPath).toMatch(/^外部收件箱\/2026-12-27_wechat_ilink_/)
    const shared = await store.listSharedSpaces('usr_alice')
    expect(shared.customerFiles.some((f) => f.id === psRes.archivedFileId)).toBe(true)

    // Verify post-archival 24h SHA-256 dedupe on Personal Space
    const dupAfterArchive = await domain.enqueueItem({
      endpointId: ep.id,
      ownerSubject: 'usr_alice',
      externalMsgId: 'wx_msg_personal_dup2',
      contentKind: 'text',
      filename: 'loose_note_again.md',
      mimeType: 'text/markdown; charset=utf-8',
      data: Buffer.from('个人收件箱备忘内容', 'utf8'),
      dedupeWithinHours: 24,
      flushImmediately: true,
    })
    expect(dupAfterArchive.deduplicated).toBe(true)
    expect(dupAfterArchive.dedupeReason).toBe('sha256')
    expect(dupAfterArchive.archivedFileId).toBe(psRes.archivedFileId)

    // Verify filename & magic-byte sanitization rejects dangerous extensions and fake PDFs
    await expect(
      domain.enqueueItem({
        endpointId: ep.id,
        ownerSubject: 'usr_alice',
        externalMsgId: 'wx_bad_exe',
        contentKind: 'file',
        filename: 'payload.exe',
        mimeType: 'application/octet-stream',
        data: Buffer.from('MZfakepe', 'utf8'),
      }),
    ).rejects.toMatchObject({ status: 415 })

    await expect(
      domain.enqueueItem({
        endpointId: ep.id,
        ownerSubject: 'usr_alice',
        externalMsgId: 'wx_fake_pdf',
        contentKind: 'file',
        filename: 'fake.pdf',
        mimeType: 'application/pdf',
        data: Buffer.from('NOT_A_REAL_PDF_HEADER', 'utf8'),
      }),
    ).rejects.toMatchObject({ status: 415, code: 'invalid_pdf_magic' })

    // Verify strict tenant isolation: Alice cannot access/update/revoke Bob's project or Bob's endpoint
    await expect(
      domain.enqueueItem({
        endpointId: ep.id,
        ownerSubject: 'usr_alice',
        externalMsgId: 'wx_xtenant_proj',
        contentKind: 'text',
        filename: 'x.md',
        mimeType: 'text/markdown',
        explicitProjectId: projBob.id,
        data: Buffer.from('cross tenant attempt', 'utf8'),
      }),
    ).rejects.toMatchObject({ status: 403, code: 'forbidden' })

    await expect(domain.getEndpoint('usr_bob', ep.id)).rejects.toMatchObject({
      status: 403,
      code: 'forbidden',
    })
    await expect(
      domain.updateEndpoint('usr_bob', ep.id, { displayName: 'hijack' }),
    ).rejects.toMatchObject({ status: 403, code: 'forbidden' })
    await expect(domain.revokeEndpoint('usr_bob', ep.id)).rejects.toMatchObject({
      status: 403,
      code: 'forbidden',
    })

    // Verify urgent wakeup blocked without explicit config.allowUrgentWakeup=true
    await expect(
      domain.updateEndpoint('usr_alice', ep.id, { wakeupPolicy: 'urgent' }),
    ).rejects.toMatchObject({ status: 403, code: 'urgent_wakeup_not_enabled' })

    // Sanity check sha256 utility
    expect(createHash('sha256').update('个人收件箱备忘内容').digest('hex')).toBe(psRes.sha256)
  })

  it('enforces R6/R8 hardening: endpoint caps, credentialed active guard, stale flushing recovery, failed-retry, and concurrent immediate flush (P1-4/P1-5/P1-6)', async () => {
    let clockMs = Date.parse('2026-12-27T14:00:00.000Z')
    const now = () => new Date(clockMs)
    const { project: projQ } = await store.createProject('usr_hard', { title: '加固项目' })
    const { project: projOther } = await store.createProject('usr_other_hard', { title: '他租户项目' })

    const domain = createExternalIngestDomain({
      pool,
      store,
      storage,
      config: { masterKey: 'f'.repeat(64), batchPollIntervalMs: 0, maxProjectStorageBytes: 50 },
      claimScanIntervalMs: 0,
      now,
    })

    // P1-6: Reject credential-free status='active', cross-tenant defaultTargetUri, oversized config, and >16 endpoints
    await expect(
      domain.createEndpoint('usr_hard', { kind: 'wechat_ilink', displayName: 'NoCred', status: 'active' }),
    ).rejects.toMatchObject({ status: 400, code: 'credentials_required_for_active_endpoint' })
    await expect(
      domain.createEndpoint('usr_hard', {
        kind: 'webhook',
        displayName: 'CrossTenantUri',
        defaultTargetUri: `agent://project/${projOther.id}/frontdesk`,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'forbidden' })
    await expect(
      domain.createEndpoint('usr_hard', {
        kind: 'webhook',
        displayName: 'HugeCfg',
        config: { blob: 'x'.repeat(9000) },
      }),
    ).rejects.toMatchObject({ status: 413, code: 'endpoint_config_too_large' })

    const createdIds: string[] = []
    for (let i = 0; i < 16; i += 1) {
      const ep = await domain.createEndpoint('usr_hard', { kind: 'webhook', displayName: `WH-${i}` })
      createdIds.push(ep.id)
    }
    await expect(
      domain.createEndpoint('usr_hard', { kind: 'webhook', displayName: 'WH-17' }),
    ).rejects.toMatchObject({ status: 409, code: 'endpoint_limit_exceeded' })
    await domain.revokeEndpoint('usr_hard', createdIds[0]!)

    // P1-4: Flush failure due to storage quota marks item failed (no permanent dedupe poisoning!)
    const epActive = await domain.createEndpoint(
      'usr_hard',
      { kind: 'webhook', displayName: 'ActiveWH', status: 'active', defaultProjectId: projQ.id },
      { secret: 'wh_sec' },
    )
    await expect(
      domain.enqueueItem({
        endpointId: epActive.id,
        ownerSubject: 'usr_hard',
        externalMsgId: 'retry_after_quota',
        contentKind: 'text',
        filename: 'big.md',
        mimeType: 'text/markdown',
        data: Buffer.from('A'.repeat(200), 'utf8'),
        flushImmediately: true,
      }),
    ).rejects.toMatchObject({ status: 413 })

    // Retry SAME external_msg_id on a domain with sufficient quota -> succeeds cleanly!
    const domainUnbounded = createExternalIngestDomain({
      pool,
      store,
      storage,
      config: { masterKey: 'f'.repeat(64), batchPollIntervalMs: 0, maxProjectStorageBytes: 0 },
      claimScanIntervalMs: 0,
      now,
    })
    const retried = await domainUnbounded.enqueueItem({
      endpointId: epActive.id,
      ownerSubject: 'usr_hard',
      externalMsgId: 'retry_after_quota',
      contentKind: 'text',
      filename: 'big.md',
      mimeType: 'text/markdown',
      data: Buffer.from('A'.repeat(200), 'utf8'),
      flushImmediately: true,
    })
    expect(retried.deduplicated).toBe(false)
    expect(retried.archivedFileId).toBeTruthy()

    // P1-5: Concurrent flushImmediately calls never contend or return null archivedFileId
    const [imm1, imm2] = await Promise.all([
      domainUnbounded.enqueueItem({
        endpointId: epActive.id,
        ownerSubject: 'usr_hard',
        externalMsgId: 'conc_imm_1',
        contentKind: 'text',
        filename: 'c1.md',
        mimeType: 'text/markdown',
        data: Buffer.from('concurrent 1', 'utf8'),
        flushImmediately: true,
      }),
      domainUnbounded.enqueueItem({
        endpointId: epActive.id,
        ownerSubject: 'usr_hard',
        externalMsgId: 'conc_imm_2',
        contentKind: 'text',
        filename: 'c2.md',
        mimeType: 'text/markdown',
        data: Buffer.from('concurrent 2', 'utf8'),
        flushImmediately: true,
      }),
    ])
    expect(imm1.archivedFileId).toBeTruthy()
    expect(imm2.archivedFileId).toBeTruthy()
    expect(imm1.batchId).not.toBe(imm2.batchId)

    // P1-4: Stale 'flushing' batch left behind by simulated pod crash is reclaimed on flushDueBatchesOnce
    const staged = await domainUnbounded.enqueueItem({
      endpointId: epActive.id,
      ownerSubject: 'usr_hard',
      externalMsgId: 'crash_recover_1',
      contentKind: 'text',
      filename: 'recover.md',
      mimeType: 'text/markdown',
      data: Buffer.from('survives crash', 'utf8'),
    })
    await pool.query(
      `UPDATE external_ingest_batches SET status = 'flushing', updated_at = $2::timestamptz WHERE id = $1`,
      [staged.batchId, new Date(clockMs - 180_000).toISOString()],
    )
    const recovered = await domainUnbounded.flushDueBatchesOnce()
    expect(recovered.some((r) => r.batchId === staged.batchId && r.archivedItems.length === 1)).toBe(true)
  })
})
