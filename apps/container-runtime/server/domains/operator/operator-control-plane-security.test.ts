// Adversarial Red-Team Security Suite for Substrate Operator Control Plane v1:
// Covers RT-01, RT-02, RT-03, RT-04, RT-05, RT-06, RT-07, RT-09, RT-10, RT-11, and RT-15(c).
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { SignJWT, exportJWK, generateKeyPair, createLocalJWKSet } from 'jose'
import { afterEach, describe, expect, it } from 'vitest'
import {
  OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
  OPERATOR_PROTOCOL_VERSION_HEADER,
  OperatorErrorResponseSchema,
} from '@agentrouter-top/container-protocol'
import { AuthService } from '../../auth.ts'
import { loadRuntimeConfig } from '../../config.ts'
import { createContainerRuntimeServer } from '../../http.ts'
import { startContainerRuntime } from '../../index.ts'

async function createTestDb(): Promise<{ databaseUrl: string; close: () => Promise<void> }> {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const port = rawConn.match(/:(\d+)$/)?.[1]
  if (!port) throw new Error(`Unexpected PGlite socket conn: ${rawConn}`)
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${port}/postgres`,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

function assertOperatorHeadersAndEnvelope(res: Response, json: Record<string, unknown>) {
  expect(res.headers.get('cache-control')).toBe('private, no-store')
  expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  expect(res.headers.get(OPERATOR_PROTOCOL_VERSION_HEADER.toLowerCase())).toBe(
    OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
  )
  expect(json.schemaVersion).toBe('v1')
  expect(typeof json.generatedAt).toBe('string')
  expect(typeof json.containerId).toBe('string')
  expect(typeof json.appId).toBe('string')
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = []
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...(await listFilesRecursive(full)))
    } else {
      out.push(full)
    }
  }
  return out
}

describe('Operator Control Plane v1 — Red-Team Security & Isolation (RT-01..RT-11, RT-15c)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('RT-05: startup fails fast if OPERATOR_TOKEN or ADMIN_TOKEN equals BRIDGE_TOKEN', () => {
    const baseEnv = {
      DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
      BRIDGE_TOKEN: 'ar_brg_same_secret_token',
    }
    expect(() =>
      loadRuntimeConfig({ ...baseEnv, OPERATOR_TOKEN: 'ar_brg_same_secret_token' }),
    ).toThrow(/OPERATOR_TOKEN must not equal BRIDGE_TOKEN/)

    expect(() =>
      loadRuntimeConfig({ ...baseEnv, ADMIN_TOKEN: 'ar_brg_same_secret_token' }),
    ).toThrow(/ADMIN_TOKEN must not equal BRIDGE_TOKEN/)

    expect(
      () =>
        new AuthService({
          authMode: 'dev_header',
          bridgeToken: 'shared_tok',
          operatorToken: 'shared_tok',
          sessionSecret: 'sec',
          cookieSecure: false,
        }),
    ).toThrow(/OPERATOR_TOKEN must not equal BRIDGE_TOKEN/)

    expect(
      () =>
        new AuthService({
          authMode: 'dev_header',
          bridgeToken: 'shared_tok',
          adminToken: 'shared_tok',
          sessionSecret: 'sec',
          cookieSecure: false,
        }),
    ).toThrow(/ADMIN_TOKEN must not equal BRIDGE_TOKEN/)
  })

  it('RT-01..RT-04, RT-06, RT-11: enforces hard privilege separation across customer, guest, BRIDGE_TOKEN, empty OPERATOR_SUBJECTS, unauth & HTTP hygiene', async () => {
    const db = await createTestDb()
    cleanups.push(db.close)
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-op-sec-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const bridgeToken = 'ar_brg_project_agent_tok'
    const operatorToken = 'ar_op_super_operator_tok'
    const adminToken = 'ar_adm_legacy_alias_tok'

    const runtime = await startContainerRuntime({
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: bridgeToken,
      OPERATOR_TOKEN: operatorToken,
      ADMIN_TOKEN: adminToken,
      AUTH_MODE: 'local_account',
      OPERATOR_SUBJECTS: 'usr_explicit_op',
      TELEMETRY_FLUSH_INTERVAL_MS: '0',
      BUSINESS_SYNC_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())

    // Register a regular customer & create a project
    const regRes = await fetch(`${runtime.baseUrl}/api/container/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice_cust', password: 'Password123!', displayName: 'Alice' }),
    })
    expect(regRes.status).toBe(201)
    const custCookie = regRes.headers.get('set-cookie')!.split(';')[0]!
    const regBody = (await regRes.json()) as { subject: string }
    const customerSubject = regBody.subject

    const prjRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: custCookie },
      body: JSON.stringify({ title: 'Customer Project' }),
    })
    expect(prjRes.status).toBe(201)
    const { project } = (await prjRes.json()) as { project: { id: string } }

    const allRoutes: Array<{ method: string; path: string; body?: unknown }> = [
      { method: 'GET', path: `/api/operator/v1/users/${customerSubject}/pulse` },
      { method: 'GET', path: '/api/operator/v1/fleet/live' },
      { method: 'GET', path: '/api/operator/v1/audit' },
      { method: 'GET', path: '/api/operator/v1/audit-logs' },
      {
        method: 'POST',
        path: `/api/operator/v1/users/${customerSubject}/credits/grant`,
        body: { amountCredits: 500, reason: 'Attempt escalation' },
      },
      {
        method: 'PATCH',
        path: `/api/operator/v1/users/${customerSubject}/overrides`,
        body: { maxActiveProjects: 99, reason: 'Attempt escalation' },
      },
      {
        method: 'PATCH',
        path: `/api/operator/v1/projects/${project.id}/control`,
        body: { releaseStaleLease: true, reason: 'Attempt escalation' },
      },
    ]

    // RT-01: Logged-in customer session cookie -> 403 operator_forbidden on EVERY route
    for (const r of allRoutes) {
      const res = await fetch(`${runtime.baseUrl}${r.path}`, {
        method: r.method,
        headers: {
          Cookie: custCookie,
          ...(r.body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: r.body ? JSON.stringify(r.body) : undefined,
      })
      const json = (await res.json()) as Record<string, unknown>
      expect(res.status, `${r.method} ${r.path}`).toBe(403)
      assertOperatorHeadersAndEnvelope(res, json)
      expect(OperatorErrorResponseSchema.parse(json).error.code).toBe('operator_forbidden')
    }

    // RT-03: BRIDGE_TOKEN -> 403 operator_forbidden on EVERY route
    for (const r of allRoutes) {
      const res = await fetch(`${runtime.baseUrl}${r.path}`, {
        method: r.method,
        headers: {
          Authorization: `Bearer ${bridgeToken}`,
          ...(r.body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: r.body ? JSON.stringify(r.body) : undefined,
      })
      const json = (await res.json()) as Record<string, unknown>
      expect(res.status, `BRIDGE_TOKEN ${r.method} ${r.path}`).toBe(403)
      assertOperatorHeadersAndEnvelope(res, json)
      expect(OperatorErrorResponseSchema.parse(json).error.code).toBe('operator_forbidden')
    }

    // RT-06: No credentials & forged X-Operator-Token -> 401 operator_unauthorized
    for (const hdrs of [
      {} as Record<string, string>,
      { 'X-Operator-Token': 'forged_wrong_tok' },
      { 'X-Admin-Token': 'forged_wrong_adm' },
      { Authorization: 'Bearer forged_wrong_bearer' },
    ]) {
      const res = await fetch(`${runtime.baseUrl}/api/operator/v1/fleet/live`, { headers: hdrs })
      const json = (await res.json()) as Record<string, unknown>
      expect(res.status).toBe(401)
      assertOperatorHeadersAndEnvelope(res, json)
      expect(OperatorErrorResponseSchema.parse(json).error.code).toBe('operator_unauthorized')
    }

    // RT-11: Check 405 Method Not Allowed & 404 Not Found carry full headers + v1 envelope
    const res405 = await fetch(`${runtime.baseUrl}/api/operator/v1/fleet/live`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${operatorToken}` },
    })
    expect(res405.status).toBe(405)
    assertOperatorHeadersAndEnvelope(res405, (await res405.json()) as Record<string, unknown>)

    const res404 = await fetch(`${runtime.baseUrl}/api/operator/v1/nonexistent`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    })
    expect(res404.status).toBe(404)
    assertOperatorHeadersAndEnvelope(res404, (await res404.json()) as Record<string, unknown>)

    // Verify ZERO mutations & ZERO audit rows created by all rejected attempts above
    const auditCountRes = await runtime.store.pool.query(`SELECT COUNT(*)::int AS cnt FROM operator_audit_logs`)
    expect(Number(auditCountRes.rows[0]?.cnt)).toBe(0)
  })

  it('RT-01 (OIDC), RT-02 (Guest) & RT-04 (Empty OPERATOR_SUBJECTS fail-closed trap)', async () => {
    const db = await createTestDb()
    cleanups.push(db.close)
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-op-sec2-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    // 1. Empty OPERATOR_SUBJECTS + dev_header: MUST fail closed (403) for non-guest & guest alike
    const devRuntime = await startContainerRuntime({
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'ar_brg_dev_empty_ops',
      OPERATOR_TOKEN: 'ar_op_dev_empty_ops',
      AUTH_MODE: 'dev_header',
      OPERATOR_SUBJECTS: '',
      TELEMETRY_FLUSH_INTERVAL_MS: '0',
      BUSINESS_SYNC_INTERVAL_MS: '0',
    })
    cleanups.push(() => devRuntime.close())

    // RT-04: Non-guest dev header with empty OPERATOR_SUBJECTS -> 403 operator_forbidden
    const emptyOpsRes = await fetch(`${devRuntime.baseUrl}/api/operator/v1/fleet/live`, {
      headers: { 'X-Subject': 'usr_anyone' },
    })
    expect(emptyOpsRes.status).toBe(403)
    const emptyOpsJson = (await emptyOpsRes.json()) as Record<string, unknown>
    assertOperatorHeadersAndEnvelope(emptyOpsRes, emptyOpsJson)
    expect(OperatorErrorResponseSchema.parse(emptyOpsJson).error.code).toBe('operator_forbidden')

    // RT-02: Guest subject -> 403 operator_forbidden
    for (const p of ['/api/operator/v1/fleet/live', '/api/operator/v1/users/gst_abc123/pulse']) {
      const gstRes = await fetch(`${devRuntime.baseUrl}${p}`, {
        headers: { 'X-Subject': 'gst_abc123' },
      })
      expect(gstRes.status).toBe(403)
      const gstJson = (await gstRes.json()) as Record<string, unknown>
      assertOperatorHeadersAndEnvelope(gstRes, gstJson)
      expect(OperatorErrorResponseSchema.parse(gstJson).error.code).toBe('operator_forbidden')
    }

    // 2. OIDC Bearer JWT for non-operator customer vs allowlisted operator
    const { publicKey, privateKey } = await generateKeyPair('RS256')
    const jwk = await exportJWK(publicKey)
    jwk.kid = 'op-test-kid'
    const customJwks = createLocalJWKSet({ keys: [jwk] })

    const oidcConfig = loadRuntimeConfig({
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'ar_brg_oidc_test',
      OPERATOR_TOKEN: 'ar_op_oidc_test',
      AUTH_MODE: 'oidc',
      OIDC_ISSUER: 'https://idp.example.test',
      OIDC_AUDIENCE: 'container-test',
      OPERATOR_SUBJECTS: 'usr_oidc_op',
    })
    const oidcAuth = new AuthService({
      authMode: 'oidc',
      bridgeToken: oidcConfig.bridgeToken,
      operatorToken: oidcConfig.operatorToken,
      sessionSecret: oidcConfig.sessionSecret,
      cookieSecure: false,
      oidc: oidcConfig.oidc,
      customJwks,
    })
    const oidcServer = createContainerRuntimeServer({
      config: oidcConfig,
      store: devRuntime.store,
      auth: oidcAuth,
      accessGate: devRuntime.accessGate,
      businessSyncReporter: devRuntime.businessSyncReporter,
    })
    const oidcUrl = await oidcServer.start()
    cleanups.push(() => oidcServer.stop())

    const custJwt = await new SignJWT({ name: 'Regular Customer' })
      .setProtectedHeader({ alg: 'RS256', kid: 'op-test-kid' })
      .setSubject('usr_oidc_customer')
      .setIssuer('https://idp.example.test')
      .setAudience('container-test')
      .setExpirationTime('10m')
      .sign(privateKey)

    const opJwt = await new SignJWT({ name: 'Platform Operator' })
      .setProtectedHeader({ alg: 'RS256', kid: 'op-test-kid' })
      .setSubject('usr_oidc_op')
      .setIssuer('https://idp.example.test')
      .setAudience('container-test')
      .setExpirationTime('10m')
      .sign(privateKey)

    const custOidcRes = await fetch(`${oidcUrl}/api/operator/v1/fleet/live`, {
      headers: { Authorization: `Bearer ${custJwt}` },
    })
    expect(custOidcRes.status).toBe(403)
    expect(OperatorErrorResponseSchema.parse(await custOidcRes.json()).error.code).toBe(
      'operator_forbidden',
    )

    const opOidcRes = await fetch(`${oidcUrl}/api/operator/v1/fleet/live`, {
      headers: { Authorization: `Bearer ${opJwt}` },
    })
    expect(opOidcRes.status).toBe(200)
    assertOperatorHeadersAndEnvelope(opOidcRes, (await opOidcRes.json()) as Record<string, unknown>)
  })

  it('RT-07, RT-09, RT-10: strict reason/unknown-key validation, atomic rollback on audit fault, and zero PII/secrets leakage', async () => {
    const db = await createTestDb()
    cleanups.push(db.close)
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-op-sec3-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const opToken = 'ar_op_atomicity_tok'
    const runtime = await startContainerRuntime({
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'ar_brg_atomicity_tok',
      OPERATOR_TOKEN: opToken,
      AUTH_MODE: 'local_account',
      TELEMETRY_FLUSH_INTERVAL_MS: '0',
      BUSINESS_SYNC_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())

    // Register local user (stores password_hash) & create project with secret chat + file
    const regRes = await fetch(`${runtime.baseUrl}/api/container/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bob_sec', password: 'TopSecretPassword!99', displayName: 'Bob' }),
    })
    const bobCookie = regRes.headers.get('set-cookie')!.split(';')[0]!
    const { subject: bobSubject } = (await regRes.json()) as { subject: string }

    const createPrj = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bobCookie },
      body: JSON.stringify({ title: 'Confidential Tender' }),
    })
    const { project } = (await createPrj.json()) as { project: { id: string } }

    // Post chat message containing raw secret strings
    await fetch(`${runtime.baseUrl}/api/container/v1/projects/${project.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: bobCookie },
      body: JSON.stringify({ body: 'CHAT_BODY_CANARY sk-rawchatsecret9999 Bearer raw_chat_bearer_token' }),
    })

    // Seed a platform signal & thread for Bob
    await runtime.store.pool.query(
      `INSERT INTO platform_signals (id, topic, severity, status, source, project_id, subject, title, summary)
       VALUES ('sig_sec_1', 'user.feedback', 'high', 'pending', 'container', $1, $2, 'Need help Bearer leaked_in_sig_1234', 'summary')`,
      [project.id, bobSubject],
    )
    await runtime.store.pool.query(
      `INSERT INTO platform_threads (id, subject, project_id, kind, status, title, priority, unread_by_platform_count)
       VALUES ('thr_sec_1', $1, $2, 'support', 'open', 'Thread with sk-secretthread9999', 'high', 2)`,
      [bobSubject, project.id],
    )

    // RT-07: Missing/blank/short reason & extra unknown key -> 400 validation_error, zero writes
    for (const badBody of [
      { amountCredits: 100 },
      { amountCredits: 100, reason: '   ' },
      { amountCredits: 100, reason: 'ok' },
      { amountCredits: 100, reason: 'Valid reason', isAdmin: true },
    ]) {
      const res = await fetch(`${runtime.baseUrl}/api/operator/v1/users/${bobSubject}/credits/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
        body: JSON.stringify(badBody),
      })
      expect(res.status).toBe(400)
      assertOperatorHeadersAndEnvelope(res, (await res.json()) as Record<string, unknown>)
    }

    // RT-09: Fault injection on operator_audit_logs INSERT rolls back entire transaction!
    await runtime.store.pool.query(`
      CREATE OR REPLACE FUNCTION fail_audit_insert() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'injected_audit_write_failure';
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_fail_audit_insert
      BEFORE INSERT ON operator_audit_logs
      FOR EACH ROW EXECUTE FUNCTION fail_audit_insert();
    `)

    const faultGrant = await fetch(`${runtime.baseUrl}/api/operator/v1/users/${bobSubject}/credits/grant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({ amountCredits: 777, reason: 'Fault rollback check' }),
    })
    expect(faultGrant.status).toBe(500)
    assertOperatorHeadersAndEnvelope(faultGrant, (await faultGrant.json()) as Record<string, unknown>)

    const faultOv = await fetch(`${runtime.baseUrl}/api/operator/v1/users/${bobSubject}/overrides`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({
        maxActiveProjects: 42,
        laneQuotaOverride: { reserveCredits: 333 },
        reason: 'Fault rollback check overrides',
      }),
    })
    expect(faultOv.status).toBe(500)

    // Verify 100% rollback across all mutated tables!
    const credAfterFault = await runtime.store.pool.query(
      `SELECT balance_credits FROM credit_accounts WHERE subject = $1`,
      [bobSubject],
    )
    expect(Number(credAfterFault.rows[0]?.balance_credits ?? 0)).toBe(0)
    const ovAfterFault = await runtime.store.pool.query(
      `SELECT * FROM tenant_operator_overrides WHERE subject = $1`,
      [bobSubject],
    )
    expect(ovAfterFault.rows.length).toBe(0)
    const baAfterFault = await runtime.store.pool.query(
      `SELECT lane_quota_override FROM billing_accounts WHERE wallet_subject = $1`,
      [bobSubject],
    )
    expect(baAfterFault.rows[0]?.lane_quota_override ?? null).toBeNull()

    // Remove injected fault trigger
    await runtime.store.pool.query(`
      DROP TRIGGER trg_fail_audit_insert ON operator_audit_logs;
      DROP FUNCTION fail_audit_insert();
    `)

    // RT-10: Bearer token & operator token inside `reason` are redacted to [REDACTED_SECRET]
    const grantOk = await fetch(`${runtime.baseUrl}/api/operator/v1/users/${bobSubject}/credits/grant`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${opToken}`,
        'X-Operator-Actor': 'ops-bot',
      },
      body: JSON.stringify({
        amountCredits: 250,
        reason: 'Approved per Bearer secret_leak_token_8888 and ar_op_secret_9999',
      }),
    })
    expect(grantOk.status).toBe(201)
    const grantJson = (await grantOk.json()) as { auditEntry: { reason: string; actor: string } }
    expect(grantJson.auditEntry.actor).toBe('token:ops-bot')
    expect(grantJson.auditEntry.reason).toContain('[REDACTED_SECRET]')
    expect(grantJson.auditEntry.reason).not.toContain('secret_leak_token_8888')
    expect(grantJson.auditEntry.reason).not.toContain('ar_op_secret_9999')

    // Fetch pulse, fleet, and audit — assert ZERO secrets, password hashes, or chat bodies leak!
    const pulseRes = await fetch(`${runtime.baseUrl}/api/operator/v1/users/${bobSubject}/pulse`, {
      headers: { Authorization: `Bearer ${opToken}` },
    })
    expect(pulseRes.status).toBe(200)
    const pulseText = await pulseRes.text()
    const pulseJson = JSON.parse(pulseText) as {
      signalsAndThreads: {
        unackedSignals: Array<{ untrustedTelemetry: boolean; title: string }>
        threads: Array<{ untrustedTelemetry: boolean; title: string }>
      }
    }
    expect(pulseText).not.toContain('TopSecretPassword')
    expect(pulseText).not.toContain('password_hash')
    expect(pulseText).not.toContain('CHAT_BODY_CANARY')
    expect(pulseText).not.toContain('sk-rawchatsecret9999')
    expect(pulseText).not.toContain('leaked_in_sig_1234')
    expect(pulseText).not.toContain('sk-secretthread9999')
    expect(pulseJson.signalsAndThreads.unackedSignals[0]?.untrustedTelemetry).toBe(true)
    expect(pulseJson.signalsAndThreads.threads[0]?.untrustedTelemetry).toBe(true)

    const fleetRes = await fetch(`${runtime.baseUrl}/api/operator/v1/fleet/live`, {
      headers: { Authorization: `Bearer ${opToken}` },
    })
    expect(fleetRes.status).toBe(200)
    const fleetJson = (await fleetRes.json()) as { recentErrors: { http5xx: number; http5xxScope: string } }
    expect(fleetJson.recentErrors.http5xx).toBeGreaterThanOrEqual(2) // from the 2 injected 500s above
    expect(fleetJson.recentErrors.http5xxScope).toBe('pod_memory')
  })

  it('RT-15c: strictly ZERO Admin Web UI or /api/operator/v1 references under apps/container-runtime/web/', async () => {
    const webDir = path.resolve(import.meta.dirname, '../../../web')
    const allFiles = await listFilesRecursive(webDir)
    expect(allFiles.length).toBeGreaterThan(0)
    const matches: string[] = []
    for (const file of allFiles) {
      if (!/\.(html|js|mjs|ts|css|json)$/i.test(file)) continue
      const content = await readFile(file, 'utf8')
      if (content.includes('/api/operator/v1')) {
        matches.push(path.relative(webDir, file))
      }
    }
    expect(matches).toEqual([])
  })
})
