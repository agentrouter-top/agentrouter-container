#!/usr/bin/env node
// Interactive Click-Every-Control Playwright Audit for `supply-ops-v1` (`ops-canvas`)
// Runs at BOTH 1440x900 (desktop) and 390x844 (mobile) against:
//   - Local PGlite Container Runtime (`--local`, default)
//   - Any live deployment URL (`--url https://...`)
//
// Usage:
//   node apps/container-runtime/scripts/supply-ops-audit.mjs [--local | --url <baseUrl>] [--screenshot-dir <dir>]

import { createHmac, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.resolve(__dirname, '..')
const repoRoot = path.resolve(appDir, '..', '..')
const require = createRequire(import.meta.url)

function parseArgs(argv) {
  const opts = {
    url: '',
    playwrightPath: '',
    executablePath: '',
    screenshotDir: '',
    signalSecret: process.env.SIGNAL_WEBHOOK_SECRET || 'whsec_supply_ops_audit_secret',
    bridgeToken: process.env.BRIDGE_TOKEN || 'brg_supply_ops_audit_secret',
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--url' && argv[i + 1]) {
      opts.url = argv[++i].replace(/\/+$/, '')
    } else if (a === '--playwright' && argv[i + 1]) {
      opts.playwrightPath = argv[++i]
    } else if (a === '--chrome' && argv[i + 1]) {
      opts.executablePath = argv[++i]
    } else if (a === '--screenshot-dir' && argv[i + 1]) {
      opts.screenshotDir = argv[++i]
    } else if (a === '--signal-secret' && argv[i + 1]) {
      opts.signalSecret = argv[++i]
    } else if (a === '--bridge-token' && argv[i + 1]) {
      opts.bridgeToken = argv[++i]
    }
  }
  return opts
}

async function resolvePlaywright(explicitPath) {
  const candidates = [
    explicitPath,
    process.env.PLAYWRIGHT_MODULE_PATH,
    'playwright',
    'playwright-core',
    'C:/Users/maybe/Workspaces/_ffsetup/node_modules/playwright',
  ].filter(Boolean)

  for (const candidate of candidates) {
    try {
      return require(candidate)
    } catch {
      // continue
    }
  }
  throw new Error('Unable to resolve playwright module. Pass --playwright <path>.')
}

async function resolveChromeExecutable(explicitPath) {
  if (explicitPath) return explicitPath
  if (process.env.PLAYWRIGHT_CHROME_PATH) return process.env.PLAYWRIGHT_CHROME_PATH
  const msRoot = path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright')
  try {
    const entries = await fs.readdir(msRoot)
    const chromeDirs = entries.filter((e) => /^chromium-\d+$/.test(e)).sort().reverse()
    for (const dir of chromeDirs) {
      const candidate = path.join(msRoot, dir, 'chrome-win64', 'chrome.exe')
      try {
        await fs.access(candidate)
        return candidate
      } catch {
        // continue
      }
    }
  } catch {
    // ignore
  }
  return undefined
}

function signSignalEnvelope(secret, envelope) {
  const rawBody = JSON.stringify(envelope)
  const timestamp = String(Math.floor(Date.now() / 1000))
  const eventId = envelope.event_id
  const sig = createHmac('sha256', secret)
    .update(`${timestamp}.${eventId}.${rawBody}`)
    .digest('hex')
  return {
    rawBody,
    headers: {
      'Content-Type': 'application/json',
      'X-AgentRouter-Event-Id': eventId,
      'X-AgentRouter-Timestamp': timestamp,
      'X-AgentRouter-Signature': `sha256=${sig}`,
    },
  }
}

async function postSignedSignal(baseUrl, secret, envelope) {
  const { rawBody, headers } = signSignalEnvelope(secret, envelope)
  const res = await fetch(`${baseUrl}/api/container/v1/signals/intake`, {
    method: 'POST',
    headers,
    body: rawBody,
  })
  const data = await res.json().catch(() => ({}))
  return { status: res.status, data }
}

