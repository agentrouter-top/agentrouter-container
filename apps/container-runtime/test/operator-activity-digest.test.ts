// Comprehensive test suite for Wave 11 Track A:
// 1-Second Customer Activity Digest API (`GET /api/operator/v1/activity/digest`) + Operator CLI (`operator digest`).
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  OperatorActivityDigestResponseSchema,
  OperatorControlPlaneClient,
  executeOperatorCli,
  parseOperatorCliArgs,
  runOperatorCliEntrypoint,
} from '@agentrouter-top/agent-bridge'
import {
  OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
  OPERATOR_PROTOCOL_VERSION_HEADER,
} from '@agentrouter-top/container-protocol'
import { ensureFeedbackSchema } from '../server/domains/feedback/feedback-repo.ts'
import { extractCustomerTurnFromPayload } from '../server/domains/operator/activity-digest.ts'
import { startContainerRuntime } from '../server/index.ts'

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

describe('Operator Activity Digest API & CLI (`GET /api/operator/v1/activity/digest`)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('unit: filters trace/whisper/heartbeat noise and safely truncates customer previews <= 240 chars', () => {
    const now = '2026-12-29T05:00:00.000Z'
    expect(extractCustomerTurnFromPayload(1, now, { kind: 'team_activity', summary: 'x' })).toBeNull()
    expect(extractCustomerTurnFromPayload(2, now, { kind: 'text', body: '{"type":"trace","step":1}' })).toBeNull()
    expect(extractCustomerTurnFromPayload(3, now, { kind: 'text', body: '{"kind":"whisper","note":"sys"}' })).toBeNull()
    expect(extractCustomerTurnFromPayload(4, now, { kind: 'text', body: '{"heartbeat":true,"ts":123}' })).toBeNull()
    expect(extractCustomerTurnFromPayload(5, now, { kind: 'text', body: '<whisper>internal</whisper>' })).toBeNull()
    expect(extractCustomerTurnFromPayload(6, now, { kind: 'text', body: '[heartbeat] ok' })).toBeNull()
    expect(
      extractCustomerTurnFromPayload(7, now, { kind: 'text', body: 'hidden', meta: { whisper: true } }),
    ).toBeNull()

    const longMsg = 'A'.repeat(300) + '\n\t  tail'
    const turn = extractCustomerTurnFromPayload(8, now, {
      kind: 'text',
      body: longMsg,
      attachments: [{ fileId: 'f1', filename: 'rfp.pdf', mimeType: 'application/pdf', bytes: 100 }],
    })
    expect(turn).not.toBeNull()
    expect(turn!.seq).toBe(8)
    expect(turn!.hasAttachment).toBe(true)
    expect(turn!.preview.length).toBeLessThanOrEqual(240)
    expect(turn!.preview.endsWith('...')).toBe(true)

    // Blindspot 2: card_response & ui_interaction must be extracted cleanly (never dropped!)
    const cardAccept = extractCustomerTurnFromPayload(9, now, {
      kind: 'card_response',
      cardId: 'crd_1',
      cardType: 'deliverable_bundle',
      action: 'accept',
    })
    expect(cardAccept).toMatchObject({
      seq: 9,
      preview: '[card: accept]',
      hasAttachment: false,
      turnKind: 'card_response',
    })

    const cardWithComment = extractCustomerTurnFromPayload(10, now, {
      kind: 'card_response',
      cardId: 'crd_2',
      cardType: 'approval_gate',
      action: 'request_changes',
      comment: '请把第3章单价改为含税口径',
      attachmentFileIds: ['fil_att_1'],
    })
    expect(cardWithComment).toMatchObject({
      seq: 10,
      preview: '[card: request_changes] 请把第3章单价改为含税口径',
      hasAttachment: true,
      turnKind: 'card_response',
    })

    const uiInteract = extractCustomerTurnFromPayload(11, now, {
      kind: 'ui_interaction',
      componentId: 'cmp_1',
      componentType: 'choice',
      action: 'approve',
      comment: '同意方案B',
    })
    expect(uiInteract).toMatchObject({
      seq: 11,
      preview: '[ui: approve] 同意方案B',
      hasAttachment: false,
      turnKind: 'ui_interaction',
    })
  })

  it('enforces hard operator auth invariants (403 for non-operator/BRIDGE_TOKEN/guest, 405/400 hygiene) and tolerates uninitialized platform_feedback', async () => {
    const db = await createTestDb()
    cleanups.push(db.close)
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-digest-auth-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const bridgeToken = 'ar_brg_digest_test_tok'
    const operatorToken = 'ar_op_digest_test_tok'
    const runtime = await startContainerRuntime({
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: bridgeToken,
      OPERATOR_TOKEN: operatorToken,
      OPERATOR_SUBJECTS: 'usr_ops_allowlisted',
      AUTH_MODE: 'dev_header',
      TELEMETRY_FLUSH_INTERVAL_MS: '0',
      BUSINESS_SYNC_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())

    const url = `${runtime.baseUrl}/api/operator/v1/activity/digest`

    // 1. BRIDGE_TOKEN strictly rejected with 403 + operator headers
    const bridgeRes = await fetch(url, { headers: { Authorization: `Bearer ${bridgeToken}` } })
    expect(bridgeRes.status).toBe(403)
    assertOperatorHeadersAndEnvelope(bridgeRes, (await bridgeRes.json()) as Record<string, unknown>)

    // 2. Non-operator customer session rejected with 403
    const customerRes = await fetch(url, { headers: { 'X-Subject': 'usr_regular_customer' } })
    expect(customerRes.status).toBe(403)
    assertOperatorHeadersAndEnvelope(customerRes, (await customerRes.json()) as Record<string, unknown>)

    // 3. Guest session rejected with 403
    const guestRes = await fetch(url, { headers: { 'X-Subject': 'gst_anon_123' } })
    expect(guestRes.status).toBe(403)
    assertOperatorHeadersAndEnvelope(guestRes, (await guestRes.json()) as Record<string, unknown>)

    // 4. Unauthenticated rejected with 401/403
    const unauthRes = await fetch(url)
    expect([401, 403]).toContain(unauthRes.status)
    assertOperatorHeadersAndEnvelope(unauthRes, (await unauthRes.json()) as Record<string, unknown>)

    // 5. Non-GET method rejected with 405
    const postRes = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${operatorToken}` },
    })
    expect(postRes.status).toBe(405)
    assertOperatorHeadersAndEnvelope(postRes, (await postRes.json()) as Record<string, unknown>)

    // 6. Invalid query params rejected with 400
    const badHoursRes = await fetch(`${url}?hours=999`, {
      headers: { Authorization: `Bearer ${operatorToken}` },
    })
    expect(badHoursRes.status).toBe(400)
    assertOperatorHeadersAndEnvelope(badHoursRes, (await badHoursRes.json()) as Record<string, unknown>)

    // 7. Valid operator token succeeds even before platform_feedback table is lazily created
    const okRes = await fetch(url, { headers: { Authorization: `Bearer ${operatorToken}` } })
    expect(okRes.status).toBe(200)
    const okJson = (await okRes.json()) as Record<string, unknown>
    assertOperatorHeadersAndEnvelope(okRes, okJson)
    const parsed = OperatorActivityDigestResponseSchema.parse(okJson)
    expect(parsed.summary.activeProjectCount).toBe(0)
    expect(parsed.projects).toEqual([])

    // 8. Allowlisted operator session also succeeds
    const sessRes = await fetch(url, { headers: { 'X-Subject': 'usr_ops_allowlisted' } })
    expect(sessRes.status).toBe(200)
  })

  it('aggregates noise-filtered turns, deliverables, low ratings, friction hints, methodology adoption, window filtering, and CLI formatting end-to-end', async () => {
    const db = await createTestDb()
    cleanups.push(db.close)
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-digest-full-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const operatorToken = 'ar_op_secret_digest_token_999'
    const runtime = await startContainerRuntime({
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'ar_brg_digest_full_tok',
      OPERATOR_TOKEN: operatorToken,
      AUTH_MODE: 'dev_header',
      TELEMETRY_FLUSH_INTERVAL_MS: '0',
      BUSINESS_SYNC_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())

    const pool = runtime.store.pool
    await ensureFeedbackSchema(pool)

    const nowMs = Date.now()
    const isoAgo = (minutes: number) => new Date(nowMs - minutes * 60_000).toISOString()
    const containerId = runtime.config.container.id

    // Seed 3 projects:
    // - prj_hot: very recent (5m ago), chat_first, full methodology, 5 deliverables (churn!), low rating, empty ASR, open high signal, trace noise
    // - prj_voice: recent (30m ago), autonomous, alternate .doc-ci.json & facts.json, failed meeting ASR, 1 deliverable
    // - prj_old: stale (72h ago), must be excluded from hours=24 and included in hours=96
    await pool.query(
      `INSERT INTO projects (id, container_id, subject, title, status, collaboration_mode, created_at, updated_at)
       VALUES
         ('prj_hot',   $1, 'usr_alice_vip', 'Enterprise Bid Pack', 'in_progress', 'chat_first', $2, $3),
         ('prj_voice', $1, 'usr_bob_pilot', 'Voice Strategy Memo', 'in_progress', 'autonomous', $4, $5),
         ('prj_old',   $1, 'usr_charlie',   'Old Archived Draft',  'in_progress', 'autonomous', $6, $6)`,
      [containerId, isoAgo(120), isoAgo(5), isoAgo(90), isoAgo(30), isoAgo(72 * 60)],
    )

    // Seed customer turns + noise on prj_hot
    const longCustomerMsg = 'Please revise section 3 pricing table and verify compliance footnotes. ' + 'x'.repeat(250)
    await pool.query(
      `INSERT INTO project_events (id, project_id, actor_role, actor_id, payload, created_at)
       VALUES
         ('ev_1', 'prj_hot', 'customer', 'usr_alice_vip', $1::jsonb, $2),
         ('ev_2', 'prj_hot', 'customer', 'usr_alice_vip', $3::jsonb, $4),
         ('ev_3', 'prj_hot', 'customer', 'usr_alice_vip', $5::jsonb, $6),
         ('ev_4', 'prj_hot', 'customer', 'usr_alice_vip', $7::jsonb, $8),
         ('ev_5', 'prj_hot', 'customer', 'usr_alice_vip', $9::jsonb, $10),
         ('ev_6', 'prj_hot', 'agent',    'agent_1',       $11::jsonb, $12),
         ('ev_7', 'prj_hot', 'customer', 'usr_alice_vip', $13::jsonb, $14),
         ('ev_old', 'prj_old', 'customer', 'usr_charlie', $15::jsonb, $16)`,
      [
        JSON.stringify({ kind: 'text', body: 'Initial bid scope uploaded.', attachments: [{ fileId: 'f_in', filename: 'rfp.pdf', mimeType: 'application/pdf', bytes: 2048 }] }),
        isoAgo(50),
        JSON.stringify({ kind: 'text', body: '{"type":"trace","step":12,"tokens":400}' }),
        isoAgo(45),
        JSON.stringify({ kind: 'text', body: '{"type":"whisper","note":"internal prompt"}' }),
        isoAgo(44),
        JSON.stringify({ kind: 'text', body: '{"heartbeat":true,"alive":1}' }),
        isoAgo(43),
        JSON.stringify({ kind: 'text', body: 'meta noise', meta: { trace: true } }),
        isoAgo(42),
        JSON.stringify({ kind: 'text', body: 'Agent reply should not appear in customerTurns' }),
        isoAgo(41),
        JSON.stringify({ kind: 'text', body: longCustomerMsg }),
        isoAgo(10),
        JSON.stringify({ kind: 'text', body: 'Old message from 72h ago' }),
        isoAgo(72 * 60),
      ],
    )

    // Seed 5 deliverable_bundle cards on prj_hot (>=5 triggers high_revision_churn!)
    for (let i = 1; i <= 5; i += 1) {
      await pool.query(
        `INSERT INTO project_events (id, project_id, actor_role, actor_id, payload, created_at)
         VALUES ($1, 'prj_hot', 'agent', 'agent_1', $2::jsonb, $3)`,
        [
          `ev_deliv_${i}`,
          JSON.stringify({
            kind: 'card',
            cardId: `card_deliv_${i}`,
            card: { type: 'deliverable_bundle', version: `v1.${i}`, title: `Draft v1.${i}`, summary: 'Updated', files: [] },
          }),
          isoAgo(40 - i * 5),
        ],
      )
    }

    // Seed sandbox_files for methodology adoption + latest deliverable files
    const sha = 'a'.repeat(64)
    await pool.query(
      `INSERT INTO sandbox_files (id, project_id, subject, area, path, filename, mime_type, bytes, sha256, version, version_num, uploaded_by, storage_rel_path, created_at, updated_at)
       VALUES
         ('sf_1', 'prj_hot',   'usr_alice_vip', 'working',      '.docci.json',                  '.docci.json',       'application/json', 100, $1, NULL,   1, 'agent', 'r/1', $2, $2),
         ('sf_2', 'prj_hot',   'usr_alice_vip', 'working',      'docs/doc-project.json',        'doc-project.json',  'application/json', 100, $1, NULL,   1, 'agent', 'r/2', $2, $2),
         ('sf_3', 'prj_hot',   'usr_alice_vip', 'working',      'meta/vault-links.json',        'vault-links.json',  'application/json', 100, $1, NULL,   1, 'agent', 'r/3', $2, $2),
         ('sf_4', 'prj_hot',   'usr_alice_vip', 'working',      'meta/facts-ledger.json',       'facts-ledger.json', 'application/json', 100, $1, NULL,   1, 'agent', 'r/4', $2, $2),
         ('sf_5', 'prj_hot',   'usr_alice_vip', 'deliverables', 'deliverables/proposal.docx',   'proposal.docx',     'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 4096, $1, 'v1.5', 5, 'agent', 'r/5', $2, $3),
         ('sf_6', 'prj_voice', 'usr_bob_pilot', 'working',      '.doc-ci.json',                 '.doc-ci.json',      'application/json', 100, $1, NULL,   1, 'agent', 'r/6', $4, $4),
         ('sf_7', 'prj_voice', 'usr_bob_pilot', 'working',      'facts.json',                   'facts.json',        'application/json', 100, $1, NULL,   1, 'agent', 'r/7', $4, $4)`,
      [sha, isoAgo(35), isoAgo(8), isoAgo(30)],
    )

    // Seed persona_profiles + 2 persona_bindings for prj_hot
    await pool.query(
      `INSERT INTO persona_profiles (id, slug, scope, subject, project_id, vertical, display_name, created_by)
       VALUES
         ('per_1', 'cfo-reviewer', 'platform', NULL, NULL, 'finance', 'CFO Reviewer', 'system'),
         ('per_2', 'bid-auditor',  'platform', NULL, NULL, 'doc',     'Bid Auditor',  'system')`,
    )
    await pool.query(
      `INSERT INTO persona_bindings (id, subject, target_type, target_id, relation, persona_id, created_by)
       VALUES
         ('pb_1', 'usr_alice_vip', 'project', 'prj_hot', 'primary_reviewer', 'per_1', 'usr_alice_vip'),
         ('pb_2', 'usr_alice_vip', 'project', 'prj_hot', 'challenger',       'per_2', 'usr_alice_vip')`,
    )

    // Seed 2 office_verify_jobs on prj_hot (1 linked to a signal, 1 unlinked)
    await pool.query(
      `INSERT INTO office_verify_jobs (id, project_id, owner_subject, file_id, file_path, file_sha256, mime_type, status, mesh_signal_id, created_at)
       VALUES
         ('ov_1', 'prj_hot', 'usr_alice_vip', 'sf_5', 'deliverables/proposal.docx', $1, 'application/pdf', 'completed', 'sig_ov_linked', $2),
         ('ov_2', 'prj_hot', 'usr_alice_vip', 'sf_5', 'deliverables/proposal.docx', $1, 'application/pdf', 'completed', NULL,            $3)`,
      [sha, isoAgo(25), isoAgo(15)],
    )

    // Seed empty voice ASR usage report on prj_hot + failed meeting_session on prj_voice
    await pool.query(
      `INSERT INTO project_usage_reports (id, project_id, subject, agent_id, idempotency_key, lane, runner, model, quota_status_after, metadata, created_at)
       VALUES ('ur_asr_1', 'prj_hot', 'usr_alice_vip', 'voice-asr', 'voice_asr:empty_1', 'frontdesk', 'moss-asr', 'moss', 'normal', $1::jsonb, $2)`,
      [JSON.stringify({ source: 'voice_asr', textLen: 0, audioSeconds: 4.2 }), isoAgo(20)],
    )
    await pool.query(
      `INSERT INTO meeting_sessions (id, project_id, subject, source_kind, title, status, failed_chunk_count, created_at, updated_at)
       VALUES ('mtg_1', 'prj_voice', 'usr_bob_pilot', 'live_recording', 'Kickoff Call', 'completed', 2, $1, $1)`,
      [isoAgo(25)],
    )

    // Seed platform_feedback: 1 low rating (rating=1, high) + 1 praise (rating=5, low)
    await pool.query(
      `INSERT INTO platform_feedback (id, project_id, subject, actor_role, source, category, severity, rating, summary, comment, created_at)
       VALUES
         ('fb_low',  'prj_hot', 'usr_alice_vip', 'customer', 'rating_inline', 'bug',    'high', 1, 'Table broke on export', 'Page 4 table clipped', $1),
         ('fb_good', 'prj_hot', 'usr_alice_vip', 'customer', 'rating_inline', 'praise', 'low',  5, 'Fast turnaround',       'Great speed',          $2)`,
      [isoAgo(12), isoAgo(30)],
    )

    // Seed platform_signals: high-signal pending + acked + resolved + noisy pulse/office.verify/mesh signals
    await pool.query(
      `INSERT INTO platform_signals (id, topic, severity, status, source, project_id, subject, actor_role, title, summary, payload_json, created_at)
       VALUES
         ('sig_fb_1',      'user.feedback',           'high',   'pending',  'rating_inline', 'prj_hot', 'usr_alice_vip', 'customer', 'Low rating on proposal', 'Table clipped', '{"feedbackId":"fb_low"}'::jsonb, $1),
         ('sig_thr_1',     'platform.thread_message', 'medium', 'acked',    'thread_ui',     'prj_hot', 'usr_alice_vip', 'customer', 'Follow-up thread',       'Can we adjust?', '{}'::jsonb, $2),
         ('sig_iter_done', 'owner.iteration_request', 'high',   'resolved', 'owner_ui',      'prj_hot', 'usr_alice_vip', 'operator', 'Resolved request',       'Done',           '{}'::jsonb, $3),
         ('sig_pulse',     'pulse.heartbeat',         'info',   'pending',  'system',        'prj_hot', 'usr_alice_vip', 'system',   'Pulse routine',          'ignore',         '{}'::jsonb, $4),
         ('sig_ov_linked', 'office.verify.completed', 'info',   'pending',  'system',        'prj_hot', 'usr_alice_vip', 'system',   'Office verify linked',   'ok',             '{}'::jsonb, $5),
         ('sig_ov_extra',  'office.verify.completed', 'info',   'pending',  'system',        'prj_hot', 'usr_alice_vip', 'system',   'Office verify extra',    'ok',             '{}'::jsonb, $6),
         ('sig_mesh',      'agent.mesh_message',      'info',   'pending',  'agent_mcp',     'prj_hot', 'usr_alice_vip', 'agent',    'Mesh chatter',           'ignore',         '{}'::jsonb, $7)`,
      [isoAgo(12), isoAgo(11), isoAgo(18), isoAgo(9), isoAgo(24), isoAgo(14), isoAgo(13)],
    )

    // --- 1. Call via OperatorControlPlaneClient (default 24h window) ---
    const client = new OperatorControlPlaneClient({
      baseUrl: runtime.baseUrl,
      operatorToken,
      actor: 'ops-audit',
    })
    const digest = await client.getActivityDigest({ hours: 24, maxMessagesPerProject: 15 })

    // Window excludes prj_old (72h ago), sorted by lastActivityAt DESC (prj_hot then prj_voice)
    expect(digest.windowHours).toBe(24)
    expect(digest.projects.map((p) => p.projectId)).toEqual(['prj_hot', 'prj_voice'])
    expect(digest.summary).toMatchObject({
      windowHours: 24,
      activeProjectCount: 2,
      totalCustomerTurns: 2,
      totalDeliverablesPublished: 5,
      lowRatingCount: 1,
      pendingFeedbackCount: 1, // sig_fb_1 linked to fb_low -> no double count!
      projectsWithDocCi: 2,
      projectsInChatFirst: 1,
    })

    const hot = digest.projects[0]!
    expect(hot.collaborationMode).toBe('chat_first')
    expect(hot.customerTurns).toHaveLength(2)
    expect(hot.customerTurns[0]).toMatchObject({
      preview: 'Initial bid scope uploaded.',
      hasAttachment: true,
    })
    expect(hot.customerTurns[1]!.preview.length).toBeLessThanOrEqual(240)
    expect(hot.customerTurns[1]!.preview.endsWith('...')).toBe(true)

    expect(hot.deliverables.countInWindow).toBe(5)
    expect(hot.deliverables.latestVersionLabel).toBe('v1.5')
    expect(hot.deliverables.latestFiles[0]).toMatchObject({
      path: 'deliverables/proposal.docx',
      versionNum: 5,
    })

    expect(hot.feedbackAndFriction.ratings).toHaveLength(2)
    expect(hot.feedbackAndFriction.ratings.find((r) => r.id === 'fb_low')?.isLowRating).toBe(true)
    expect(hot.feedbackAndFriction.openSignals.map((s) => s.id)).toEqual(['sig_thr_1', 'sig_fb_1'])
    expect(hot.feedbackAndFriction.frictionHints).toEqual([
      'low_rating_in_window',
      'high_revision_churn',
      'empty_asr_or_voice_issue',
      'pending_high_severity_feedback',
    ])

    expect(hot.methodologyAdoption).toEqual({
      collaborationMode: 'chat_first',
      hasDocCiConfig: true,
      hasDocProjectManifest: true,
      hasVaultLinks: true,
      hasFactsLedger: true,
      boundPersonaCount: 2,
      officeVerifyCountInWindow: 3, // 2 jobs + 1 unlinked verify signal (linked signal deduplicated!)
    })

    const voice = digest.projects[1]!
    expect(voice.feedbackAndFriction.frictionHints).toEqual(['empty_asr_or_voice_issue'])
    expect(voice.methodologyAdoption).toMatchObject({
      collaborationMode: 'autonomous',
      hasDocCiConfig: true,
      hasDocProjectManifest: false,
      hasVaultLinks: false,
      hasFactsLedger: true,
      boundPersonaCount: 0,
      officeVerifyCountInWindow: 0,
    })

    // --- 2. Wider window (96h) includes prj_old; projectId & subject filters narrow accurately ---
    const wide = await client.getActivityDigest({ hours: 96 })
    expect(wide.projects.map((p) => p.projectId)).toEqual(['prj_hot', 'prj_voice', 'prj_old'])

    const byProject = await client.getActivityDigest({ hours: 24, projectId: 'prj_voice' })
    expect(byProject.projects.map((p) => p.projectId)).toEqual(['prj_voice'])

    const bySubject = await client.getActivityDigest({ hours: 24, subject: 'alice' })
    expect(bySubject.projects.map((p) => p.projectId)).toEqual(['prj_hot'])

    const capped = await client.getActivityDigest({ hours: 24, projectId: 'prj_hot', maxMessagesPerProject: 1 })
    expect(capped.projects[0]!.customerTurns).toHaveLength(1)

    // --- 3. Operator CLI (`operator digest` / `digest` / `op-digest`) human & JSON modes (zero secrets!) ---
    const cliEnv = {
      AR_OPERATOR_URL: runtime.baseUrl,
      AR_OPERATOR_TOKEN: operatorToken,
      AR_OPERATOR_ACTOR: 'ops-cli-test',
    }
    expect(() =>
      parseOperatorCliArgs('digest', ['--hours', '24'], {
        AR_OPERATOR_URL: runtime.baseUrl,
        AR_BRIDGE_TOKEN: 'ar_brg_forbidden',
      }),
    ).toThrow(/AR_BRIDGE_TOKEN/)

    const parsedHuman = parseOperatorCliArgs(
      'digest',
      ['--hours', '24', '--subject', 'alice', '--max-messages', '10'],
      cliEnv,
    )
    expect(parsedHuman.mode).toBe('op-digest')
    const humanRes = await executeOperatorCli(parsedHuman)
    expect(humanRes.output).toContain('[op-digest]')
    expect(humanRes.output).toContain('prj_hot')
    expect(humanRes.output).toContain('low_rating_in_window')
    expect(humanRes.output).toContain('doc-ci,manifest,vault,facts')
    expect(humanRes.output).not.toContain(operatorToken)

    const jsonEntrypoint = await runOperatorCliEntrypoint(
      ['operator', 'digest', '--hours', '24', '--project-id', 'prj_hot', '--max-messages', '20', '--json'],
      cliEnv,
    )
    const parsedJsonOut = OperatorActivityDigestResponseSchema.parse(JSON.parse(jsonEntrypoint.output))
    expect(parsedJsonOut.projects).toHaveLength(1)
    expect(parsedJsonOut.projects[0]!.projectId).toBe('prj_hot')
    expect(jsonEntrypoint.output).not.toContain(operatorToken)
  })

  it('closes all 4 activity digest blindspots: accountName, card/ui turns, WeChat/external-only active projects & space_files, usage runs, and lightweight watchWorkers', async () => {
    const db = await createTestDb()
    cleanups.push(db.close)
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-digest-blindspots-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const operatorToken = 'ar_op_blindspot_test_tok_777'
    const runtime = await startContainerRuntime({
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'ar_brg_blindspot_tok',
      OPERATOR_TOKEN: operatorToken,
      AUTH_MODE: 'dev_header',
      TELEMETRY_FLUSH_INTERVAL_MS: '0',
      BUSINESS_SYNC_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())

    const pool = runtime.store.pool
    const nowMs = Date.now()
    const isoAgo = (minutes: number) => new Date(nowMs - minutes * 60_000).toISOString()
    const containerId = runtime.config.container.id
    const sha = 'b'.repeat(64)

    // 1. Seed billing_accounts & customer_accounts for readable accountName
    await pool.query(
      `INSERT INTO billing_accounts (id, type, name, owner_subject, wallet_subject)
       VALUES
         ('bac_luo',  'personal', '罗宜超（个人账户）', 'ar3-prod-legacy-user-4', 'ar3-prod-legacy-user-4'),
         ('bac_chen', 'personal', '陈总（个人账户）',   'usr_chen_local',         'usr_chen_local')`,
    )
    await pool.query(
      `INSERT INTO customer_accounts (subject, username, display_name, password_hash)
       VALUES ('usr_chen_local', 'chen', '陈明远', 'scrypt:dummyhash')`,
    )

    // 2. Seed 3 projects:
    // - prj_wx_only: updated 72h ago, ZERO project_events in window, ONLY WeChat external_ingest_batches + mesh_deliveries in window!
    // - prj_wx_unpinned: updated 72h ago, ZERO project_events in window, ONLY owner-level unpinned WeChat batch (target_project_id NULL) + space_files!
    // - prj_card_usage: active with card_response + ui_interaction + regular project_usage_reports
    await pool.query(
      `INSERT INTO projects (id, container_id, subject, title, status, collaboration_mode, created_at, updated_at)
       VALUES
         ('prj_wx_only',     $1, 'ar3-prod-legacy-user-4', 'III区数据中心项目', 'delivered',   'autonomous', $2, $2),
         ('prj_wx_unpinned', $1, 'usr_unpinned_wx',        '丽江项目',         'in_progress', 'autonomous', $2, $2),
         ('prj_card_usage',  $1, 'usr_chen_local',         '标书审批空间',     'in_progress', 'chat_first', $3, $4)`,
      [containerId, isoAgo(72 * 60), isoAgo(120), isoAgo(20)],
    )

    // 3. Seed card_response + ui_interaction on prj_card_usage
    await pool.query(
      `INSERT INTO project_events (id, project_id, actor_role, actor_id, payload, created_at)
       VALUES
         ('ev_cr_1', 'prj_card_usage', 'customer', 'usr_chen_local', $1::jsonb, $2),
         ('ev_ui_1', 'prj_card_usage', 'customer', 'usr_chen_local', $3::jsonb, $4)`,
      [
        JSON.stringify({ kind: 'card_response', cardId: 'crd_deliv_9', cardType: 'deliverable_bundle', action: 'accept' }),
        isoAgo(18),
        JSON.stringify({ kind: 'ui_interaction', componentId: 'cmp_choice_2', componentType: 'choice', action: 'approve', comment: '按B方案推进' }),
        isoAgo(15),
      ],
    )

    // 4. Seed external_endpoints, external_ingest_batches, platform_signals + mesh_deliveries, and space_files
    await pool.query(
      `INSERT INTO external_endpoints (id, owner_subject, kind, display_name, status, wakeup_policy)
       VALUES
         ('eep_luo',      'ar3-prod-legacy-user-4', 'wechat_ilink', '微信助手', 'active', 'when_idle'),
         ('eep_unpinned', 'usr_unpinned_wx',        'wechat_ilink', '微信助手', 'active', 'when_idle')`,
    )
    await pool.query(
      `INSERT INTO external_ingest_batches (id, endpoint_id, owner_subject, target_project_id, batch_key, status, item_count, flush_after_at, created_at, updated_at)
       VALUES
         ('eib_luo_1',      'eep_luo',      'ar3-prod-legacy-user-4', 'prj_wx_only', NULLIF('k1',''), 'completed', 3, $1, $1, $1),
         ('eib_luo_2',      'eep_luo',      'ar3-prod-legacy-user-4', 'prj_wx_only', NULLIF('k2',''), 'failed',    1, $2, $2, $2),
         ('eib_unpinned_1', 'eep_unpinned', 'usr_unpinned_wx',        NULL,          NULLIF('k3',''), 'completed', 2, $3, $3, $3)`,
      [isoAgo(10), isoAgo(8), isoAgo(6)],
    )
    await pool.query(
      `INSERT INTO platform_signals (id, topic, severity, status, source, project_id, subject, actor_role, title, summary, created_at)
       VALUES
         ('sig_mesh_1', 'external.ingest_batch', 'info', 'acked',   'wechat_ilink', NULL, 'ar3-prod-legacy-user-4', 'system', 'WeChat batch 1', '3 items', $1),
         ('sig_mesh_2', 'external.ingest_batch', 'info', 'pending', 'wechat_ilink', NULL, 'ar3-prod-legacy-user-4', 'system', 'WeChat batch 2', '1 item',  $2),
         ('sig_mesh_3', 'external.ingest_batch', 'info', 'pending', 'wechat_ilink', NULL, 'usr_unpinned_wx',        'system', 'Unpinned batch', '2 items', $3)`,
      [isoAgo(10), isoAgo(8), isoAgo(6)],
    )
    await pool.query(
      `INSERT INTO mesh_deliveries (id, signal_id, signal_seq, trace_id, from_uri, to_uri, target_project_id, owner_subject, status, delivered_at, acked_at, error_code, created_at, updated_at)
       VALUES
         ('md_1', 'sig_mesh_1', 1, 'tr_1', 'source://luo/wechat_ilink/eep_luo', 'agent://project/prj_wx_only/frontdesk', 'prj_wx_only', 'ar3-prod-legacy-user-4', 'acked',     $1, $1, NULL,           $1, $1),
         ('md_2', 'sig_mesh_2', 2, 'tr_2', 'source://luo/wechat_ilink/eep_luo', 'agent://project/prj_wx_only/frontdesk', 'prj_wx_only', 'ar3-prod-legacy-user-4', 'dropped',   NULL, NULL, 'quota_exceeded', $2, $2),
         ('md_3', 'sig_mesh_3', 3, 'tr_3', 'source://unp/wechat_ilink/eep_unp', 'human://usr_unpinned_wx/web',           NULL,          'usr_unpinned_wx',        'delivered', $3, NULL, NULL,           $3, $3)`,
      [isoAgo(10), isoAgo(7), isoAgo(6)],
    )
    await pool.query(
      `INSERT INTO space_files (id, scope, owner_subject, path, filename, mime_type, size_bytes, sha256, storage_rel_path, uploaded_by, created_at, updated_at)
       VALUES
         ('spf_1', 'shared_customer', 'usr_unpinned_wx', '外部收件箱/2027-01-02/01_doc.pdf', '01_doc.pdf', 'application/pdf', 1024, $1, 'space/1', 'customer', $2, $2),
         ('spf_2', 'shared_customer', 'ar3-prod-legacy-user-4', '外部收件箱/2027-01-02/02_note.txt', '02_note.txt', 'text/plain', 256, $1, 'space/2', 'customer', $3, $3)`,
      [sha, isoAgo(5), isoAgo(9)],
    )

    // 5. Seed regular project_usage_reports on prj_card_usage (2 runs, 2 models)
    await pool.query(
      `INSERT INTO project_usage_reports (id, project_id, subject, agent_id, idempotency_key, lane, runner, model, billable_tokens, turn_count, quota_status_after, created_at)
       VALUES
         ('ur_1', 'prj_card_usage', 'usr_chen_local', 'watch-1', 'idem_ur_1', 'frontdesk', 'agy', 'Gemini Neon (High)',   12000, 1, 'normal', $1),
         ('ur_2', 'prj_card_usage', 'usr_chen_local', 'watch-1', 'idem_ur_2', 'worker',    'agy', 'Gemini Carbon (High)', 38000, 1, 'normal', $2)`,
      [isoAgo(16), isoAgo(12)],
    )

    // 6. Seed watch_workers (1 fresh online, 1 stale online -> offline/stale, 1 draining)
    await pool.query(
      `INSERT INTO watch_workers (worker_id, agent_id, status, draining, active_runs, max_concurrency, max_concurrent, last_heartbeat_at, updated_at)
       VALUES
         ('wk_online',   'prod-desk', 'online',   FALSE, 2, 6, 6, NOW(), NOW()),
         ('wk_draining', 'prod-desk', 'draining', TRUE,  1, 4, 4, NOW(), NOW()),
         ('wk_stale',    'prod-desk', 'online',   FALSE, 0, 3, 3, $1,    $1)`,
      [isoAgo(10)],
    )

    const client = new OperatorControlPlaneClient({
      baseUrl: runtime.baseUrl,
      operatorToken,
      actor: 'ops-blindspot-test',
    })
    const digest = await client.getActivityDigest({ hours: 24 })

    // All 3 projects must be included (including BOTH WeChat-only projects whose updated_at was 72h ago!)
    expect(digest.projects.map((p) => p.projectId).sort()).toEqual([
      'prj_card_usage',
      'prj_wx_only',
      'prj_wx_unpinned',
    ])

    // Readable accountName assertions
    const wxOnly = digest.projects.find((p) => p.projectId === 'prj_wx_only')!
    const cardProj = digest.projects.find((p) => p.projectId === 'prj_card_usage')!
    const unpinnedProj = digest.projects.find((p) => p.projectId === 'prj_wx_unpinned')!
    expect(wxOnly.accountName).toBe('罗宜超')
    expect(cardProj.accountName).toBe('陈明远') // customer_accounts.display_name takes precedence over billing_accounts.name
    expect(unpinnedProj.accountName).toBeUndefined()

    // Card & UI interactions included in customerTurns
    expect(cardProj.customerTurns).toHaveLength(2)
    expect(cardProj.customerTurns[0]).toMatchObject({ preview: '[card: accept]', turnKind: 'card_response' })
    expect(cardProj.customerTurns[1]).toMatchObject({ preview: '[ui: approve] 按B方案推进', turnKind: 'ui_interaction' })

    // WeChat / external channel full pipeline on prj_wx_only
    expect(wxOnly.externalActivity).toMatchObject({
      batchesInWindow: 2,
      itemsInWindow: 4,
      failedBatches: 1,
      meshDeliveriesInWindow: 2,
      meshAckedCount: 1,
      meshDeliveredCount: 0,
      meshFailedCount: 1,
      latestMeshErrorCode: 'quota_exceeded',
      ownerSpaceFilesInWindow: 1,
    })
    expect(wxOnly.externalActivity?.lastIngestAt).toBeTruthy()
    expect(wxOnly.externalActivity?.lastMeshAt).toBeTruthy()

    // Unpinned WeChat owner activity surfaced cleanly
    expect(unpinnedProj.externalActivity).toMatchObject({
      batchesInWindow: 0,
      ownerUnpinnedBatchesInWindow: 1,
      ownerUnpinnedItemsInWindow: 2,
      ownerUnpinnedMeshDeliveriesInWindow: 1,
      ownerSpaceFilesInWindow: 1,
    })

    // Regular execution runs usage summary
    expect(cardProj.usage).toMatchObject({
      runsInWindow: 2,
      totalBillableTokens: 50000,
    })
    expect(cardProj.usage?.models.sort()).toEqual(['Gemini Carbon (High)', 'Gemini Neon (High)'])
    expect(cardProj.usage?.lastRunAt).toBeTruthy()

    // Top-level summary aggregates
    expect(digest.summary).toMatchObject({
      activeProjectCount: 3,
      totalCustomerTurns: 2,
      externalIngestBatches: 3,
      externalIngestItems: 6,
      meshDeliveriesTotal: 3,
      meshDeliveriesAcked: 1,
      meshDeliveriesDelivered: 1,
      meshDeliveriesFailed: 1,
      spaceFilesInWindow: 2,
      totalRunsInWindow: 2,
      totalBillableTokensInWindow: 50000,
    })

    // Lightweight watchWorkers summary
    expect(digest.watchWorkers).toMatchObject({
      online: 1,
      draining: 1,
      cooldown: 0,
      offline: 1,
      stale: 1,
      totalActiveRuns: 3,
      totalMaxConcurrency: 6,
    })

    // CLI human formatter displays accountName, external activity, usage, and watchWorkers cleanly
    const cliRes = await executeOperatorCli(
      parseOperatorCliArgs('digest', ['--hours', '24'], {
        AR_OPERATOR_URL: runtime.baseUrl,
        AR_OPERATOR_TOKEN: operatorToken,
      }),
    )
    expect(cliRes.output).toContain('罗宜超')
    expect(cliRes.output).toContain('陈明远')
    expect(cliRes.output).toContain('[card: accept]')
    expect(cliRes.output).toContain('quota_exceeded')
    expect(cliRes.output).toContain('runs=2')
    expect(cliRes.output).toContain('workers=1 online')
  })
})
