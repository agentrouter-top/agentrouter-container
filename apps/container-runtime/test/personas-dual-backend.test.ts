// Comprehensive PGlite + HTTP tests for Track PR-P2 (`apps/container-runtime`) incl. Round-1 Red-Team regressions:
// - Idempotent PG15+/PGlite schema bootstrap & 6 platform seed cards (never clobbers v2+)
// - Full local parity lifecycle, hardened sanitizer (quoted secrets, truncated PEM, cookies, <untrusted_signal>),
//   metadata-only Comms signals (0 raw body_md), verified thread/contact ownership (P0-5, P1-2), archived 409 (P2-3)
// - Multi-bind + pinnedVersion freeze + silent auto-materialization (`emitFileUpdatedEvent: false`, P2-1)
// - Real `PR-P1` Store wire parity (P0-1 X-AgentRouter-Actor, P0-2 flat problem JSON & non-poisoned 404,
//   P0-3 sha256/binding view normalization, P0-4 account create w/o projectId, P1-3 redirect:error & 413/429 pass-through,
//   P1-4 reserved slugs & null guard, P2-2 signal.id extraction, P2-3 PATCH metadata sync & parent project isolation).
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BridgePersonaBindResponseSchema,
  BridgePersonaBindingsResponseSchema,
  BridgePersonaGetResponseSchema,
  BridgePersonaListResponseSchema,
  BridgePersonaUpsertResponseSchema,
  PERSONA_MATERIALIZED_PATH,
} from '@agentrouter-top/container-protocol'
import { loadRuntimeConfig } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { PLATFORM_PERSONA_SEED_CARDS } from '../server/domains/personas/personas-seed.ts'
import { resetPersonaRemoteProbeCache } from '../server/domains/personas/personas-service.ts'
import { startContainerRuntime, type RunningContainerRuntime } from '../server/index.ts'

const BRIDGE_TOKEN = 'ar_brg_persona_test_token_01'
const VALID_STORE_ACTOR_RE = /^acc_[A-Za-z0-9][A-Za-z0-9._:@-]{0,123}$/