function buildSampleOpsArtifact({ probeType, channelId = 12, targetChannelId = 19, model = 'claude-sonnet-4-6' }) {
  return {
    signal: {
      probeType,
      evidence: [
        { label: '受影响渠道', value: `#${channelId}`, tone: 'neutral' },
        { label: '受影响模型', value: model, tone: 'neutral' },
        {
          label: probeType === 'fake_streaming_ttft' ? '实测首字 (TTFT)' : '异常实测值',
          value:
            probeType === 'fake_streaming_ttft'
              ? '4120 ms'
              : probeType === 'system_prompt_drop'
                ? '100% 丢失'
                : probeType === 'cache_drop'
                  ? '真缓存 4.2%'
                  : '缺 message_stop 14/20',
          tone: 'critical',
        },
        { label: '探针状态', value: '已触发阻断告警', tone: 'warn' },
      ],
    },
    candidateVendors: [
      {
        id: 'vendor_a',
        vendorName: '极光直连渠道 #19',
        channelId: targetChannelId,
        channelLabel: `渠道 #${targetChannelId}`,
        inputPrice: 12.4,
        peakMarginPct: 19.5,
        offPeakMarginPct: 26.2,
        realCacheHitPct: 89.4,
        ttftMs: 410,
        tps: 78,
        promptIntegrity: '100% 完整',
        promptIntegrityOk: true,
        tailFrameCompatibility: '尾帧完整',
        stopFrameOk: true,
        passedAllProbes: true,
        recommended: true,
      },
      {
        id: 'vendor_b',
        vendorName: '星云低价渠道 #27',
        channelId: 27,
        channelLabel: '渠道 #27 · 备用',
        inputPrice: 7.8,
        peakMarginPct: 27.1,
        offPeakMarginPct: 33.0,
        realCacheHitPct: 11.2,
        ttftMs: 2950,
        tps: 28,
        promptIntegrity: '提示词丢失',
        promptIntegrityOk: false,
        tailFrameCompatibility: '缺 message_stop',
        stopFrameOk: false,
        passedAllProbes: false,
        recommended: false,
      },
      {
        id: 'vendor_c',
        vendorName: '云桥稳态渠道 #31',
        channelId: 31,
        channelLabel: '渠道 #31 · 备选',
        inputPrice: 10.6,
        peakMarginPct: 21.8,
        offPeakMarginPct: 27.5,
        realCacheHitPct: 71.0,
        ttftMs: 590,
        tps: 61,
        promptIntegrity: '100% 完整',
        promptIntegrityOk: true,
        tailFrameCompatibility: '尾帧完整',
        stopFrameOk: true,
        passedAllProbes: true,
        recommended: false,
      },
    ],
    routeDiff: {
      summary: `将 ${model} 主力路由从渠道 #${channelId} 切换至渠道 #${targetChannelId}（#12 标记禁用）`,
      diffLines: [
        `- channel#${channelId} (${model}): status=1 (enabled), weight=100`,
        `+ channel#${channelId} (${model}): status=2 (disabled)`,
        `+ channel#${targetChannelId} (${model}): status=1 (enabled), weight=100, cache_verified=89.4%`,
      ],
    },
    rollbackPlan: {
      summary: `若切换后 3 分钟内探针毛利或首字异常，一键恢复渠道 #${channelId}`,
      targetChannelId: channelId,
      estimatedRtoSeconds: 12,
      steps: [
        `恢复渠道 #${channelId} 状态为 enabled (status=1)`,
        `将渠道 #${targetChannelId} 权重降回热备`,
        '触发 2 轮提示词真缓存与尾帧探针复验',
      ],
    },
  }
}

