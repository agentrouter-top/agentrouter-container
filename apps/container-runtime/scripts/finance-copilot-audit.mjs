#!/usr/bin/env node
// Exhaustive Interactive Playwright Audit for `finance-copilot-v1` (`sheet-canvas`)
// Runs at BOTH 1440x900 (desktop) and 390x844 (mobile) against:
//   - Local PGlite Container Runtime (`--local`, default)
//   - Any live deployment URL (`--url https://...`)
//
// Usage:
//   node apps/container-runtime/scripts/finance-copilot-audit.mjs [--local | --url <baseUrl>] [--screenshot-dir <dir>]

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.resolve(__dirname, '..')
const repoRoot = path.resolve(appDir, '..', '..')
const require = createRequire(import.meta.url)

const FORBIDDEN_DOM_LEAKS = ['沙箱', '本单文件', 'fil_', 'Wave', 'C:\\', '/home/']
const FORBIDDEN_BID_LEAKS = ['标书智能交付空间', '审标拆解员', '技术主笔', '投标技术方案']

function parseArgs(argv) {
  const opts = {
    url: '',
    playwrightPath: '',
    executablePath: '',
    screenshotDir: '',
    bridgeToken: process.env.BRIDGE_TOKEN || 'brg_finance_copilot_audit_secret',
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

async function readDownloadBytes(download) {
  const stream = await download.createReadStream()
  if (!stream) {
    const tmpPath = await download.path()
    if (!tmpPath) return Buffer.alloc(0)
    return await fs.readFile(tmpPath)
  }
  const chunks = []
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}

async function scanDomLeaks(page) {
  return await page.evaluate((forbidden) => {
    const text = document.body?.innerText || ''
    const found = []
    for (const term of forbidden) {
      if (text.includes(term)) {
        found.push(term)
      }
    }
    return found
  }, FORBIDDEN_DOM_LEAKS)
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const isLocal = !opts.url
  const { chromium } = await resolvePlaywright(opts.playwrightPath)
  const executablePath = await resolveChromeExecutable(opts.executablePath)

  const { buildXlsxWorkbookBuffer, parseCsvBuffer, parseXlsxBuffer } = await import(
    pathToFileURL(path.join(appDir, 'web', 'modules', 'sheet-ooxml.js')).href
  )

  if (opts.screenshotDir) {
    await fs.mkdir(opts.screenshotDir, { recursive: true })
  }

  let baseUrl = opts.url
  let localCleanup = null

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

    const pglite = new PGlite()
    await pglite.waitReady
    const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
    await socketServer.start()
    const portMatch = socketServer.getServerConn().match(/:(\d+)$/)
    const databaseUrl = `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`
    const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ar-finance-audit-'))

    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: opts.bridgeToken,
      AUTH_MODE: 'local_account',
      CONTAINER_RECIPE: 'finance-copilot-v1',
      ALLOW_DEV_SIMULATED_PAYMENT: 'true',
      ALLOW_DEV_SELF_TOPUP: 'true',
      SSE_POLL_INTERVAL_MS: '60000',
    })
    baseUrl = runtime.baseUrl
    localCleanup = async () => {
      await runtime.close()
      await socketServer.stop()
      await pglite.close()
      await fs.rm(storageDir, { recursive: true, force: true })
    }
  }

  console.log(`Target: ${baseUrl} (${isLocal ? 'local PGlite finance-copilot-v1' : 'live finance-copilot-v1'})`)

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
    const isMobile = vp.width < 1024
    const suffix = isMobile ? 'mobile' : 'desktop'
    const context = await browser.newContext({
      viewport: { width: vp.width, height: vp.height },
      acceptDownloads: true,
    })
    const page = await context.newPage()
    const pageErrors = []
    const badHttpResponses = []
    const createdProjectIds = new Set()
    let eventPostCount = 0
    let lastEventPostBody = null
    let expectingQuota403 = false

    page.on('pageerror', (e) => pageErrors.push(`pageerror: ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') {
        const text = m.text()
        if (expectingQuota403 && /403|Failed to load resource/i.test(text)) return
        pageErrors.push(`console.error: ${text}`)
      }
    })
    page.on('request', (req) => {
      try {
        const pathname = new URL(req.url()).pathname
        if (req.method() === 'POST' && /\/api\/container\/v1\/projects\/[^/]+\/events$/.test(pathname)) {
          eventPostCount += 1
          try {
            lastEventPostBody = JSON.parse(req.postData() || '{}')
          } catch {
            lastEventPostBody = null
          }
        }
      } catch {
        // ignore
      }
    })
    page.on('response', async (res) => {
      try {
        const url = new URL(res.url())
        if (
          res.request().method() === 'POST' &&
          /\/api\/container\/v1\/projects$/.test(url.pathname) &&
          res.status() === 201
        ) {
          const json = await res.json()
          if (json?.project?.id) createdProjectIds.add(json.project.id)
        }
        if (res.status() >= 400) {
          if (expectingQuota403 && res.status() === 403 && /\/events$/.test(url.pathname)) {
            return
          }
          badHttpResponses.push(`${res.request().method()} ${url.pathname} -> ${res.status()}`)
        }
      } catch {
        // ignore
      }
    })

    const tmpUploadDir = await fs.mkdtemp(path.join(os.tmpdir(), `ar-fin-up-${suffix}-`))

    try {
      // ================================================================
      // 1. STOREFRONT — FIRST VISIT (finance-copilot-v1 copy & dropzone)
      // ================================================================
      await page.goto(baseUrl, { waitUntil: 'networkidle' })
      await page.locator('#finance-sf-dropzone').waitFor({ state: 'visible', timeout: 6000 })
      await page.waitForTimeout(250)

      const sfSnap = await page.evaluate((bidLeaks) => {
        const sf = document.querySelector('#layer-storefront')
        const sfText = sf?.innerText || ''
        const foundBidLeaks = bidLeaks.filter((b) => sfText.includes(b))
        return {
          brandWordmark: document.querySelector('.sf-brand-wordmark')?.textContent?.trim(),
          heroPrimary: document.querySelector('#btn-hero-start')?.textContent?.trim(),
          dropzoneVisible: Boolean(document.querySelector('#finance-sf-dropzone')?.offsetParent !== null),
          hasBidLeak: foundBidLeaks.length > 0,
          foundBidLeaks,
          overflowOk: document.documentElement.scrollWidth <= window.innerWidth + 1,
        }
      }, FORBIDDEN_BID_LEAKS)
      record(
        vp.name,
        'Storefront: finance-copilot-v1 copy, 1-click starter CTA, drag-drop zone & zero bid leakage',
        sfSnap.brandWordmark === '企业财务对账空间' &&
          sfSnap.heroPrimary === '载入月度对账样例' &&
          sfSnap.dropzoneVisible === true &&
          sfSnap.hasBidLeak === false &&
          sfSnap.overflowOk === true,
        JSON.stringify(sfSnap),
      )

      if (opts.screenshotDir) {
        await page.screenshot({ path: path.join(opts.screenshotDir, `storefront-${suffix}.png`) })
      }

      // Verify Welcome gallery swaps out bid templates for Finance panel
      await page.locator('#btn-nav-workroom').click()
      await page.locator('#finance-welcome-panel').waitFor({ state: 'visible', timeout: 5000 })
      const welcomeCheck = await page.evaluate((bidLeaks) => {
        const welcomeText = document.querySelector('#view-welcome')?.textContent || ''
        return {
          panelVisible: !document.querySelector('#finance-welcome-panel')?.classList.contains('hidden'),
          wtgHidden: document.querySelector('#wtg-grid')?.classList.contains('hidden'),
          hasBidLeak: bidLeaks.some((b) => welcomeText.includes(b)),
        }
      }, FORBIDDEN_BID_LEAKS)
      record(
        vp.name,
        'Welcome Gallery: finance starter card + zero bid templates',
        welcomeCheck.panelVisible && welcomeCheck.wtgHidden && !welcomeCheck.hasBidLeak,
        JSON.stringify(welcomeCheck),
      )
      await page.locator('#btn-back-storefront').click()
      await page.locator('#layer-storefront').waitFor({ state: 'visible', timeout: 4000 })

      // ================================================================
      // 2. STARTER PROJECT LOAD + ?project=<id> RELOAD + 0px SIDEBAR
      // ================================================================
      await page.locator('#btn-hero-start').click()
      await page.locator('#view-workroom').waitFor({ state: 'visible', timeout: 10000 })
      await page.waitForTimeout(450)

      const starterUrl = page.url()
      const starterProjectId = new URL(starterUrl).searchParams.get('project') || ''
      const drawerHiddenDefault = await page.locator('#drawer-studio').isHidden()

      if (isMobile && (await page.locator('#workspace-canvas-pane').isHidden())) {
        await page.locator('#btn-open-canvas').click()
      }
      await page.locator('#sheet-workbench').waitFor({ state: 'visible', timeout: 10000 })
      await page.locator('#sheet-kpi-strip').waitFor({ state: 'visible', timeout: 6000 })
      await page.locator('#sheet-kpi-strip').waitFor({ state: 'visible', timeout: 6000 })

      // Reload persistence check
      await page.reload({ waitUntil: 'networkidle' })
      await page.locator('#view-workroom').waitFor({ state: 'visible', timeout: 10000 })
      const reloadedProjectId = new URL(page.url()).searchParams.get('project') || ''
      const drawerHiddenAfterReload = await page.locator('#drawer-studio').isHidden()
      if (isMobile && (await page.locator('#workspace-canvas-pane').isHidden())) {
        await page.locator('#btn-open-canvas').click()
      }
      await page.locator('#sheet-workbench').waitFor({ state: 'visible', timeout: 10000 })
      await page.locator('#sheet-kpi-strip').waitFor({ state: 'visible', timeout: 6000 })

      record(
        vp.name,
        'Starter load + ?project=<id> reload persistence + 0px persistent Space Drawer',
        Boolean(starterProjectId) &&
          starterProjectId === reloadedProjectId &&
          drawerHiddenDefault &&
          drawerHiddenAfterReload,
        `project=${starterProjectId}`,
      )

      // ================================================================
      // 3. EXACT 5 KPI CARDS & MULTI-SHEET TABS
      // ================================================================
      const kpis = await page.evaluate(() => ({
        bankOutflow: document.querySelector('#kpi-bank-outflow .sheet-kpi-value')?.textContent?.trim(),
        invoiceTotal: document.querySelector('#kpi-invoice-total .sheet-kpi-value')?.textContent?.trim(),
        reconciled: document.querySelector('#kpi-reconciled .sheet-kpi-value')?.textContent?.trim(),
        reconciledSub: document.querySelector('#kpi-reconciled .sheet-kpi-sub')?.textContent?.trim(),
        netVariance: document.querySelector('#kpi-net-variance .sheet-kpi-value')?.textContent?.trim(),
        anomalyCount: document.querySelector('#kpi-anomaly-count .sheet-kpi-value')?.textContent?.trim(),
      }))
      const actionColClipCheck = await page.evaluate((mobile) => {
        if (mobile) {
          return {
            ok: true,
            stageRight: 0,
            noteRight: 0,
            innerWidth: window.innerWidth,
            untruncatedIds: true,
          }
        }
        const firstRow = document.querySelector('#sheet-ledger-table tbody tr')
        const stageBtn = firstRow?.querySelector('button.sheet-stage-btn')
        const noteBtn = firstRow?.querySelector('button.sheet-note-btn')
        if (!stageBtn || !noteBtn) {
          return {
            ok: false,
            stageRight: -1,
            noteRight: -1,
            innerWidth: window.innerWidth,
            untruncatedIds: false,
          }
        }
        const stageRect = stageBtn.getBoundingClientRect()
        const noteRect = noteBtn.getBoundingClientRect()
        const idCells = Array.from(
          document.querySelectorAll('#sheet-ledger-table tbody td.col-id, #sheet-ledger-table tbody td.col-ref'),
        ).filter((td) => td.offsetParent !== null)
        const untruncatedIds =
          idCells.length > 0 && idCells.every((td) => td.scrollWidth <= td.clientWidth + 1)
        return {
          ok:
            stageRect.width > 0 &&
            noteRect.width > 0 &&
            stageRect.right <= window.innerWidth - 4 &&
            noteRect.right <= window.innerWidth - 4 &&
            untruncatedIds,
          stageRight: Math.round(stageRect.right),
          noteRight: Math.round(noteRect.right),
          innerWidth: window.innerWidth,
          untruncatedIds,
        }
      }, isMobile)
      record(
        vp.name,
        'All 5 KPI card values match exact fen totals & desktop action/ID columns have zero clipping',
        kpis.bankOutflow === '¥156,191.30' &&
          kpis.invoiceTotal === '¥139,911.30' &&
          kpis.reconciled === '¥96,581.30' &&
          kpis.reconciledSub === '已平账 12 笔' &&
          kpis.netVariance === '+¥16,280.00' &&
          kpis.anomalyCount === '6 项' &&
          actionColClipCheck.ok,
        `${JSON.stringify(kpis)} | stageRight=${actionColClipCheck.stageRight}, noteRight=${actionColClipCheck.noteRight}/${actionColClipCheck.innerWidth}, untruncatedIds=${actionColClipCheck.untruncatedIds}`,
      )

      if (opts.screenshotDir) {
        await page.waitForTimeout(200)
        await page.screenshot({ path: path.join(opts.screenshotDir, `sheet-default-${suffix}.png`) })
      }

      // Multi-sheet tab switching
      await page.locator('#sheet-tabs-bar button[data-sheet-tab-id="invoice"]').click()
      const invRowsCount = await page.locator('#sheet-ledger-table tbody tr').count()
      await page.locator('#sheet-tabs-bar button[data-sheet-tab-id="discrepancy"]').click()
      const discRowsCount = await page.locator('#sheet-ledger-table tbody tr').count()
      await page.locator('#sheet-tabs-bar button[data-sheet-tab-id="bank"]').click()
      const bankRowsCount = await page.locator('#sheet-ledger-table tbody tr').count()
      record(
        vp.name,
        'Multi-sheet tab switching (银行流水明细 / 报销与发票台账 / 对账差异清单)',
        bankRowsCount === 18 && invRowsCount === 17 && discRowsCount === 6,
        `bank=${bankRowsCount}, invoice=${invRowsCount}, discrepancy=${discRowsCount}`,
      )

      // ================================================================
      // 4. FILTER PILLS, SEARCH INPUT & COLUMN SORTING
      // ================================================================
      await page.locator('#sheet-filter-pills button[data-sheet-filter="anomaly"]').click()
      const anomalyFiltered = await page.locator('#sheet-ledger-table tbody tr').count()
      await page.locator('#sheet-filter-pills button[data-sheet-filter="unreconciled"]').click()
      const unreconciledFiltered = await page.locator('#sheet-ledger-table tbody tr').count()
      await page.locator('#sheet-filter-pills button[data-sheet-filter="staged"]').click()
      const emptyStagedText = await page.locator('#sheet-ledger-table tbody tr td').first().textContent()
      await page.locator('#sheet-filter-pills button[data-sheet-filter="all"]').click()

      await page.locator('#sheet-search-input').fill('华东智联')
      const searchFiltered = await page.locator('#sheet-ledger-table tbody tr').count()
      await page.locator('#sheet-search-input').fill('')

      // Sort by amountFen, date (bank tab), and varianceFen (discrepancy tab) on desktop
      // (On <= 720px mobile cards, thead is intentionally hidden in favor of card layout)
      let sortOk = true
      let sortDetail = 'mobile-card-layout'
      if (!isMobile) {
        await page.locator('#sheet-ledger-table th button[data-sort-field="amountFen"]').click()
        const topAmountRow = await page.locator('#sheet-ledger-table tbody tr').first().getAttribute('data-row-id')
        await page.locator('#sheet-ledger-table th button[data-sort-field="date"]').click()
        const topDateRow = await page.locator('#sheet-ledger-table tbody tr').first().getAttribute('data-row-id')

        await page.locator('#sheet-tabs-bar button[data-sheet-tab-id="discrepancy"]').click()
        await page.locator('#sheet-ledger-table th button[data-sort-field="varianceFen"]').click()
        const topVarianceRow = await page.locator('#sheet-ledger-table tbody tr').first().getAttribute('data-row-id')
        await page.locator('#sheet-tabs-bar button[data-sheet-tab-id="bank"]').click()

        sortOk =
          topAmountRow === 'BNK-202612-010' &&
          topDateRow === 'BNK-202612-001' &&
          Boolean(topVarianceRow)
        sortDetail = `${topAmountRow}/${topVarianceRow}/${topDateRow}`
      } else {
        const theadHidden = await page.locator('#sheet-ledger-table thead').isHidden()
        sortOk = theadHidden
      }

      record(
        vp.name,
        'Filter pills, search input, and column sorting (amountFen / varianceFen / date)',
        anomalyFiltered === 6 &&
          unreconciledFiltered === 6 &&
          emptyStagedText?.includes('暂无匹配记录') &&
          searchFiltered === 1 &&
          sortOk,
        `anom=${anomalyFiltered}, unrec=${unreconciledFiltered}, search=${searchFiltered}, sort=${sortDetail}`,
      )

      // ================================================================
      // 5. ROW-LEVEL STAGING (0 AI TURNS) -> STAGED BAR -> SUBMIT CHAT
      // ================================================================
      const postsBeforeStage = eventPostCount
      const stageBtn = page.locator('button[data-stage-row-id="BNK-202612-013"]')
      await stageBtn.click()
      await page.locator('button[data-stage-row-id="BNK-202612-013"].is-staged').waitFor({ state: 'visible', timeout: 5000 })
      await page.locator('#sheet-canvas-staged-bar').waitFor({ state: 'visible', timeout: 5000 })
      const canvasStagedBarText = await page.locator('#sheet-canvas-staged-bar').textContent()
      const canvasSubmitVisible = await page.locator('#sheet-canvas-staged-bar #btn-sheet-staged-submit').isVisible()
      const stagedRowHasNoteBtn = await page
        .locator('tr[data-row-id="BNK-202612-013"] button.sheet-note-btn')
        .isVisible()
      const teamBarViewingLeak = await page.evaluate(() => {
        const teamText = document.querySelector('#live-team-bar')?.textContent || ''
        const fdText = document.querySelector('#frontdesk-status-pill')?.textContent || ''
        return teamText.includes('正在查看') || fdText.includes('正在查看')
      })
      const postsAfterStage = eventPostCount

      await page.locator('#sheet-filter-pills button[data-sheet-filter="staged"]').click()
      const stagedFilterCount = await page.locator('#sheet-ledger-table tbody tr').count()
      await page.locator('#sheet-filter-pills button[data-sheet-filter="all"]').click()

      if (opts.screenshotDir) {
        await page.waitForTimeout(150)
        await page.screenshot({ path: path.join(opts.screenshotDir, `sheet-staged-${suffix}.png`) })
      }

      if (isMobile) {
        await page.locator('#btn-canvas-mobile-back').click()
        await page.waitForTimeout(200)
      }

      await page.locator('#composer-staged-bar').waitFor({ state: 'visible', timeout: 4000 })
      const stagedChipText = await page.locator('#btn-staged-annotations-chip').textContent()
      const duplicateDispatchBtnCount = await page.locator('#composer-staged-bar #btn-staged-dispatch').count()

      // Submit staged context to chat
      await page.locator('#chat-input').fill('请核查已标记的华东智联无票支出')
      await page.locator('#btn-chat-send').click()
      await page.locator('#composer-staged-bar').waitFor({ state: 'hidden', timeout: 5000 })
      await page.waitForTimeout(250)
      const timelineHasDispatch = await page.locator('#timeline').textContent()

      const hasStagedAnns = Array.isArray(lastEventPostBody?.stagedAnnotationIds) && lastEventPostBody.stagedAnnotationIds.length === 1
      const hasTimelineMsg = Boolean(timelineHasDispatch?.includes('华东智联无票支出'))
      record(
        vp.name,
        'Row staging fires 0 AI turns, keeps 备注 & zero coordinator receipt, shows #sheet-canvas-staged-bar & passive #composer-staged-bar, submits & clears',
        postsBeforeStage === postsAfterStage &&
          !teamBarViewingLeak &&
          stagedRowHasNoteBtn &&
          canvasSubmitVisible &&
          Boolean(canvasStagedBarText?.includes('已标待核 1 笔 · BNK-202612-013 · ¥18,500.00')) &&
          stagedFilterCount === 1 &&
          stagedChipText?.includes('已暂存 1 条待核流水') &&
          duplicateDispatchBtnCount === 0 &&
          hasStagedAnns &&
          hasTimelineMsg,
        `postsDeltaOnStage=${postsAfterStage - postsBeforeStage}, viewingLeak=${teamBarViewingLeak}, noteBtn=${stagedRowHasNoteBtn}, stagedFilter=${stagedFilterCount}, canvasSubmit=${canvasSubmitVisible}, dupDispatch=${duplicateDispatchBtnCount}, chip=${stagedChipText}`,
      )

      if (isMobile && (await page.locator('#workspace-canvas-pane').isHidden())) {
        await page.locator('#btn-open-canvas').click()
        await page.locator('#sheet-workbench').waitFor({ state: 'visible', timeout: 6000 })
      }

      // ================================================================
      // 6. UPLOAD REAL .CSV AND .XLSX -> IMMEDIATE RECOMPUTE (NO DOUBLE-COUNT)
      // ================================================================
      const csvPath = path.join(tmpUploadDir, '银行补充流水_2026-12.csv')
      const csvContent =
        '\uFEFF流水号,交易日期,对方户名,摘要,费用科目,支出金额\r\n' +
        'CSV-001,2026-12-10,测试云服务商,月度云费,云服务费,10000.00\r\n' +
        'CSV-002,2026-12-11,办公耗材店,耗材,办公用品,2345.67\r\n'
      await fs.writeFile(csvPath, csvContent, 'utf8')
      await page.locator('#sheet-file-input').setInputFiles(csvPath)
      await page.locator('#kpi-bank-outflow .sheet-kpi-value', { hasText: '¥12,345.67' }).waitFor({
        state: 'visible',
        timeout: 8000,
      })
      const csvKpi = await page.locator('#kpi-bank-outflow .sheet-kpi-value').textContent()
      const csvAnom = await page.locator('#kpi-anomaly-count .sheet-kpi-value').textContent()

      // Build multi-sheet .xlsx including decoy 对账汇总 sheet + formula-like string to verify neutralization on CSV export
      const xlsxBytes = await buildXlsxWorkbookBuffer([
        {
          name: '对账汇总',
          rows: [
            ['指标', '金额'],
            ['干扰项不应重复统计', { value: 999999, type: 'currency' }],
          ],
        },
        {
          name: '银行流水明细',
          rows: [
            ['流水号', '交易日期', '对方户名', '摘要', '费用科目', '支出金额'],
            ['X-BNK-1', '2026-12-08', '上海示例科技', '=SUM(A1)', '软件服务费', { value: 8000, type: 'currency' }],
            ['X-BNK-2', '2026-12-09', '无票餐饮', '商务接待', '业务招待费', { value: 880, type: 'currency' }],
          ],
        },
        {
          name: '报销与发票台账',
          rows: [
            ['报销单号', '开票日期', '收款方', '费用说明', '费用科目', '含税金额', '不含税金额', '税额', '税率', '发票号码'],
            ['X-INV-1', '2026-12-08', '上海示例科技', '=SUM(A1)', '软件服务费', { value: 8000, type: 'currency' }, { value: 7547.17, type: 'currency' }, { value: 452.83, type: 'currency' }, '6%', 'FP-X-001'],
          ],
        },
      ])
      const xlsxPath = path.join(tmpUploadDir, '月度复核对账工作簿.xlsx')
      await fs.writeFile(xlsxPath, xlsxBytes)
      await page.locator('#sheet-file-input').setInputFiles(xlsxPath)
      await page.locator('#kpi-bank-outflow .sheet-kpi-value', { hasText: '¥8,880.00' }).waitFor({
        state: 'visible',
        timeout: 8000,
      })
      const xlsxBank = await page.locator('#kpi-bank-outflow .sheet-kpi-value').textContent()
      const xlsxInv = await page.locator('#kpi-invoice-total .sheet-kpi-value').textContent()
      const xlsxVar = await page.locator('#kpi-net-variance .sheet-kpi-value').textContent()
      const xlsxAnom = await page.locator('#kpi-anomaly-count .sheet-kpi-value').textContent()

      record(
        vp.name,
        'Upload real .csv & .xlsx -> immediate KPI recompute with zero double-counting',
        csvKpi === '¥12,345.67' &&
          csvAnom === '2 项' &&
          xlsxBank === '¥8,880.00' &&
          xlsxInv === '¥8,000.00' &&
          xlsxVar === '+¥880.00' &&
          xlsxAnom === '1 项',
        `csv=${csvKpi}/${csvAnom}, xlsx=${xlsxBank}/${xlsxInv}/${xlsxVar}/${xlsxAnom}`,
      )

      // ================================================================
      // 7. EXPORT .CSV (UTF-8 BOM + NEUTRALIZED) & .XLSX (VALID ZIP/OOXML)
      // ================================================================
      const [csvDownload] = await Promise.all([
        page.waitForEvent('download'),
        page.locator('#btn-sheet-export-csv').click(),
      ])
      const dlCsvBytes = await readDownloadBytes(csvDownload)
      const hasUtf8Bom =
        dlCsvBytes.length >= 3 &&
        dlCsvBytes[0] === 0xef &&
        dlCsvBytes[1] === 0xbb &&
        dlCsvBytes[2] === 0xbf
      const parsedDlCsv = parseCsvBuffer(dlCsvBytes)
      const hasNeutralizedFormula = parsedDlCsv.some((r) => r.some((cell) => cell === "'=SUM(A1)"))

      const [xlsxDownload] = await Promise.all([
        page.waitForEvent('download'),
        page.locator('#btn-sheet-export-xlsx').click(),
      ])
      const dlXlsxBytes = await readDownloadBytes(xlsxDownload)
      const hasZipSig =
        dlXlsxBytes.length > 4 &&
        dlXlsxBytes[0] === 0x50 &&
        dlXlsxBytes[1] === 0x4b &&
        dlXlsxBytes[2] === 0x03 &&
        dlXlsxBytes[3] === 0x04
      const parsedDlXlsx = await parseXlsxBuffer(dlXlsxBytes)
      record(
        vp.name,
        'Export .csv (UTF-8 BOM + formula neutralized) & .xlsx (valid ZIP parseable via parseXlsxBuffer)',
        hasUtf8Bom &&
          hasNeutralizedFormula &&
          hasZipSig &&
          parsedDlXlsx.sheets.map((s) => s.name).join(',') === '对账汇总,银行流水明细,报销与发票台账,对账差异清单',
        `csvBytes=${dlCsvBytes.length}, xlsxBytes=${dlXlsxBytes.length}, sheets=${parsedDlXlsx.sheets.length}`,
      )

      // ================================================================
      // 8. ON-DEMAND SPACE DRAWER OPEN & CLOSE (0px WHEN CLOSED)
      // ================================================================
      const closedBefore = await page.locator('#drawer-studio').isHidden()
      await page.locator('#btn-canvas-space-tree').click()
      await page.locator('#drawer-studio').waitFor({ state: 'visible', timeout: 5000 })
      const drawerTabCount = await page.locator('#studio-drawer-tabs button').count()
      const drawerText = await page.locator('#drawer-studio').textContent()
      const leaksInDrawer = await scanDomLeaks(page)

      if (opts.screenshotDir) {
        await page.waitForTimeout(200)
        await page.screenshot({ path: path.join(opts.screenshotDir, `space-drawer-${suffix}.png`) })
      }

      await page.locator('#btn-close-studio').click()
      await page.locator('#drawer-studio').waitFor({ state: 'hidden', timeout: 4000 })
      const closedAfter = await page.locator('#drawer-studio').isHidden()

      record(
        vp.name,
        'Space Drawer: 0px persistent when closed, opens with 项目空间/共享空间 & zero leaks',
        closedBefore &&
          closedAfter &&
          drawerTabCount >= 2 &&
          drawerText?.includes('月度复核对账工作簿.xlsx') &&
          leaksInDrawer.length === 0,
        `tabs=${drawerTabCount}, leaks=${leaksInDrawer.join(',') || 'none'}`,
      )

      // ================================================================
      // 9. COMPANY SHARED MONTHLY PASS + blocked_member_limit ISOLATION
      // ================================================================
      const tag = `${suffix}_${Date.now()}`
      const adminUsername = `fin_admin_${tag}`
      const memberAUsername = `fin_mema_${tag}`
      const memberBUsername = `fin_memb_${tag}`

      async function registerUserSession(username, displayName) {
        const res = await fetch(`${baseUrl}/api/container/v1/auth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, name: displayName, password: 'FinPass1234!' }),
        })
        if (res.status !== 201) {
          throw new Error(`Register ${username} failed: ${res.status} ${await res.text()}`)
        }
        const json = await res.json()
        const cookie = (res.headers.get('set-cookie') || '').split(';')[0]
        return { subject: json.subject, cookie }
      }

      const adminSess = await registerUserSession(adminUsername, '财务总监')
      const memberASess = await registerUserSession(memberAUsername, '会计甲')
      const memberBSess = await registerUserSession(memberBUsername, '会计乙')

      const orgRes = await fetch(`${baseUrl}/api/container/v1/billing/organizations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminSess.cookie },
        body: JSON.stringify({ name: '华东财务共享中心' }),
      })
      const { organization } = await orgRes.json()

      await fetch(`${baseUrl}/api/container/v1/billing/organizations/${organization.id}/topup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminSess.cookie },
        body: JSON.stringify({ amountCredits: 50_000, reason: '企业月卡预存' }),
      })
      await fetch(`${baseUrl}/api/container/v1/billing/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminSess.cookie },
        body: JSON.stringify({ planId: 'team_monthly', billingAccountId: organization.id }),
      })
      await fetch(`${baseUrl}/api/container/v1/billing/organizations/${organization.id}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminSess.cookie },
        body: JSON.stringify({ subject: memberASess.subject, displayName: '会计甲', role: 'member', monthlyTokenLimit: null }),
      })
      await fetch(`${baseUrl}/api/container/v1/billing/organizations/${organization.id}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminSess.cookie },
        body: JSON.stringify({ subject: memberBSess.subject, displayName: '会计乙', role: 'member', monthlyTokenLimit: 40_000 }),
      })

      for (const sess of [memberASess, memberBSess]) {
        await fetch(`${baseUrl}/api/container/v1/billing/context`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sess.cookie },
          body: JSON.stringify({ billingAccountId: organization.id }),
        })
      }

      const projARes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: memberASess.cookie },
        body: JSON.stringify({ title: '会计甲月度对账', workflowMode: 'direct', intakeData: { entry: 'finance_starter' } }),
      })
      const projA = (await projARes.json()).project
      createdProjectIds.add(projA.id)

      const projBRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: memberBSess.cookie },
        body: JSON.stringify({ title: '华东运营中心12月资金与报销对账', workflowMode: 'direct', intakeData: { entry: 'finance_starter' } }),
      })
      const projB = (await projBRes.json()).project
      createdProjectIds.add(projB.id)

      // Authenticate browser context as Member B BEFORE cap is exhausted, open projB, type draft
      await page.evaluate(
        async ({ username }) => {
          const res = await fetch('/api/container/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            credentials: 'same-origin',
            body: JSON.stringify({ username, password: 'FinPass1234!' }),
          })
          if (!res.ok) throw new Error(`Browser login failed: ${res.status}`)
        },
        { username: memberBUsername },
      )

      await page.goto(`${baseUrl}/?project=${encodeURIComponent(projB.id)}`, { waitUntil: 'networkidle' })
      await page.locator('#chat-input').waitFor({ state: 'visible', timeout: 8000 })

      if (isMobile && (await page.locator('#workspace-canvas-pane').isVisible())) {
        await page.locator('#btn-canvas-mobile-back').click()
        await page.waitForTimeout(200)
      }

      // Exhaust Member B's personal monthly cap via Bridge usage report
      const reportRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${projB.id}/usage`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${opts.bridgeToken}`,
        },
        body: JSON.stringify({
          idempotencyKey: `audit_cap_${tag}`,
          inputTokens: 40_000,
          outputTokens: 0,
        }),
      })
      if (!reportRes.ok) {
        throw new Error(`Usage report failed: ${reportRes.status} ${await reportRes.text()}`)
      }

      // Live SSE updates #quota-banner[data-state="blocked"] & disables composer without any bogus retry bar
      await page.locator('#quota-banner[data-state="blocked"]').waitFor({ state: 'visible', timeout: 8000 })
      await page.waitForTimeout(200)

      // Verify backend enforces 403 member_monthly_limit_reached if an API call is attempted
      expectingQuota403 = true
      const blockedApiCheck = await page.evaluate(async (pid) => {
        const res = await fetch(`/api/container/v1/projects/${encodeURIComponent(pid)}/events`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ body: '超出个人月限额后发起对账' }),
        })
        const json = await res.json().catch(() => ({}))
        return { status: res.status, code: json?.error?.code || '' }
      }, projB.id)
      expectingQuota403 = false

      const bannerText = await page.locator('#quota-banner').textContent()
      const retryHidden = await page.locator('#composer-retry-bar').isHidden()
      const inputDisabled = await page.locator('#chat-input').isDisabled()
      const inputPlaceholder = await page.locator('#chat-input').getAttribute('placeholder')

      const bannerClearOfMessages = await page.evaluate(() => {
        const scroller = document.querySelector('#timeline-scroll') || document.querySelector('#chat-messages')
        if (scroller) scroller.scrollTop = 0
        const banner = document.querySelector('#quota-banner')
        const firstMsg = document.querySelector('#timeline .event-card, #timeline .msg-row, #timeline > *')
        if (!banner || !firstMsg) return true
        const bRect = banner.getBoundingClientRect()
        const mRect = firstMsg.getBoundingClientRect()
        return mRect.top >= bRect.bottom - 1
      })

      if (opts.screenshotDir) {
        await page.waitForTimeout(150)
        await page.screenshot({ path: path.join(opts.screenshotDir, `blocked-member-limit-${suffix}.png`) })
      }

      // Verify .csv and .xlsx export STILL work when blocked_member_limit!
      if (isMobile && (await page.locator('#workspace-canvas-pane').isHidden())) {
        await page.locator('#btn-open-canvas').click()
        await page.locator('#sheet-workbench').waitFor({ state: 'visible', timeout: 6000 })
      }
      const [blockedCsvDl] = await Promise.all([
        page.waitForEvent('download'),
        page.locator('#btn-sheet-export-csv').click(),
      ])
      const blockedCsvBytes = await readDownloadBytes(blockedCsvDl)
      const [blockedXlsxDl] = await Promise.all([
        page.waitForEvent('download'),
        page.locator('#btn-sheet-export-xlsx').click(),
      ])
      const blockedXlsxBytes = await readDownloadBytes(blockedXlsxDl)

      // Member A (same org team_monthly pool) remains 100% unaffected!
      const memberAEventRes = await fetch(`${baseUrl}/api/container/v1/projects/${projA.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: memberASess.cookie },
        body: JSON.stringify({ body: '会计甲正常运行月度对账' }),
      })

      record(
        vp.name,
        'blocked_member_limit: #quota-banner[data-state="blocked"], zero retry bar, exports still work, colleague unaffected',
        Boolean(bannerText?.includes('个人月限额已达上限')) &&
          Boolean(inputPlaceholder?.includes('个人限额已达上限')) &&
          bannerClearOfMessages &&
          blockedApiCheck.status === 403 &&
          blockedApiCheck.code === 'member_monthly_limit_reached' &&
          retryHidden &&
          inputDisabled &&
          blockedCsvBytes.length > 10 &&
          blockedXlsxBytes[0] === 0x50 &&
          blockedXlsxBytes[1] === 0x4b &&
          memberAEventRes.status === 201,
        `retryHidden=${retryHidden}, disabled=${inputDisabled}, bannerClear=${bannerClearOfMessages}, api=${blockedApiCheck.status}/${blockedApiCheck.code}, csv=${blockedCsvBytes.length}, xlsx=${blockedXlsxBytes.length}, memberA=${memberAEventRes.status}`,
      )

      // ================================================================
      // 10. MOBILE OVERFLOW, DOM LEAKS & CONSOLE/PAGE/HTTP HYGIENE
      // ================================================================
      const overflowOk = await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth + 1,
      )
      const finalLeaks = await scanDomLeaks(page)

      record(
        vp.name,
        'Zero horizontal overflow, zero internal DOM leaks, zero console/page/unexpected HTTP errors',
        overflowOk &&
          finalLeaks.length === 0 &&
          pageErrors.length === 0 &&
          badHttpResponses.length === 0,
        `overflowOk=${overflowOk}, leaks=${finalLeaks.join(',') || 'none'}, pageErrors=${pageErrors.length}, badHttp=${badHttpResponses.join(' ; ') || 'none'}`,
      )
    } finally {
      await fs.rm(tmpUploadDir, { recursive: true, force: true }).catch(() => {})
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
  console.log(
    `\n=== FINANCE-COPILOT AUDIT SUMMARY: ${results.length - failed.length}/${results.length} PASSED, ${failed.length} FAILED ===`,
  )
  for (const f of failed) {
    console.log(`  FAIL [${f.vp}] ${f.name}: ${f.detail}`)
  }
  if (failed.length > 0) {
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error('Finance-copilot audit crashed:', err)
  process.exitCode = 1
})