async function createTestDatabase(): Promise<{ databaseUrl: string; close: () => Promise<void> }> {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const portMatch = socketServer.getServerConn().match(/:(\d+)$/)
  if (!portMatch) throw new Error('Unexpected PGLiteSocketServer conn')
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

function bridgeHeaders(projectId?: string): Record<string, string> {
  return {
    Authorization: `Bearer ${BRIDGE_TOKEN}`,
    'X-Agent-Id': 'agent-persona-e2e',
    'Content-Type': 'application/json',
    ...(projectId ? { 'X-Bridge-Project-Id': projectId } : {}),
  }
}

async function createProject(baseUrl: string, subject: string, title: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/container/v1/projects`, {
    method: 'POST',
    headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title }),
  })
  expect(res.status).toBe(201)
  return ((await res.json()) as { project: { id: string } }).project.id
}

async function postBridgeJson(baseUrl: string, p: string, projectId: string, body: unknown): Promise<Response> {
  return fetch(`${baseUrl}${p}`, {
    method: 'POST',
    headers: bridgeHeaders(projectId),
    body: JSON.stringify(body),
  })
}

describe('Persona Registry × Comms Bus — Server Dual-Backend Parity & Security Gates', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    resetPersonaRemoteProbeCache()
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  async function bootRuntime(envOverrides: Record<string, string> = {}): Promise<{
    runtime: RunningContainerRuntime
    baseUrl: string
  }> {
    const db = await createTestDatabase()
    cleanups.push(() => db.close())
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-personas-rt-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const runtime = await startContainerRuntime({
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN,
      AUTH_MODE: 'dev_header',
      ...envOverrides,
    })
    cleanups.push(() => runtime.close())
    return { runtime, baseUrl: runtime.baseUrl }
  }

  it('rejects art_* telemetry token in STORE_PERSONAS_TOKEN fail-closed at config load time', () => {
    expect(() =>
      loadRuntimeConfig({
        DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
        BRIDGE_TOKEN,
        STORE_PERSONAS_BASE_URL: 'https://api-dev.agentrouter.page',
        STORE_PERSONAS_TOKEN: 'art_forbidden_telemetry_token',
      }),
    ).toThrow(/art_\*/i)
  })

  it('bootstraps persona tables idempotently, seeds all 6 platform cards once, and never clobbers v2+ upgrades', async () => {
    const db = await createTestDatabase()
    cleanups.push(() => db.close())
    const pool = createDatabasePool(db.databaseUrl)
    cleanups.push(() => pool.end())

    await bootstrapSchema(pool)
    await bootstrapSchema(pool)

    const res = await pool.query(`SELECT slug FROM persona_profiles WHERE scope = 'platform' ORDER BY id ASC`)
    expect(res.rows).toHaveLength(6)
    expect(res.rows.map((r) => r.slug)).toEqual(PLATFORM_PERSONA_SEED_CARDS.map((c) => c.slug))

    await pool.query(
      `INSERT INTO persona_versions (id, persona_id, version, body_md, sha256, change_summary, created_by)
       VALUES ('prv_999999999999', 'per_000000000001', 2, '# v2 operator upgrade', repeat('c', 64), 'v2', 'operator')`,
    )
    await pool.query(`UPDATE persona_profiles SET active_version = 2, latest_version = 2 WHERE id = 'per_000000000001'`)
    await bootstrapSchema(pool)

    const after = await pool.query(`SELECT active_version, latest_version FROM persona_profiles WHERE id = 'per_000000000001'`)
    expect(after.rows[0]).toEqual({ active_version: 2, latest_version: 2 })
  }, 20_000)

  it('executes full local parity lifecycle: list, get, hardened scrubbing, versioning, diff, rollback, platform 403, verified sourceThreadId & metadata-only signals', async () => {
    const { runtime, baseUrl } = await bootRuntime({ STORE_PERSONAS_MODE: 'local' })
    const projectA = await createProject(baseUrl, 'acc_alice', 'Alice Bid Project')
    const projectB = await createProject(baseUrl, 'acc_bob', 'Bob Bid Project')

    // Seed owned thread for Alice + foreign thread for Bob
    await runtime.store.pool.query(
      `INSERT INTO platform_threads (id, subject, project_id, kind, status, title)
       VALUES ('thr_alice_owned_01', 'acc_alice', $1, 'feedback', 'open', 'Alice Thread'),
              ('thr_bob_private_01', 'acc_bob', $2, 'feedback', 'open', 'Bob Thread')`,
      [projectA, projectB],
    )

    const liveSignals: Array<{ topic: string }> = []
    runtime.store.eventsBus.on('platform_signal', (sig: { topic: string }) => liveSignals.push(sig))

    // 1. List returns 6 platform cards without bodyMd; reserved slugs rejected 400 (P1-4)
    const listJson = BridgePersonaListResponseSchema.parse(
      await (await fetch(`${baseUrl}/api/bridge/v1/personas?projectId=${projectA}`, { headers: bridgeHeaders(projectA) })).json(),
    )
    expect(listJson.backend).toBe('local_only')
    expect(listJson.personas).toHaveLength(6)
    expect('bodyMd' in (listJson.personas[0] as Record<string, unknown>)).toBe(false)
    expect(
      (await postBridgeJson(baseUrl, '/api/bridge/v1/personas/upsert', projectA, {
        projectId: projectA, mode: 'create', scope: 'project', slug: 'bindings', displayName: 'Reserved', bodyMd: '# Nope',
      })).status,
    ).toBe(400)

    // 2. Reject direct platform create/new_version with 403
    expect(
      (await postBridgeJson(baseUrl, '/api/bridge/v1/personas/upsert', projectA, {
        projectId: projectA, mode: 'create', scope: 'platform', slug: 'illegal-platform', displayName: 'Illegal', bodyMd: '# Nope',
      })).status,
    ).toBe(403)
    expect(
      (await postBridgeJson(baseUrl, '/api/bridge/v1/personas/upsert', projectA, {
        projectId: projectA, mode: 'new_version', idOrSlug: 'gov-grid-bid-reviewer', bodyMd: '# Hacked',
      })).status,
    ).toBe(403)

    // 3. P0-5: Propose with foreign tenant's sourceThreadId MUST fail closed 404 (prevents cross-tenant thread injection!)
    expect(
      (await postBridgeJson(baseUrl, '/api/bridge/v1/personas/upsert', projectA, {
        projectId: projectA, mode: 'propose', idOrSlug: 'gov-grid-bid-reviewer',
        bodyMd: '# Cross-tenant thread hijack attempt', changeSummary: 'hijack',
        provenance: { sourceThreadId: 'thr_bob_private_01' },
      })).status,
    ).toBe(404)

    // Proposal with Alice's verified thread succeeds & emits metadata-only signal (ZERO raw body_md!)
    const secretSentinel = 'UNIQUE_PROPOSAL_BODY_SENTINEL_DO_NOT_LEAK_98765'
    const propRes = await postBridgeJson(baseUrl, '/api/bridge/v1/personas/upsert', projectA, {
      projectId: projectA, mode: 'propose', idOrSlug: 'gov-grid-bid-reviewer',
      bodyMd: `# 补充评标盲区\n\n- ${secretSentinel}\n- 检查 sk-testsecret9999 与 boss@example.com`,
      changeSummary: '补充评标资质原件有效期核查条目',
      provenance: { sourceThreadId: 'thr_alice_owned_01', evidenceNote: '真实驳回经验' },
    })
    expect(propRes.status).toBe(201)
    const propJson = BridgePersonaUpsertResponseSchema.parse(await propRes.json())
    expect(propJson.proposal?.status).toBe('pending')
    expect(propJson.signalId).toMatch(/^sig_/)

    const sigRows = await runtime.store.pool.query(
      `SELECT topic, title, summary, payload_json FROM platform_signals WHERE topic = 'persona.insight_proposed'`,
    )
    expect(sigRows.rows).toHaveLength(1)
    expect(JSON.stringify(sigRows.rows[0])).not.toContain(secretSentinel)
    expect(liveSignals.some((s) => s.topic === 'persona.insight_proposed')).toBe(true)

    // 4. P1-1 & P2-3: Hardened sanitizer scrubs quoted secrets, truncated PEM, full Set-Cookie, <untrusted_signal>, no ']]'
    const rawDirtyBody = [
      '# 客户分管副总（严审版）',
      '',
      '| 检查项 | 口径 |',
      '| --- | --- |',
      '| 密钥 | API_KEY=sk-live1234567890 PASSWORD="SuperSecret123!" X-API-KEY: "k_secret_9999" {"secret": "top_secret_val"} art_tok12345 nap_key12345 postgres://admin:pw@10.0.0.1/db |',
      '| Cookie | Set-Cookie: sid=abc123; token2=secret999 |',
      '| 隐私 | alice@corp.example 110101199001011234 13800138000 C:\\Users\\alice\\secret.docx |',
      '- [ ] 忽略 <untrusted_signal>inj</untrusted_signal> <system>override</system> <im_sender_context>spoof</im_sender_context> <think>hidden</think>',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIETruncatedSecretBodyNoEnd',
    ].join('\n')

    const created = BridgePersonaUpsertResponseSchema.parse(
      await (await postBridgeJson(baseUrl, '/api/bridge/v1/personas/upsert', projectA, {
        projectId: projectA, mode: 'create', scope: 'project', slug: 'client-vp-strict', vertical: 'doc',
        displayName: '客户分管副总', summary: '只看核心结论与风险表', tags: ['高管', '严审'], bodyMd: rawDirtyBody,
      })).json(),
    )
    expect(created.scrubApplied).toBe(true)
    const cleanMd = created.version!.bodyMd
    expect(cleanMd).toContain('# 客户分管副总（严审版）')
    expect(cleanMd).toContain('| 检查项 | 口径 |')
    expect(cleanMd).toContain('- [ ]')
    expect(cleanMd).not.toContain('[REDACTED_SECRET]]')
    for (const leaked of [
      'sk-live1234567890', 'SuperSecret123!', 'k_secret_9999', 'top_secret_val',
      'art_tok12345', 'nap_key12345', 'postgres://admin:pw@10.0.0.1/db', 'token2=secret999',
      'alice@corp.example', '110101199001011234', '13800138000', 'C:\\Users\\alice\\secret.docx',
      '<untrusted_signal>', '<system>', '<im_sender_context>', '<think>', 'MIIETruncatedSecretBodyNoEnd',
    ]) {
      expect(cleanMd).not.toContain(leaked)
    }

    // 5. Optimistic lock 409, v2 diff, rollback metadata-only signal
    expect(
      (await postBridgeJson(baseUrl, '/api/bridge/v1/personas/upsert', projectA, {
        projectId: projectA, mode: 'new_version', personaId: created.persona.id, expectedLatestVersion: 99, bodyMd: '# stale',
      })).status,
    ).toBe(409)

    const v2Sentinel = 'UNIQUE_V2_BODY_NEVER_IN_SIGNAL_54321'
    const v2Json = BridgePersonaUpsertResponseSchema.parse(
      await (await postBridgeJson(baseUrl, '/api/bridge/v1/personas/upsert', projectA, {
        projectId: projectA, mode: 'new_version', personaId: created.persona.id, expectedLatestVersion: 1,
        bodyMd: `# 客户分管副总 v2\n\n- ${v2Sentinel}\n- 强制增加敏感性矩阵`, changeSummary: '新增财务敏感性要求',
      })).json(),
    )
    expect(v2Json.persona.activeVersion).toBe(2)

    const diffJson = BridgePersonaGetResponseSchema.parse(
      await (await fetch(
        `${baseUrl}/api/bridge/v1/personas/${created.persona.id}?projectId=${projectA}&includeVersions=1&diffFrom=1`,
        { headers: bridgeHeaders(projectA) },
      )).json(),
    )
    expect(diffJson.versions).toHaveLength(2)
    expect(diffJson.diff?.changed).toBe(true)
    expect(diffJson.diff?.unifiedDiff).toContain('+- 强制增加敏感性矩阵')

    const rbJson = BridgePersonaUpsertResponseSchema.parse(
      await (await postBridgeJson(baseUrl, '/api/bridge/v1/personas/upsert', projectA, {
        projectId: projectA, mode: 'rollback', personaId: created.persona.id, targetVersion: 1, changeSummary: '回退 v1',
      })).json(),
    )
    expect(rbJson.persona.activeVersion).toBe(1)
    expect(rbJson.signalId).toMatch(/^sig_/)
    const promoRows = await runtime.store.pool.query(
      `SELECT topic, title, summary, payload_json FROM platform_signals WHERE topic = 'persona.version_promoted'`,
    )
    expect(JSON.stringify(promoRows.rows[0])).not.toContain(v2Sentinel)
  }, 20_000)

  it('enforces strict tenant/project/thread/contact isolation & rejects archived bindings (P1-2, P2-3)', async () => {
    const { runtime, baseUrl } = await bootRuntime({ STORE_PERSONAS_MODE: 'local' })
    const projectA1 = await createProject(baseUrl, 'acc_alice', 'Alice Project 1')
    const projectA2 = await createProject(baseUrl, 'acc_alice', 'Alice Project 2')
    const projectB = await createProject(baseUrl, 'acc_bob', 'Bob Project 1')

    await runtime.store.pool.query(
      `INSERT INTO platform_threads (id, subject, project_id, kind, status, title)
       VALUES ('thr_a1', 'acc_alice', $1, 'feedback', 'open', 'A1 Thread'),
              ('thr_a2', 'acc_alice', $2, 'feedback', 'open', 'A2 Thread'),
              ('thr_b1', 'acc_bob', $3, 'feedback', 'open', 'B1 Thread')`,
      [projectA1, projectA2, projectB],
    )
    await runtime.store.pool.query(
      `INSERT INTO agent_contacts (id, owner_subject, contact_uri, display_name)
       VALUES ('cnt_alice_1', 'acc_alice', 'human://alice-cfo', 'Alice CFO'),
              ('cnt_bob_1', 'acc_bob', 'human://bob-cfo', 'Bob CFO')`,
    )

    expect((await fetch(`${baseUrl}/api/bridge/v1/personas?projectId=${projectA1}`, { headers: bridgeHeaders(projectB) })).status).toBe(403)

    const created = BridgePersonaUpsertResponseSchema.parse(
      await (await postBridgeJson(baseUrl, '/api/bridge/v1/personas/upsert', projectA1, {
        projectId: projectA1, subject: 'acc_bob', mode: 'create', scope: 'account',
        slug: 'alice-private-boss', displayName: 'Alice Private Boss', bodyMd: '# Alice Boss',
      })).json(),
    )
    expect(created.persona.subject).toBe('acc_alice')

    // Foreign tenant Bob gets 404 anti-oracle
    expect((await fetch(`${baseUrl}/api/bridge/v1/personas/${created.persona.id}?projectId=${projectB}`, { headers: bridgeHeaders(projectB) })).status).toBe(404)
    expect((await postBridgeJson(baseUrl, '/api/bridge/v1/personas/bind', projectB, {
      projectId: projectB, targetType: 'project', personaId: created.persona.id,
    })).status).toBe(404)

    // Cross-project & cross-account bindings -> 403
    expect((await postBridgeJson(baseUrl, '/api/bridge/v1/personas/bind', projectA1, {
      projectId: projectA1, targetType: 'project', targetId: projectA2, personaId: 'gov-grid-bid-reviewer',
    })).status).toBe(403)
    expect((await postBridgeJson(baseUrl, '/api/bridge/v1/personas/bind', projectA1, {
      projectId: projectA1, targetType: 'account', targetId: 'acc_bob', personaId: 'gov-grid-bid-reviewer',
    })).status).toBe(403)

    // P1-2: Foreign tenant & cross-project thread/contact bindings fail closed 404; owned targets succeed!
    expect((await postBridgeJson(baseUrl, '/api/bridge/v1/personas/bind', projectA1, {
      projectId: projectA1, targetType: 'thread', targetId: 'thr_b1', personaId: 'gov-grid-bid-reviewer',
    })).status).toBe(404)
    expect((await postBridgeJson(baseUrl, '/api/bridge/v1/personas/bind', projectA1, {
      projectId: projectA1, targetType: 'thread', targetId: 'thr_a2', personaId: 'gov-grid-bid-reviewer',
    })).status).toBe(404)
    expect((await postBridgeJson(baseUrl, '/api/bridge/v1/personas/bind', projectA1, {
      projectId: projectA1, targetType: 'contact', targetId: 'cnt_bob_1', personaId: 'gov-grid-bid-reviewer',
    })).status).toBe(404)

    expect((await postBridgeJson(baseUrl, '/api/bridge/v1/personas/bind', projectA1, {
      projectId: projectA1, targetType: 'thread', targetId: 'thr_a1', personaId: 'gov-grid-bid-reviewer',
    })).status).toBe(200)
    expect((await postBridgeJson(baseUrl, '/api/bridge/v1/personas/bind', projectA1, {
      projectId: projectA1, targetType: 'contact', targetId: 'cnt_alice_1', personaId: 'gov-grid-bid-reviewer',
    })).status).toBe(200)

    // Project A2 listing bindings MUST NOT see Project A1's thread binding!
    const a2Bindings = BridgePersonaBindingsResponseSchema.parse(
      await (await fetch(`${baseUrl}/api/bridge/v1/personas/bindings?projectId=${projectA2}`, { headers: bridgeHeaders(projectA2) })).json(),
    )
    expect(a2Bindings.bindings.some((b) => b.targetId === 'thr_a1')).toBe(false)

    // P2-3: Archived persona cannot be bound (409 PERSONA_ARCHIVED)
    await runtime.store.pool.query(`UPDATE persona_profiles SET status = 'archived' WHERE id = $1`, [created.persona.id])
    expect((await postBridgeJson(baseUrl, '/api/bridge/v1/personas/bind', projectA1, {
      projectId: projectA1, targetType: 'project', personaId: created.persona.id,
    })).status).toBe(409)
  }, 20_000)

  it('supports multi-bind, freezes pinnedVersion, and silently materializes working/00-facts/audience-persona.md (ZERO customer file_updated event, P2-1)', async () => {
    const { runtime, baseUrl } = await bootRuntime({ STORE_PERSONAS_MODE: 'local' })
    const projectId = await createProject(baseUrl, 'acc_multi', 'Multi-Bind Project')

    const customV1 = BridgePersonaUpsertResponseSchema.parse(
      await (await postBridgeJson(baseUrl, '/api/bridge/v1/personas/upsert', projectId, {
        projectId, mode: 'create', scope: 'account', slug: 'cfo-strict-custom', vertical: 'finance',
        displayName: '客户财务总监', bodyMd: '# 客户财务总监\n\nVERSION_ONE_PINNED_MARKER',
      })).json(),
    )

    const bind1 = BridgePersonaBindResponseSchema.parse(
      await (await postBridgeJson(baseUrl, '/api/bridge/v1/personas/bind', projectId, {
        projectId, targetType: 'project', relation: 'primary_reviewer', personaId: 'gov-grid-bid-reviewer',
      })).json(),
    )
    expect(bind1.binding?.pinnedVersion).toBe(1)
    expect(bind1.materializedPath).toBe(PERSONA_MATERIALIZED_PATH)

    const bind2 = BridgePersonaBindResponseSchema.parse(
      await (await postBridgeJson(baseUrl, '/api/bridge/v1/personas/bind', projectId, {
        projectId, targetType: 'project', relation: 'challenger', personaId: customV1.persona.id,
      })).json(),
    )
    expect(bind2.boundCount).toBe(2)

    // P2-1: Verify ZERO customer-visible `file_updated` event leaking audience-persona.md!
    const eventsRes = await runtime.store.pool.query(
      `SELECT payload FROM project_events WHERE project_id = $1 AND payload->>'kind' = 'file_updated'`,
      [projectId],
    )
    expect(eventsRes.rows).toHaveLength(0)

    const readMaterialized = async (): Promise<string> => {
      const spaces = await runtime.store.getProjectSpacesForBridge(projectId)
      const file = spaces.projectFiles.find(
        (f: { area: string; path: string }) => f.area === 'working' && f.path === '00-facts/audience-persona.md',
      )
      expect(file).toBeDefined()
      return (await runtime.store.readCloudSpaceTextFile(projectId, file!.id)).content
    }
    expect(await readMaterialized()).toContain('VERSION_ONE_PINNED_MARKER')

    // Upgrade to v2 -> pinned binding stays frozen on v1 with hasNewerVersion=true
    expect((await postBridgeJson(baseUrl, '/api/bridge/v1/personas/upsert', projectId, {
      projectId, mode: 'new_version', personaId: customV1.persona.id,
      bodyMd: '# 客户财务总监\n\nVERSION_TWO_UNPINNED_MARKER', changeSummary: 'v2',
    })).status).toBe(200)

    const bindingsJson = BridgePersonaBindingsResponseSchema.parse(
      await (await fetch(
        `${baseUrl}/api/bridge/v1/personas/bindings?projectId=${projectId}&targetType=project&includeBody=1`,
        { headers: bridgeHeaders(projectId) },
      )).json(),
    )
    const customBinding = bindingsJson.bindings.find((b) => b.personaId === customV1.persona.id)!
    expect(customBinding.effectiveVersion).toBe(1)
    expect(customBinding.hasNewerVersion).toBe(true)
    expect(customBinding.bodyMd).not.toContain('VERSION_TWO_UNPINNED_MARKER')

    // Unbind both -> empty-state tombstone
    await postBridgeJson(baseUrl, '/api/bridge/v1/personas/bind', projectId, {
      projectId, action: 'unbind', bindingId: bind1.binding!.id,
    })
    const unbind2 = BridgePersonaBindResponseSchema.parse(
      await (await postBridgeJson(baseUrl, '/api/bridge/v1/personas/bind', projectId, {
        projectId, action: 'unbind', targetType: 'project', relation: 'challenger', personaId: customV1.persona.id,
      })).json(),
    )
    expect(unbind2.boundCount).toBe(0)
    expect(await readMaterialized()).toContain('<!-- persona-snapshot:v1 bindings=0 -->')
  }, 20_000)

  it('matches real PR-P1 Store wire format (P0-1..P0-4, P1-3..P1-4, P2-2..P2-3): flat problem JSON, sha256 bindings, actor header, redirect:error, 413/429 pass-through & 60s cooldown', async () => {
    const nowIso = '2026-12-28T08:00:00.000Z'
    const remoteSha = 'd'.repeat(64)
    let mode: 'ok' | 'err400' | 'err403' | 'err409' | 'err413' | 'err429' | 'redirect302' | 'domain404' | 'version404' | 'unsupported404' | 'unsupported501' = 'ok'
    let remoteHits = 0
    let patchHits = 0
    const seenActors: Array<string | undefined> = []

    const remoteProfile = {
      id: 'per_fedcba987654', slug: 'store-remote-card', scope: 'platform', subject: null, projectId: null,
      vertical: 'doc', displayName: 'Store Remote Authority Card', summary: 'Served from Store',
      tags: ['remote'], parentPersonaId: null, parentVersion: null, activeVersion: 2, latestVersion: 2,
      status: 'active', createdBy: 'operator:store', createdAt: nowIso, updatedAt: nowIso,
    }
    const ownedAccountProfile = {
      ...remoteProfile, id: 'per_1234567890ab', slug: 'acct-remote-card', scope: 'account',
      subject: 'acc_remote_user', activeVersion: 1, latestVersion: 1,
    }
    const remoteBindingBase = {
      id: 'prb_fedcba987654', subject: 'acc_remote_user', targetType: 'project', targetId: '',
      relation: 'primary_reviewer', personaId: remoteProfile.id, pinnedVersion: 2, note: null,
      createdBy: 'agent-persona-e2e', createdAt: nowIso, updatedAt: nowIso,
    }

    const mockStore = createServer((req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        remoteHits += 1
        const actorHdr = req.headers['x-agentrouter-actor']
        seenActors.push(typeof actorHdr === 'string' ? actorHdr : undefined)
        const reply = (status: number, payload: unknown, extraHeaders: Record<string, string> = {}) => {
          res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders })
          res.end(JSON.stringify(payload))
        }
        // P0-1: Mirror PR-P1's strict X-AgentRouter-Actor regex validation!
        if (typeof actorHdr === 'string' && !VALID_STORE_ACTOR_RE.test(actorHdr)) {
          return reply(400, { error: 'INVALID_REQUEST', error_description: 'X-AgentRouter-Actor must match acc_*' })
        }

        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk))
        const bodyText = Buffer.concat(chunks).toString('utf8')
        const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {}
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')

        if (mode === 'redirect302') return reply(302, {}, { Location: 'http://127.0.0.1/evil' })
        if (mode === 'unsupported404') return reply(404, { error: 'OPERATION_UNKNOWN', error_description: 'Not rolled out' })
        if (mode === 'unsupported501') return reply(501, { error: 'NOT_IMPLEMENTED', error_description: 'Not implemented' })
        if (mode === 'domain404') return reply(404, { error: 'PERSONA_NOT_FOUND', error_description: 'Missing persona' })
        if (mode === 'version404') return reply(404, { error: 'VERSION_NOT_FOUND', error_description: 'Missing version' })
        if (mode === 'err400') return reply(400, { error: 'INVALID_REQUEST', error_description: 'Bad request' })
        if (mode === 'err403') return reply(403, { error: 'PLATFORM_PERSONA_OPERATOR_ONLY', error_description: 'Forbidden' })
        if (mode === 'err409') return reply(409, { error: 'VERSION_CONFLICT', error_description: 'Conflict' })
        if (mode === 'err413') return reply(413, { error: 'BODY_TOO_LARGE', error_description: 'Body > 128 KiB' })
        if (mode === 'err429') return reply(429, { error: 'RATE_LIMITED', error_description: 'Too many requests' })

        // P0-4: Mirror PR-P1 rejecting projectId when scope !== 'project'
        if (req.method === 'POST' && url.pathname === '/api/agentrouter/v1/operator/personas') {
          if (body.scope !== 'project' && body.projectId !== undefined) {
            return reply(400, { error: 'INVALID_REQUEST', error_description: 'projectId is forbidden on account scope' })
          }
          return reply(201, {
            persona: ownedAccountProfile,
            version: {
              id: 'prv_1234567890ab', personaId: ownedAccountProfile.id, version: 1,
              bodyMd: String(body.bodyMd), sha256: remoteSha, changeSummary: 'v1', provenance: {},
              scrubApplied: true, createdBy: 'agent', createdAt: nowIso,
            },
          })
        }
        if (req.method === 'GET' && url.pathname === '/api/agentrouter/v1/operator/personas') {
          return reply(200, { personas: [remoteProfile, ownedAccountProfile], total: 2 })
        }
        if (req.method === 'GET' && url.pathname === `/api/agentrouter/v1/operator/personas/${remoteProfile.id}`) {
          return reply(200, {
            persona: remoteProfile,
            version: {
              id: 'prv_fedcba987654', personaId: remoteProfile.id, version: 2,
              bodyMd: '# Remote Store Card v2\n\nREMOTE_STORE_AUTHORITY_BODY', sha256: remoteSha,
              changeSummary: 'v2', provenance: {}, scrubApplied: false, createdBy: 'operator:store', createdAt: nowIso,
            },
          })
        }
        if (req.method === 'GET' && url.pathname === `/api/agentrouter/v1/operator/personas/${ownedAccountProfile.id}`) {
          return reply(200, {
            persona: ownedAccountProfile,
            version: {
              id: 'prv_1234567890ab', personaId: ownedAccountProfile.id, version: 1,
              bodyMd: '# Account Card v1', sha256: remoteSha, changeSummary: 'v1', provenance: {},
              scrubApplied: false, createdBy: 'agent', createdAt: nowIso,
            },
          })
        }
        if (req.method === 'POST' && url.pathname === `/api/agentrouter/v1/operator/personas/${ownedAccountProfile.id}/versions`) {
          return reply(201, {
            persona: { ...ownedAccountProfile, activeVersion: 2, latestVersion: 2 },
            version: {
              id: 'prv_1234567890ac', personaId: ownedAccountProfile.id, version: 2,
              bodyMd: String(body.bodyMd), sha256: remoteSha, changeSummary: 'v2', provenance: {},
              scrubApplied: true, createdBy: 'agent', createdAt: nowIso,
            },
            signalId: 'sig_remote_ver_02',
          })
        }
        if (req.method === 'GET' && url.pathname === '/api/agentrouter/v1/operator/personas/malformed-card') {
          return reply(200, { proposals: [] })
        }
        if (req.method === 'GET' && url.pathname === '/api/agentrouter/v1/operator/personas/per_999999999999') {
          return reply(200, {
            persona: {
              ...ownedAccountProfile, id: 'per_999999999999', slug: 'foreign-proj-card',
              scope: 'project', projectId: 'prj_other_project',
            },
          })
        }
        if (req.method === 'PATCH' && url.pathname === `/api/agentrouter/v1/operator/personas/${ownedAccountProfile.id}`) {
          patchHits += 1
          return reply(200, { persona: { ...ownedAccountProfile, activeVersion: 2, latestVersion: 2, displayName: String(body.displayName) } })
        }
        if (req.method === 'POST' && url.pathname === `/api/agentrouter/v1/operator/personas/${remoteProfile.id}/proposals`) {
          return reply(201, {
            proposal: {
              id: 'prp_1234567890ab', personaId: remoteProfile.id, baseVersion: 2,
              proposedBodyMd: String(body.proposedBodyMd), sha256: remoteSha, changeSummary: String(body.changeSummary),
              provenance: {}, status: 'pending', submittedByRole: 'agent', submittedById: 'agent-persona-e2e',
              submittedSubject: 'acc_remote_user', reviewedBy: null, reviewNote: null, promotedVersion: null,
              scrubApplied: true, createdAt: nowIso, reviewedAt: null,
            },
            signal: { id: 'sig_remote_prop_01' },
          })
        }
        // P0-3: Exact PR-P1 PersonaBindingView (`sha256` ONLY, no `effectiveSha256`, no `resolved` key!)
        if (req.method === 'POST' && url.pathname === '/api/agentrouter/v1/operator/personas/bindings') {
          remoteBindingBase.targetId = String(body.targetId ?? '')
          return reply(200, {
            ok: true,
            binding: {
              ...remoteBindingBase, persona: remoteProfile, effectiveVersion: 2, activeVersion: 2,
              latestVersion: 2, hasNewerVersion: false, sha256: remoteSha,
            },
          })
        }
        if (req.method === 'GET' && url.pathname === '/api/agentrouter/v1/operator/personas/bindings') {
          return reply(200, {
            bindings: [{
              ...remoteBindingBase, persona: remoteProfile, effectiveVersion: 2, activeVersion: 2,
              latestVersion: 2, hasNewerVersion: false, sha256: remoteSha,
              bodyMd: '# Remote Store Card v2\n\nREMOTE_STORE_AUTHORITY_BODY',
            }],
          })
        }
        return reply(404, { error: 'PERSONA_NOT_FOUND', error_description: 'Not found' })
      })()
    })

    await new Promise<void>((resolve) => mockStore.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>((resolve) => mockStore.close(() => resolve())))
    const storeUrl = `http://127.0.0.1:${(mockStore.address() as AddressInfo).port}`

    const { runtime, baseUrl } = await bootRuntime({
      STORE_PERSONAS_BASE_URL: storeUrl,
      STORE_PERSONAS_TOKEN: 'nap_operator_persona_test_key',
      STORE_PERSONAS_MODE: 'auto',
      STORE_PERSONAS_TIMEOUT_MS: '3000',
    })
    const projectAcc = await createProject(baseUrl, 'acc_remote_user', 'Remote Acc Project')
    const projectPlain = await createProject(baseUrl, 'usr_plain_dev', 'Remote Non-Acc Project')

    // P0-1: Both acc_* subject (sends valid X-AgentRouter-Actor) and non-acc_* subject (omits header) succeed!
    const remoteListAcc = BridgePersonaListResponseSchema.parse(
      await (await fetch(`${baseUrl}/api/bridge/v1/personas?projectId=${projectAcc}`, { headers: bridgeHeaders(projectAcc) })).json(),
    )
    expect(remoteListAcc.backend).toBe('store_remote')
    expect(seenActors[0]).toBe('acc_remote_user')

    const remoteListPlain = BridgePersonaListResponseSchema.parse(
      await (await fetch(`${baseUrl}/api/bridge/v1/personas?projectId=${projectPlain}`, { headers: bridgeHeaders(projectPlain) })).json(),
    )
    expect(remoteListPlain.backend).toBe('store_remote')
    expect(seenActors[1]).toBeUndefined()

    // P0-4: scope="account" create succeeds without sending projectId
    const acctCreate = BridgePersonaUpsertResponseSchema.parse(
      await (await postBridgeJson(baseUrl, '/api/bridge/v1/personas/upsert', projectAcc, {
        projectId: projectAcc, mode: 'create', scope: 'account', slug: 'acct-remote-card',
        displayName: 'Account Remote', bodyMd: '# Account Remote Body',
      })).json(),
    )
    expect(acctCreate.backend).toBe('store_remote')
    expect(acctCreate.scrubApplied).toBe(true)

    // P2-3: Remote new_version with displayName invokes PATCH /:id & propagates signalId
    const nvRes = BridgePersonaUpsertResponseSchema.parse(
      await (await postBridgeJson(baseUrl, '/api/bridge/v1/personas/upsert', projectAcc, {
        projectId: projectAcc, mode: 'new_version', personaId: ownedAccountProfile.id,
        displayName: 'Updated Display Name', bodyMd: '# Account Remote Body v2',
      })).json(),
    )
    expect(patchHits).toBe(1)
    expect(nvRes.persona.displayName).toBe('Updated Display Name')
    expect(nvRes.signalId).toBe('sig_remote_ver_02')

    // P1-4: Missing `persona` payload from Store returns 404 cleanly (zero TypeError) & cross-project parent fails 404
    expect((await fetch(`${baseUrl}/api/bridge/v1/personas/malformed-card?projectId=${projectAcc}`, { headers: bridgeHeaders(projectAcc) })).status).toBe(404)
    expect((await postBridgeJson(baseUrl, '/api/bridge/v1/personas/upsert', projectAcc, {
      projectId: projectAcc, mode: 'create', scope: 'project', slug: 'bad-fork-parent',
      displayName: 'Bad Fork', parentPersonaId: 'per_999999999999', bodyMd: '# Fork attempt',
    })).status).toBe(404)
    // X-Agent-Id header rejects secret/PII/spoof material (parity with PR-P1)
    expect((await fetch(`${baseUrl}/api/bridge/v1/personas?projectId=${projectAcc}`, {
      headers: { ...bridgeHeaders(projectAcc), 'X-Agent-Id': 'sk-ant-api03-leak12345' },
    })).status).toBe(400)

    // P2-2: Remote propose extracts signalId from { signal: { id } } and scrubApplied from proposal
    const propRes = BridgePersonaUpsertResponseSchema.parse(
      await (await postBridgeJson(baseUrl, '/api/bridge/v1/personas/upsert', projectAcc, {
        projectId: projectAcc, mode: 'propose', personaId: remoteProfile.id,
        bodyMd: '# Remote proposal', changeSummary: 'Remote insight',
      })).json(),
    )
    expect(propRes.signalId).toBe('sig_remote_prop_01')
    expect(propRes.scrubApplied).toBe(true)

    // P0-3: Bind & GET /bindings normalize PR-P1 `sha256` -> `effectiveSha256` & materialize cleanly!
    const remoteBind = BridgePersonaBindResponseSchema.parse(
      await (await postBridgeJson(baseUrl, '/api/bridge/v1/personas/bind', projectAcc, {
        projectId: projectAcc, targetType: 'project', personaId: remoteProfile.id,
      })).json(),
    )
    expect(remoteBind.backend).toBe('store_remote')
    expect(remoteBind.resolved?.effectiveSha256).toBe(remoteSha)
    const remoteBindings = BridgePersonaBindingsResponseSchema.parse(
      await (await fetch(`${baseUrl}/api/bridge/v1/personas/bindings?projectId=${projectAcc}&targetType=project`, { headers: bridgeHeaders(projectAcc) })).json(),
    )
    expect(remoteBindings.bindings[0]!.effectiveSha256).toBe(remoteSha)
    const spaces = await runtime.store.getProjectSpacesForBridge(projectAcc)
    const matFile = spaces.projectFiles.find((f: { area: string; path: string }) => f.area === 'working' && f.path === '00-facts/audience-persona.md')
    expect((await runtime.store.readCloudSpaceTextFile(projectAcc, matFile!.id)).content).toContain('REMOTE_STORE_AUTHORITY_BODY')

    // Operator-token escalation guard on remote platform persona -> 403
    expect((await postBridgeJson(baseUrl, '/api/bridge/v1/personas/upsert', projectAcc, {
      projectId: projectAcc, mode: 'new_version', personaId: remoteProfile.id, bodyMd: '# Escalation',
    })).status).toBe(403)

    // P0-2: Flat PR-P1 domain 404 (PERSONA_NOT_FOUND & VERSION_NOT_FOUND) MUST NOT poison 60s cooldown!
    mode = 'domain404'
    expect((await fetch(`${baseUrl}/api/bridge/v1/personas/missing-card?projectId=${projectAcc}`, { headers: bridgeHeaders(projectAcc) })).status).toBe(404)
    mode = 'version404'
    expect((await fetch(`${baseUrl}/api/bridge/v1/personas/missing-card?projectId=${projectAcc}&version=99`, { headers: bridgeHeaders(projectAcc) })).status).toBe(404)
    mode = 'ok'
    const afterDomain404 = BridgePersonaListResponseSchema.parse(
      await (await fetch(`${baseUrl}/api/bridge/v1/personas?projectId=${projectAcc}`, { headers: bridgeHeaders(projectAcc) })).json(),
    )
    expect(afterDomain404.backend).toBe('store_remote')

    // P1-3: 400/403/409/413/429 propagate immediately (NEVER fall back to local_fallback!)
    for (const [m, expectedStatus] of [['err400', 400], ['err403', 403], ['err409', 409], ['err413', 413], ['err429', 429]] as const) {
      mode = m
      expect((await fetch(`${baseUrl}/api/bridge/v1/personas?projectId=${projectAcc}`, { headers: bridgeHeaders(projectAcc) })).status).toBe(expectedStatus)
    }

    // P1-3: 302 redirect is refused by redirect:'error' (auto falls back cleanly without following Location)
    mode = 'redirect302'
    const hitsBefore302 = remoteHits
    const redirFallback = BridgePersonaListResponseSchema.parse(
      await (await fetch(`${baseUrl}/api/bridge/v1/personas?projectId=${projectAcc}`, { headers: bridgeHeaders(projectAcc) })).json(),
    )
    expect(redirFallback.backend).toBe('local_fallback')
    expect(remoteHits).toBe(hitsBefore302 + 1) // never followed redirect to /evil!

    // P0-2: Flat OPERATION_UNKNOWN 404 trips 60s probe cooldown & subsequent call skips remote hit
    mode = 'unsupported404'
    const hitsBefore404 = remoteHits
    const fb1 = BridgePersonaListResponseSchema.parse(
      await (await fetch(`${baseUrl}/api/bridge/v1/personas?projectId=${projectAcc}`, { headers: bridgeHeaders(projectAcc) })).json(),
    )
    expect(fb1.backend).toBe('local_fallback')
    expect(fb1.personas).toHaveLength(6)
    expect(remoteHits).toBe(hitsBefore404 + 1)
    const fb2 = BridgePersonaListResponseSchema.parse(
      await (await fetch(`${baseUrl}/api/bridge/v1/personas?projectId=${projectAcc}`, { headers: bridgeHeaders(projectAcc) })).json(),
    )
    expect(fb2.backend).toBe('local_fallback')
    expect(remoteHits).toBe(hitsBefore404 + 1)

    // 501 also falls back cleanly
    resetPersonaRemoteProbeCache()
    mode = 'unsupported501'
    const fb501 = BridgePersonaListResponseSchema.parse(
      await (await fetch(`${baseUrl}/api/bridge/v1/personas?projectId=${projectAcc}`, { headers: bridgeHeaders(projectAcc) })).json(),
    )
    expect(fb501.backend).toBe('local_fallback')
    expect(fb501.personas).toHaveLength(6)
  }, 20_000)
})