async function seedOpsArtifactsAndGate(baseUrl, bridgeToken, projectId, { probeType, channelId = 12 }) {
  const artifact = buildSampleOpsArtifact({ probeType, channelId })
  const artifactBytes = Buffer.from(JSON.stringify(artifact, null, 2), 'utf8')

  const uploadRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${projectId}/files`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bridgeToken}`,
      'Content-Type': 'application/octet-stream',
      'X-Sandbox-Area': 'deliverables',
      'X-Sandbox-Path': encodeURIComponent('ops-decision.json'),
      'X-Sandbox-Filename': encodeURIComponent('ops-decision.json'),
      'X-Sandbox-Mime-Type': 'application/json',
    },
    body: artifactBytes,
  })
  if (!uploadRes.ok) {
    throw new Error(`Failed to upload ops-decision.json: ${uploadRes.status}`)
  }

  const gateRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${projectId}/events`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bridgeToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      idempotencyKey: `gate_${projectId}_${probeType}`,
      actor: {
        name: '运维交付总控',
        agentRole: 'ops_delivery_lead',
        agentLabel: '运维交付总控',
      },
      payload: {
        kind: 'card',
        cardId: `card_gate_${projectId}`,
        card: {
          type: 'approval_gate',
          title: '渠道切换审批门禁',
          summary: `探针 [${probeType}] 取证完成，请审核候选对比矩阵与路由 Diff 后决定是否放行。`,
          scopeItems: [
            { label: `禁用问题渠道 #${channelId}`, detail: 'expectedStatus=1 → status=2', included: true },
            { label: '启用推荐高真缓存渠道 #19', detail: '2轮实测真缓存 89.4%，首字 410ms', included: true },
          ],
          approveLabel: '批准执行',
          rejectLabel: '驳回/维持现状',
          delegationLevel: 'approval_always',
          zeroSecretIsolated: true,
          approvalStatus: 'pending',
          proposedAction: {
            channelId,
            expectedStatus: 1,
            status: 2,
          },
        },
      },
    }),
  })
  if (!gateRes.ok) {
    throw new Error(`Failed to post approval_gate card: ${gateRes.status}`)
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const isLocal = !opts.url
  const { chromium } = await resolvePlaywright(opts.playwrightPath)
  const executablePath = await resolveChromeExecutable(opts.executablePath)

  if (opts.screenshotDir) {
    await fs.mkdir(opts.screenshotDir, { recursive: true })
  }

  let baseUrl = opts.url
  let localCleanup = null
  const receivedCallbacks = []

  if (isLocal) {
    process.env.PG_POOL_MAX = '1'
    const { PGlite } = await import(
      pathToFileURL(path.join(repoRoot, 'node_modules/@electric-sql/pglite/dist/index.js')).href
    )
    const { PGLiteSocketServer } = await import(
      pathToFileURL(path.join(repoRoot, 'node_modules/@electric-sql/pglite-socket/dist/index.js')).href
    )
    const { startContainerRuntime } = await import(
      pathToFileURL(path.join(appDir, 'server', 'index.ts')).href
    )

    const callbackServer = http.createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8')
        try {
          receivedCallbacks.push({ headers: req.headers, body: JSON.parse(raw) })
        } catch {
          receivedCallbacks.push({ headers: req.headers, body: raw })
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
      })
    })
    await new Promise((resolve) => callbackServer.listen(0, '127.0.0.1', resolve))
    const cbAddr = callbackServer.address()
    const callbackUrl = `http://127.0.0.1:${cbAddr.port}/callback`

    const pglite = new PGlite()
    await pglite.waitReady
    const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
    await socketServer.start()
    const portMatch = socketServer.getServerConn().match(/:(\d+)$/)
    const databaseUrl = `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`
    const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ar-supply-ops-audit-'))

    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: opts.bridgeToken,
      AUTH_MODE: 'local_account',
      CONTAINER_RECIPE: 'supply-ops-v1',
      OPERATOR_SUBJECTS: 'loc_ops_audit',
      SIGNAL_WEBHOOK_SECRET: opts.signalSecret,
      APPROVAL_CALLBACK_MODE: 'webhook',
      APPROVAL_CALLBACK_URL: callbackUrl,
      APPROVAL_CALLBACK_SECRET: 'whsec_callback_audit_secret',
      ALLOW_DEV_SIMULATED_PAYMENT: 'false',
      ALLOW_DEV_SELF_TOPUP: 'false',
      SSE_POLL_INTERVAL_MS: '500',
    })
    await runtime.store.registerLocalAccount({
      username: 'ops_audit',
      password: 'OpsPass1234!',
      name: '值班运维工程师',
    })
    baseUrl = runtime.baseUrl
    localCleanup = async () => {
      await runtime.close()
      await new Promise((resolve) => callbackServer.close(resolve))
      await socketServer.stop()
      await pglite.close()
      await fs.rm(storageDir, { recursive: true, force: true })
    }
  }

  console.log(`Target: ${baseUrl} (${isLocal ? 'local PGlite supply-ops-v1' : 'live supply-ops-v1'})`)

  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  })

  const results = []
  const record = (vp, name, ok, detail = '') => {
    results.push({ vp, name, ok, detail })
    console.log(`[${vp}] ${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ` — ${detail}` : ''}`)
  }

  async function runViewport(vp) {
    const context = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      acceptDownloads: true,
    })
    const page = await context.newPage()
    const pageErrors = []
    const createdProjectIds = new Set()

    page.on('pageerror', (e) => pageErrors.push(`pageerror: ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') {
        pageErrors.push(`console.error: ${m.text()}`)
      }
    })

    try {
      await page.goto(baseUrl, { waitUntil: 'networkidle' })
      await page.locator('#operator-auth-modal').waitFor({ state: 'visible', timeout: 6000 })
      await page.waitForTimeout(300)

      // 1. Non-storefront direct boot + empty-queue state + NO guest session auto-created
      const bootSnap = await page.evaluate(async () => {
        const meRes = await fetch('/api/container/v1/me', { credentials: 'same-origin' })
        const me = await meRes.json()
        return {
          me,
          storefrontHidden: document.querySelector('#layer-storefront')?.classList.contains('hidden'),
          appVisible: !document.querySelector('#app')?.classList.contains('hidden'),
          backStorefrontHidden: document.querySelector('#btn-back-storefront')?.classList.contains('hidden'),
          emptyQueueVisible: !document.querySelector('#welcome-empty-queue')?.classList.contains('hidden'),
          wtgGridHidden: document.querySelector('#wtg-grid')?.classList.contains('hidden'),
          opAuthModalVisible: !document.querySelector('#operator-auth-modal')?.classList.contains('hidden'),
          brandTitle: document.querySelector('#brand-title')?.textContent?.trim(),
          canvasPlugin: document.body.dataset.canvasPlugin,
        }
      })
      record(
        vp.name,
        'Non-storefront boot + empty-queue + operator login gate (zero guest session)',
        bootSnap.storefrontHidden === true &&
          bootSnap.appVisible === true &&
          bootSnap.backStorefrontHidden === true &&
          bootSnap.emptyQueueVisible === true &&
          bootSnap.wtgGridHidden === true &&
          bootSnap.opAuthModalVisible === true &&
          bootSnap.me.authenticated === false &&
          bootSnap.canvasPlugin === 'ops-canvas' &&
          !String(bootSnap.brandTitle || '').startsWith('序章'),
        JSON.stringify(bootSnap),
      )

      if (opts.screenshotDir) {
        await page.screenshot({ path: path.join(opts.screenshotDir, `${vp.name}-empty-auth.png`) })
      }

      // 2. Verify anonymous guest session is blocked (403) on operator_shared workspace (via isolated Node fetch)
      const guestAuthRes = await fetch(`${baseUrl}/api/container/v1/auth/guest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      const guestCookie = (guestAuthRes.headers.get('set-cookie') || '').split(';')[0]
      const guestProjRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        headers: guestCookie ? { Cookie: guestCookie } : {},
      })
      const guestBlockRes = guestProjRes.status
      record(vp.name, 'Guest session blocked (HTTP 403) on operator_shared workspace', guestBlockRes === 403, `status=${guestBlockRes}`)

      // 3. Verify allowSelfSignup=false is enforced (HTTP 403 + register tab hidden) and log in as provisioned operator
      const selfRegRes = await fetch(`${baseUrl}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: `stranger_${Date.now()}`, password: 'OpsPass1234!' }),
      })
      const hasRegisterTab = (await page.locator('#operator-auth-modal .segmented-tab', { hasText: '注册操作员账号' }).count()) > 0
      const loginForm = page.locator('#operator-auth-modal form').first()
      await loginForm.locator('input[name="username"]').fill('ops_audit')
      await loginForm.locator('input[name="password"]').fill('OpsPass1234!')
      await loginForm.locator('button[type="submit"]').click()
      await page.locator('#operator-auth-modal').waitFor({ state: 'hidden', timeout: 5000 })
      const accountPill = await page.locator('#account-pill-label').textContent()
      record(
        vp.name,
        'Self-signup blocked (403 + hidden tab) & operator authenticated via login modal (no wallet/balance pill)',
        selfRegRes.status === 403 &&
          hasRegisterTab === false &&
          accountPill?.includes('值班运维工程师') &&
          !accountPill?.includes('¥'),
        `selfReg=${selfRegRes.status}, hasRegTab=${hasRegisterTab}, pill=${accountPill}`,
      )

      // 4. Inject coalesced HMAC signals (missing_message_stop x2) + 3 more probe types
      const runTag = `${vp.name}_${Date.now()}`
      const dedupeKey1 = isLocal
        ? vp.width < 768
          ? 'supply:ch12:missing_message_stop:canary-02'
          : 'supply:ch12:missing_message_stop:canary-01'
        : `supply:ch12:missing_message_stop:canary-${vp.width < 768 ? 'm' : 'd'}-${Date.now().toString(36).slice(-4)}`
      const tFirst = new Date(Date.now() - 42_000).toISOString()
      const tSecond = new Date().toISOString()
      const tracePrefix = vp.width < 768 ? 'tr-m' : 'tr-d'
      const sig1 = await postSignedSignal(baseUrl, opts.signalSecret, {
        event_id: `evt_1_${runTag}`,
        event_type: 'supply.channel.degraded.v1',
        schema_version: 'v1',
        occurred_at: tFirst,
        source: 'store_detector',
        severity: 'critical',
        subject: 'channel:12',
        dedupe_key: dedupeKey1,
        trace_id: `${tracePrefix}-001`,
        payload: {
          channelId: 12,
          model: 'claude-sonnet-4-6',
          probeType: 'missing_message_stop',
          missingStopCount: 14,
          message: 'SSE 流式结尾缺少 message_stop 帧',
        },
      })
      const sig2 = await postSignedSignal(baseUrl, opts.signalSecret, {
        event_id: `evt_2_${runTag}`,
        event_type: 'supply.channel.degraded.v1',
        schema_version: 'v1',
        occurred_at: tSecond,
        source: 'store_detector',
        severity: 'critical',
        subject: 'channel:12',
        dedupe_key: dedupeKey1,
        trace_id: `${tracePrefix}-002`,
        payload: {
          channelId: 12,
          model: 'claude-sonnet-4-6',
          probeType: 'missing_message_stop',
          missingStopCount: 19,
          message: '二次复现缺 message_stop 帧',
        },
      })

      const proj1Id = sig1.data?.projectId
      if (proj1Id) createdProjectIds.add(proj1Id)
      await seedOpsArtifactsAndGate(baseUrl, opts.bridgeToken, proj1Id, {
        probeType: 'missing_message_stop',
        channelId: 12,
      })

      // Inject 3 additional probe types to verify complete probe matrix coverage
      const extraProbes = [
        { probeType: 'fake_streaming_ttft', eventType: 'supply.channel.degraded.v1', ch: 14 },
        { probeType: 'system_prompt_drop', eventType: 'supply.channel.degraded.v1', ch: 15 },
        { probeType: 'cache_drop', eventType: 'billing.zero_cache_spike.v1', ch: 16 },
      ]
      const extraProjectIds = {}
      for (const ep of extraProbes) {
        const res = await postSignedSignal(baseUrl, opts.signalSecret, {
          event_id: `evt_${ep.probeType}_${runTag}`,
          event_type: ep.eventType,
          schema_version: 'v1',
          occurred_at: new Date().toISOString(),
          source: 'store_detector',
          severity: 'warn',
          subject: `channel:${ep.ch}`,
          dedupe_key: `supply:ch${ep.ch}:${ep.probeType}:${runTag}`,
          trace_id: `tr_${ep.probeType}_${runTag}`,
          payload: { channelId: ep.ch, probeType: ep.probeType },
        })
        if (res.data?.projectId) {
          createdProjectIds.add(res.data.projectId)
          extraProjectIds[ep.probeType] = res.data.projectId
          await seedOpsArtifactsAndGate(baseUrl, opts.bridgeToken, res.data.projectId, {
            probeType: ep.probeType,
            channelId: ep.ch,
          })
        }
      }

      record(
        vp.name,
        'HMAC Signal Intake + Coalescing (2 alarms -> 1 project, occurrenceCount=2)',
        sig1.status === 201 &&
          sig2.status === 200 &&
          sig2.data?.coalesced === true &&
          sig2.data?.projectId === proj1Id &&
          sig2.data?.occurrenceCount === 2,
        `s1=${sig1.status}, s2=${sig2.status}, coalesced=${sig2.data?.coalesced}, count=${sig2.data?.occurrenceCount}`,
      )

      // 5. Open coalesced project -> verify ops-canvas-viewer + coalesced evidence + security badges
      await page.goto(`${baseUrl}/?project=${encodeURIComponent(proj1Id)}`, { waitUntil: 'networkidle' })
      if (vp.width < 1024 && (await page.locator('#workspace-canvas-pane').isHidden())) {
        await page.locator('#btn-open-canvas').click()
      }
      await page.locator('#ops-signal-card').waitFor({ state: 'visible', timeout: 6000 })
      const occText = await page.locator('#ops-occurrence-count').textContent()
      const tlRows = await page.locator('#ops-occurrence-timeline .ops-tl-row').count()
      const canvasText = await page.locator('#workspace-canvas-pane').textContent()
      record(
        vp.name,
        'Ops Canvas renders signal card, coalesced count, timeline, security badges',
        occText?.includes('共 2 次告警') &&
          tlRows === 2 &&
          canvasText?.includes('Approval-Always · 默认锁定常开') &&
          canvasText?.includes('零生产密钥隔离') &&
          canvasText?.includes('尾帧缺收尾'),
        `occ=${occText}, tlRows=${tlRows}`,
      )

      if (opts.screenshotDir) {
        await page.waitForTimeout(300)
        await page.screenshot({ path: path.join(opts.screenshotDir, `${vp.name}-ops-canvas.png`) })
        if (vp.width < 1024) {
          await page.evaluate(() => {
            document.querySelector('#ops-occurrence-timeline')?.scrollIntoView({ block: 'center' })
          })
          await page.waitForTimeout(150)
          await page.screenshot({ path: path.join(opts.screenshotDir, `${vp.name}-ops-evidence-timeline.png`) })

          await page.evaluate(() => {
            document.querySelector('.ops-vendor-section')?.scrollIntoView({ block: 'start' })
          })
          await page.waitForTimeout(150)
          await page.screenshot({ path: path.join(opts.screenshotDir, `${vp.name}-vendor-table.png`) })

          await page.evaluate(() => {
            document.querySelector('.ops-vendor-row[data-vendor-id="vendor_b"]')?.scrollIntoView({ block: 'end' })
            const scroller = document.querySelector('.ops-canvas-root')
            if (scroller) scroller.scrollTop += 24
          })
          await page.waitForTimeout(150)
          await page.screenshot({ path: path.join(opts.screenshotDir, `${vp.name}-vendor-table-failing.png`) })
        }
        await page.evaluate(() => {
          const scroller =
            document.querySelector('.ops-canvas-root') ||
            document.querySelector('#canvas-body-host') ||
            document.querySelector('#workspace-canvas-pane')
          if (scroller) scroller.scrollTop = scroller.scrollHeight
        })
        await page.waitForTimeout(150)
        await page.screenshot({ path: path.join(opts.screenshotDir, `${vp.name}-ops-canvas-bottom.png`) })
        await page.evaluate(() => {
          const scroller =
            document.querySelector('.ops-canvas-root') ||
            document.querySelector('#canvas-body-host') ||
            document.querySelector('#workspace-canvas-pane')
          if (scroller) scroller.scrollTop = 0
        })
      }

      // 6. Vendor table sort & filter interactions
      const initialFirstVendor = await page.locator('#ops-vendor-table tbody tr .ops-vendor-name').first().textContent()
      if (vp.width < 768) {
        await page.locator('.ops-mobile-sortbar button[data-sort-key="inputPrice"]').click()
      } else {
        await page.locator('#ops-vendor-table th button[data-sort-key="inputPrice"]').click()
      }
      await page.waitForTimeout(150)
      const ascFirstVendor = await page.locator('#ops-vendor-table tbody tr .ops-vendor-name').first().textContent()
      await page.locator('#ops-filter-passed').check()
      const passedCount = await page.locator('#ops-vendor-table tbody tr').count()
      await page.locator('#ops-filter-recommended').check()
      const recCount = await page.locator('#ops-vendor-table tbody tr').count()
      await page.locator('#ops-vendor-search').fill('极光')
      const searchCount = await page.locator('#ops-vendor-table tbody tr').count()
      await page.locator('#ops-vendor-search').fill('')
      await page.locator('#ops-filter-recommended').uncheck()
      await page.locator('#ops-filter-passed').uncheck()
      record(
        vp.name,
        'Candidate vendor table: sort by price + filter passed/recommended/search',
        initialFirstVendor !== ascFirstVendor && passedCount === 2 && recCount === 1 && searchCount === 1,
        `init=${initialFirstVendor}, asc=${ascFirstVendor}, passed=${passedCount}, rec=${recCount}`,
      )

      // 7. Route diff + Rollback plan
      const diffText = await page.locator('#ops-route-diff').textContent()
      const rollbackText = await page.locator('#ops-rollback-plan').textContent()
      record(
        vp.name,
        'Route Diff & One-Click Rollback Plan rendered',
        diffText?.includes('channel#19') && rollbackText?.includes('恢复渠道 #12'),
      )

      // 8. Raw probe log preview (textDataPreviewViewer) + Space Drawer download HTTP 200
      await page.locator('#btn-ops-raw-probe').click()
      await page.locator('.data-json-pre').waitFor({ state: 'visible', timeout: 6000 })
      const rawJsonText = await page.locator('.data-json-pre').textContent()
      const rawDlHref = await page.locator('#btn-canvas-download').getAttribute('href')
      const rawDlRes = await context.request.get(new URL(rawDlHref, baseUrl).toString())

      await page.locator('#btn-canvas-space-tree').click()
      await page.locator('#drawer-studio').waitFor({ state: 'visible', timeout: 4000 })
      const drawerHasProbe = await page
        .locator('#drawer-studio .drawer-finder-row', { hasText: 'probe-signal-001.json' })
        .isVisible()

      // Switch back to ops-decision.json (via Space Drawer on narrow mobile where inactive tabs collapse, or tab strip on desktop)
      if (vp.width <= 640) {
        await page.locator('#drawer-studio .drawer-finder-row', { hasText: 'ops-decision.json' }).click()
      } else {
        await page.locator('#btn-close-studio').click()
        await page.locator('.canvas-file-tab', { hasText: 'ops-decision.json' }).click()
      }
      await page.locator('#ops-approval-panel').waitFor({ state: 'visible', timeout: 5000 })
      record(
        vp.name,
        'Raw probe log preview + Space Drawer + HTTP 200 download',
        rawJsonText?.includes('missing_message_stop') && rawDlRes.status() === 200 && drawerHasProbe,
        `dlStatus=${rawDlRes.status()}, drawerHasProbe=${drawerHasProbe}`,
      )

      // 9. Approval Gate: capture mobile pending chat -> Approve -> read-only receipt + zero payment copy + callback received
      if (opts.screenshotDir && vp.width < 1024 && (await page.locator('#workspace-canvas-pane').isVisible())) {
        await page.locator('#btn-canvas-mobile-back').click()
        await page.waitForTimeout(200)
        await page.evaluate(() => {
          const scrollBox = document.querySelector('#timeline-scroll')
          if (scrollBox) scrollBox.scrollTop = scrollBox.scrollHeight
        })
        await page.waitForTimeout(150)
        await page.screenshot({ path: path.join(opts.screenshotDir, `${vp.name}-timeline-pending.png`) })
        await page.locator('#btn-open-canvas').click()
        await page.locator('#ops-approval-panel').waitFor({ state: 'visible', timeout: 5000 })
      }
      await page.locator('#ops-approval-reason').fill('2轮真缓存 89.4% 验真通过，批准切换至 #19')
      await page.locator('#btn-ops-approve').click()
      await page.locator('#ops-approval-panel .ops-approval-receipt').waitFor({ state: 'visible', timeout: 5000 })
      await page.waitForTimeout(600)
      const approvedPanelText = await page.locator('#ops-approval-panel').textContent()
      const receiptVisible = await page.locator('#ops-approval-panel .ops-approval-receipt').isVisible()
      const formRemovedAfterApprove =
        (await page.locator('#btn-ops-approve').count()) === 0 &&
        (await page.locator('#btn-ops-reject').count()) === 0 &&
        (await page.locator('#ops-approval-reason').count()) === 0
      if (opts.screenshotDir) {
        await page.evaluate(() => {
          const scroller = document.querySelector('.ops-canvas-root')
          if (scroller) scroller.scrollTop = scroller.scrollHeight
        })
        await page.waitForTimeout(150)
        await page.screenshot({ path: path.join(opts.screenshotDir, `${vp.name}-ops-canvas-approved.png`) })
      }
      if (vp.width < 1024 && (await page.locator('#workspace-canvas-pane').isVisible())) {
        await page.locator('#btn-canvas-mobile-back').click()
        await page.waitForTimeout(250)
      }
      const timelineText = await page.locator('#timeline').textContent()
      if (opts.screenshotDir && vp.width < 1024) {
        await page.evaluate(() => {
          const scrollBox = document.querySelector('#timeline-scroll')
          if (scrollBox) scrollBox.scrollTop = scrollBox.scrollHeight
        })
        await page.waitForTimeout(150)
        await page.screenshot({ path: path.join(opts.screenshotDir, `${vp.name}-timeline.png`) })
      }
      record(
        vp.name,
        'Approval Gate: Approve -> read-only receipt (no form/buttons) + zero payment copy',
        receiptVisible &&
          formRemovedAfterApprove &&
          (approvedPanelText?.includes('已批准') || approvedPanelText?.includes('已回执')) &&
          timelineText?.includes('已批准执行') &&
          !timelineText?.includes('完成下单') &&
          !timelineText?.includes('付款'),
        `receipt=${receiptVisible}, formRemoved=${formRemovedAfterApprove}, cbCount=${receivedCallbacks.length}`,
      )

      // 10. Switch to another probe project & test Reject + verify all 4 probe types + zero mobile horizontal overflow
      for (const pType of ['fake_streaming_ttft', 'system_prompt_drop', 'cache_drop']) {
        const pid = extraProjectIds[pType]
        await page.goto(`${baseUrl}/?project=${encodeURIComponent(pid)}`, { waitUntil: 'networkidle' })
        if (vp.width < 1024 && (await page.locator('#workspace-canvas-pane').isHidden())) {
          await page.locator('#btn-open-canvas').click()
        }
        await page.locator('#ops-signal-card').waitFor({ state: 'visible', timeout: 5000 })
      }
      // Reject the cache_drop project
      await page.locator('#ops-approval-reason').fill('暂维持原渠道观察一轮')
      await page.locator('#btn-ops-reject').click()
      await page.locator('#ops-approval-panel .ops-approval-receipt').waitFor({ state: 'visible', timeout: 5000 })
      const rejectedPanelText = await page.locator('#ops-approval-panel').textContent()
      const formRemovedAfterReject =
        (await page.locator('#btn-ops-approve').count()) === 0 &&
        (await page.locator('#btn-ops-reject').count()) === 0 &&
        (await page.locator('#ops-approval-reason').count()) === 0
      const noHorizontalOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth + 1,
      )
      record(
        vp.name,
        'All 4 probe types + Reject flow -> read-only receipt + zero horizontal overflow',
        rejectedPanelText?.includes('已驳回') && formRemovedAfterReject && noHorizontalOverflow,
        `formRemoved=${formRemovedAfterReject}, overflowOk=${noHorizontalOverflow}`,
      )

      record(vp.name, 'Zero console/page errors during supply-ops audit', pageErrors.length === 0, pageErrors.join(' ; '))
    } finally {
      if (createdProjectIds.size > 0) {
        for (const pid of createdProjectIds) {
          try {
            await context.request.delete(`${baseUrl}/api/container/v1/projects/${pid}/purge`)
          } catch {
            // ignore
          }
        }
      }
      await context.close()
    }
  }

  try {
    await runViewport({ name: 'desktop-1440', width: 1440, height: 900 })
    await runViewport({ name: 'mobile-390', width: 390, height: 844 })
  } finally {
    await browser.close()
    if (localCleanup) await localCleanup()
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\n=== SUPPLY-OPS AUDIT SUMMARY: ${results.length - failed.length}/${results.length} PASSED, ${failed.length} FAILED ===`)
  for (const f of failed) {
    console.log(`  FAIL [${f.vp}] ${f.name}: ${f.detail}`)
  }
  if (failed.length > 0) {
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error('Supply-ops audit crashed:', err)
  process.exitCode = 1
})
