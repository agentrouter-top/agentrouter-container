#!/usr/bin/env node
// Exhaustive "Click Every Single Interactive Control" Playwright Audit
// Runs at BOTH 1440x900 (desktop) and 390x844 (mobile) against either:
//   - Local PGlite Container Runtime (`--local`, default)
//   - Any live deployment URL (`--url https://...`) — uses isolated fresh guest sessions and purges
//     every disposable test project created by this script at the end.
//
// Usage:
//   node apps/container-runtime/scripts/interactive-audit.mjs [--local | --url <baseUrl>]

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.resolve(__dirname, '..')
const repoRoot = path.resolve(appDir, '..', '..')
const require = createRequire(import.meta.url)

function parseArgs(argv) {
  const opts = { url: '', playwrightPath: '', executablePath: '', screenshotDir: '' }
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
  throw new Error(
    'Unable to resolve playwright module. Install playwright or pass --playwright <path>.',
  )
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
    // ignore on non-Windows / default playwright install
  }
  return undefined
}

const SAMPLE_PNG_BUF = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mNk+M9QzwAEjDAGACCKAoFFr0wRAAAAAElFTkSuQmCC',
  'base64',
)
const SAMPLE_PDF_BUF = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/MediaBox[0 0 300 200]/Parent 2 0 R/Resources<</Font<</F1 4 0 R>>>>/Contents 5 0 R>>endobj\n4 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n5 0 obj<</Length 44>>stream\nBT /F1 18 Tf 40 120 Td (Hello PDF Audit) Tj ET\nendstream\nendobj\nxref\n0 6\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n0000000241 00000 n \n0000000309 00000 n \ntrailer<</Size 6/Root 1 0 R>>\nstartxref\n403\n%%EOF\n',
  'utf-8',
)

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const isLocal = !opts.url
  const { chromium } = await resolvePlaywright(opts.playwrightPath)
  const executablePath = await resolveChromeExecutable(opts.executablePath)

  const { markdownToDocxBuffer } = await import(
    pathToFileURL(path.join(appDir, 'server', 'docx-export.ts')).href
  )
  const sampleDocxBuf = await markdownToDocxBuffer({
    markdown: '# 示例 Word 附件\n\n这是用于交互审计测试的 Word 文档正文段落。',
    title: '示例附件',
  })

  let baseUrl = opts.url
  let localCleanup = null
  let bridgeToken = ''

  if (isLocal) {
    process.env.PG_POOL_MAX = '1'
    const { PGlite } = await import(
      pathToFileURL(path.join(repoRoot, 'node_modules/@electric-sql/pglite/dist/index.js')).href
    )
    const { PGLiteSocketServer } = await import(
      pathToFileURL(path.join(repoRoot, 'node_modules/@electric-sql/pglite-socket/dist/index.js'))
        .href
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
    const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ar-interactive-audit-'))
    bridgeToken = 'brg_interactive_audit_secret'

    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: bridgeToken,
      AUTH_MODE: 'local_account',
      CONTAINER_RECIPE: 'bid-delivery-v1',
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

  if (opts.screenshotDir) {
    await fs.mkdir(opts.screenshotDir, { recursive: true })
  }
  console.log(`Target: ${baseUrl} (${isLocal ? 'local PGlite' : 'live deployment'})`)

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
    let expectingAbortedNetwork = false

    page.on('pageerror', (e) => pageErrors.push(`pageerror: ${e.message}`))
    page.on('console', (m) => {
      if (m.type() === 'error') {
        if (expectingAbortedNetwork && /ERR_FAILED/i.test(m.text())) return
        pageErrors.push(`console.error: ${m.text()}`)
      }
    })
    page.on('response', async (res) => {
      try {
        if (
          res.request().method() === 'POST' &&
          /\/api\/container\/v1\/projects$/.test(new URL(res.url()).pathname) &&
          res.status() === 201
        ) {
          const json = await res.json()
          if (json?.project?.id) createdProjectIds.add(json.project.id)
        }
      } catch {
        // ignore
      }
    })
    await page.addInitScript(() => {
      window.__printCalledCount = 0
      window.print = () => {
        window.__printCalledCount += 1
      }
    })

    try {
      await page.goto(baseUrl, { waitUntil: 'networkidle' })

      // ================================================================
      // 1. STOREFRONT — NEW USER JOURNEY (0 projects)
      // ================================================================
      const newUserHero = await page.evaluate(() => ({
        navCta: document.querySelector('#btn-nav-workroom')?.textContent?.trim(),
        navNewHidden: document.querySelector('#btn-nav-new-project')?.classList.contains('hidden'),
        heroPrimary: document.querySelector('#btn-hero-start')?.textContent?.trim(),
        heroNewHidden: document.querySelector('#btn-hero-new-project')?.classList.contains('hidden'),
        heroCasesHidden: document.querySelector('#btn-hero-cases')?.classList.contains('hidden'),
        resumeHidden: document.querySelector('#sf-resume-section')?.classList.contains('hidden'),
      }))
      record(
        vp.name,
        'Storefront New User: conversion Hero + hidden resume strip',
        newUserHero.navCta === '进入工作间' &&
          newUserHero.navNewHidden === true &&
          newUserHero.heroPrimary === '发起项目需求' &&
          newUserHero.heroNewHidden === true &&
          newUserHero.heroCasesHidden === false &&
          newUserHero.resumeHidden === true,
        JSON.stringify(newUserHero),
      )

      // 3D stage step buttons
      await page.locator('#tw-steps .stage-step-btn').nth(2).click()
      await page.waitForTimeout(150)
      const beat = await page.locator('#hero-teamwork-stage').getAttribute('data-beat')
      record(vp.name, 'Storefront: 3D stage step button switches beat', beat === '2', `beat=${beat}`)

      // Hero cases scroll CTA & Brand logo scroll-to-top
      const beforeY = await page.evaluate(() => window.scrollY)
      await page.locator('#btn-hero-cases').click()
      await page.waitForTimeout(550)
      const afterCasesY = await page.evaluate(() => window.scrollY)
      await page.locator('a.sf-brand').click()
      await page.waitForTimeout(550)
      const afterBrandY = await page.evaluate(() => window.scrollY)
      record(
        vp.name,
        'Storefront: Hero cases scroll down & Brand logo scroll top',
        afterCasesY > beforeY + 120 && afterBrandY < afterCasesY,
        `scrollY ${beforeY} -> ${afterCasesY} -> ${afterBrandY}`,
      )

      // Category filter tabs
      const allCount = await page.locator('#cosmos-grid .cosmos-item').count()
      await page.locator('#cosmos-filters .cosmos-filter-tab[data-category="medical"]').click()
      await page.waitForTimeout(120)
      const medCount = await page.locator('#cosmos-grid .cosmos-item').count()
      await page.locator('#cosmos-filters .cosmos-filter-tab[data-category="all"]').click()
      await page.waitForTimeout(120)
      const resetCount = await page.locator('#cosmos-grid .cosmos-item').count()
      record(
        vp.name,
        'Storefront: Category filter tabs',
        allCount === 8 && medCount > 0 && medCount < allCount && resetCount === 8,
        `all=${allCount}, med=${medCount}, reset=${resetCount}`,
      )

      // Case Modal open -> X close -> reopen -> backdrop close -> reopen -> Escape close
      await page.locator('#cosmos-grid .cosmos-item').first().click()
      await page.locator('#case-modal').waitFor({ state: 'visible', timeout: 4000 })
      const modalTitle = await page.locator('#case-modal-title').textContent()
      await page.locator('#btn-close-case-modal').click()
      const closedX = await page.locator('#case-modal').isHidden()

      await page.locator('#cosmos-grid .cosmos-item').nth(1).click()
      await page.locator('#case-modal').waitFor({ state: 'visible', timeout: 4000 })
      await page.locator('.case-modal-backdrop').click({ position: { x: 8, y: 8 }, force: true })
      const closedBackdrop = await page.locator('#case-modal').isHidden()

      await page.locator('#cosmos-grid .cosmos-item').nth(2).click()
      await page.locator('#case-modal').waitFor({ state: 'visible', timeout: 4000 })
      await page.keyboard.press('Escape')
      const closedEsc = await page.locator('#case-modal').isHidden()
      record(
        vp.name,
        'Storefront: Case modal open & close (X / backdrop / Escape)',
        Boolean(modalTitle) && closedX && closedBackdrop && closedEsc,
        `X=${closedX}, backdrop=${closedBackdrop}, Esc=${closedEsc}`,
      )

      // Hero start -> Welcome gallery -> first-class Blank Project card above the fold -> filters -> quick upload <-> back -> storefront
      await page.locator('#btn-hero-start').click()
      await page.locator('#view-welcome').waitFor({ state: 'visible', timeout: 4000 })
      if (opts.screenshotDir) {
        await page.screenshot({ path: path.join(opts.screenshotDir, `welcome-blank-${vp.name}.png`) })
      }
      const wtgAllTemplates = await page.locator('#wtg-grid .wtg-card[data-template-id]').count()
      const blankAboveFoldAll = await page.evaluate((vpHeight) => {
        const firstCard = document.querySelector('#wtg-grid .wtg-card')
        const blankCard = document.querySelector('#btn-wtg-card-blank')
        const headerBtn = document.querySelector('#btn-wtg-new-blank')
        const cardRect = blankCard?.getBoundingClientRect()
        const headerRect = headerBtn?.getBoundingClientRect()
        return {
          isFirstSlot: firstCard === blankCard,
          cardVisibleAboveFold: Boolean(
            cardRect && cardRect.width > 0 && cardRect.height > 0 && cardRect.top >= 0 && cardRect.bottom <= vpHeight,
          ),
          headerBtnVisibleAboveFold: Boolean(
            headerRect && headerRect.width > 0 && headerRect.height > 0 && headerRect.top >= 0 && headerRect.bottom <= vpHeight,
          ),
          cardTop: Math.round(cardRect?.top ?? -1),
          cardBottom: Math.round(cardRect?.bottom ?? -1),
        }
      }, vp.height)
      await page.locator('#wtg-filters .wtg-filter-pill[data-wtg-category="gov"]').click()
      const wtgGovTemplates = await page.locator('#wtg-grid .wtg-card[data-template-id]').count()
      const blankPresentInGov = await page.locator('#wtg-grid .wtg-card').first().evaluate((node) => node.id === 'btn-wtg-card-blank')
      await page.locator('#wtg-filters .wtg-filter-pill[data-wtg-category="all"]').click()
      await page.locator('#btn-welcome-quick-upload').click()
      const quickVis = await page.locator('#view-quick-upload').isVisible()
      await page.locator('#btn-quick-back').click()
      const backWelcome = await page.locator('#view-welcome').isVisible()
      await page.locator('#btn-back-storefront').click()
      const backSf = await page.locator('#layer-storefront').isVisible()
      const headerOk = vp.width > 720 ? blankAboveFoldAll.headerBtnVisibleAboveFold : true
      record(
        vp.name,
        'Welcome Gallery & Navigation: Blank Project first-slot above fold across filters, quick-upload back, storefront back',
        wtgAllTemplates === 8 &&
          wtgGovTemplates > 0 &&
          wtgGovTemplates < 8 &&
          blankAboveFoldAll.isFirstSlot &&
          blankAboveFoldAll.cardVisibleAboveFold &&
          headerOk &&
          blankPresentInGov &&
          quickVis &&
          backWelcome &&
          backSf,
        `templates=${wtgAllTemplates}, gov=${wtgGovTemplates}, firstSlot=${blankAboveFoldAll.isFirstSlot}, aboveFold=${blankAboveFoldAll.cardVisibleAboveFold} (${blankAboveFoldAll.cardTop}-${blankAboveFoldAll.cardBottom}px/${vp.height}px), headerOk=${headerOk}, inGov=${blankPresentInGov}`,
      )

      // ================================================================
      // 2. LAUNCH TEMPLATE INTO WORKROOM & CANVAS
      // ================================================================
      await page.locator('#cosmos-grid .cosmos-item').first().click()
      await page.locator('#btn-case-use-template').waitFor({ state: 'visible', timeout: 4000 })
      await page.locator('#btn-case-use-template').click()
      await page.locator('#view-workroom').waitFor({ state: 'visible', timeout: 10000 })
      await page.waitForTimeout(800)

      const firstProjectUrl = page.url()
      const hasProjectParam = new URL(firstProjectUrl).searchParams.has('project')
      record(
        vp.name,
        'Workroom: URL deep-link reflects ?project=<id>',
        hasProjectParam,
        firstProjectUrl,
      )

      if (!(await page.locator('#workspace-canvas-pane').isVisible())) {
        await page.locator('.template-launch-card').click()
        await page.locator('#workspace-canvas-pane').waitFor({ state: 'visible', timeout: 6000 })
      }
      await page.locator('.doc-paper-viewport').waitFor({ state: 'visible', timeout: 10000 })
      await page.waitForTimeout(400)

      // ================================================================
      // 3. CANVAS TOC (SIDEBAR CLICKS + SCROLL SPY + IN-DOC TOC + MOBILE OVERLAY)
      // ================================================================
      const tocRail = page.locator('.doc-toc-rail')
      if (!(await tocRail.isVisible())) {
        await page.locator('#btn-canvas-toc').click()
        await tocRail.waitFor({ state: 'visible', timeout: 3000 })
      }

      async function waitForViewportScrollToSettle(maxMs = 2500) {
        const deadline = Date.now() + maxMs
        let last = -1
        let stableTicks = 0
        while (Date.now() < deadline) {
          const cur = await page.evaluate(() => Math.round(document.querySelector('.doc-paper-viewport')?.scrollTop ?? -1))
          if (cur === last && cur >= 0) {
            stableTicks += 1
            if (stableTicks >= 3) return cur
          } else {
            stableTicks = 0
            last = cur
          }
          await page.waitForTimeout(80)
        }
        return last
      }

      // Verify collapsible chapter-first TOC view: long tenders start cleanly collapsed (not all 64 rows dumped at once)
      const initialTocStats = await page.evaluate(() => {
        const items = Array.from(document.querySelectorAll('.doc-toc-item'))
        const visibleCount = items.filter((el) => el.offsetParent !== null).length
        const expandBtn = document.querySelector('.doc-toc-expand-btn')
        return {
          total: items.length,
          visibleCount,
          expandLabel: expandBtn?.textContent?.trim() || '',
          expandHidden: expandBtn ? expandBtn.classList.contains('hidden') : true,
        }
      })
      record(
        vp.name,
        'Canvas TOC Collapsible View: starts clean with chapters & expand-all toggle',
        initialTocStats.total > 20 &&
          initialTocStats.visibleCount < initialTocStats.total &&
          !initialTocStats.expandHidden &&
          initialTocStats.expandLabel === '展开全部',
        JSON.stringify(initialTocStats),
      )

      // Click 3 distinct headings: chapter H1 (#7) directly in collapsed view, then expand all and click mid H2 (#22) & deep H3 (#48)
      const tocCount = await page.locator('.doc-toc-item').count()
      const checkIndices = [7, Math.min(tocCount - 5, 22), Math.min(tocCount - 2, 48)]
      const jumpDeltas = []
      let allJumpsOk = true
      let expandedAllForDeepChecks = false
      for (let step = 0; step < checkIndices.length; step += 1) {
        const idx = checkIndices[step]
        if (!(await tocRail.isVisible())) {
          await page.locator('#btn-canvas-toc').click()
          await tocRail.waitFor({ state: 'visible', timeout: 3000 })
        }
        if (step === 1 && !expandedAllForDeepChecks) {
          await page.locator('.doc-toc-expand-btn').click()
          await page.waitForTimeout(150)
          expandedAllForDeepChecks = true
        }
        const beforeTop = await page.evaluate(() => Math.round(document.querySelector('.doc-paper-viewport')?.scrollTop ?? -1))
        const tocBtn = page.locator('.doc-toc-item').nth(idx)
        const label = (await tocBtn.textContent())?.trim()
        await tocBtn.click()
        await page.waitForTimeout(200)
        await waitForViewportScrollToSettle(2600)
        const snap = await page.evaluate((targetIdx) => {
          const vpEl = document.querySelector('.doc-paper-viewport')
          const headings = document.querySelectorAll('.doc-tiptap-host h1, .doc-tiptap-host h2, .doc-tiptap-host h3')
          const h = headings[targetIdx]
          const relTop = h && vpEl ? Math.round(h.getBoundingClientRect().top - vpEl.getBoundingClientRect().top) : null
          const activeIdx = Array.from(document.querySelectorAll('.doc-toc-item')).findIndex((b) =>
            b.classList.contains('is-active'),
          )
          const hasFocusPulse = Boolean(h?.classList.contains('is-anchor-focus'))
          return {
            scrollTop: Math.round(vpEl?.scrollTop ?? -1),
            relTop,
            activeIdx,
            hasFocusPulse,
          }
        }, idx)
        const ok =
          snap.scrollTop > 200 &&
          Math.abs(snap.scrollTop - beforeTop) > 200 &&
          snap.relTop !== null &&
          snap.relTop >= 0 &&
          snap.relTop <= 100 &&
          snap.activeIdx === idx
        if (!ok) allJumpsOk = false
        jumpDeltas.push(`#${idx}(${label?.slice(0, 12)}):${beforeTop}->${snap.scrollTop}(rel=${snap.relTop},act=${snap.activeIdx})`)
      }
      if (expandedAllForDeepChecks && (await tocRail.isVisible())) {
        const collapseBtn = page.locator('.doc-toc-expand-btn')
        if ((await collapseBtn.textContent())?.trim() === '收起子节') {
          await collapseBtn.click()
          await page.waitForTimeout(120)
        }
      }
      record(
        vp.name,
        'Canvas TOC Sidebar: clicking H1/H2/H3 scrolls accurately & activates item',
        allJumpsOk,
        jumpDeltas.join(' | '),
      )

      // Manual scroll -> scroll spy updates active TOC accurately
      const spyRes = await page.evaluate(async () => {
        const vpEl = document.querySelector('.doc-paper-viewport')
        const headings = Array.from(document.querySelectorAll('.doc-tiptap-host h1, .doc-tiptap-host h2, .doc-tiptap-host h3'))
        const probeIdx = Math.min(headings.length - 5, 18)
        const target = headings[probeIdx]
        const vpRect = vpEl.getBoundingClientRect()
        const tRect = target.getBoundingClientRect()
        const exactTop = Math.max(0, Math.round(vpEl.scrollTop + (tRect.top - vpRect.top) - 20))
        // Simulate real user wheel gesture so any TOC arrival lock clears immediately
        vpEl.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true }))
        vpEl.scrollTo({ top: exactTop, behavior: 'instant' })
        vpEl.dispatchEvent(new Event('scroll'))
        await new Promise((r) => setTimeout(r, 200))
        const activeIdx = Array.from(document.querySelectorAll('.doc-toc-item')).findIndex((b) =>
          b.classList.contains('is-active'),
        )
        return { probeIdx, activeIdx, scrollTop: Math.round(vpEl.scrollTop) }
      })
      record(
        vp.name,
        'Canvas TOC Scroll Spy: manual scroll updates active item accurately',
        Math.abs(spyRes.activeIdx - spyRes.probeIdx) <= 1,
        `probe=#${spyRes.probeIdx}, active=#${spyRes.activeIdx}, scrollTop=${spyRes.scrollTop}`,
      )

      // Mobile TOC overlay click-outside dismiss
      if (vp.width < 1024) {
        await page.locator('#btn-canvas-toc').click()
        await tocRail.waitFor({ state: 'visible', timeout: 3000 })
        await page.locator('.doc-paper-viewport').click({ position: { x: vp.width - 20, y: 200 } })
        await page.waitForTimeout(200)
        const closedOutside = await tocRail.isHidden()
        record(vp.name, 'Canvas Mobile TOC: tap outside dismisses overlay', closedOutside)
      }

      // In-Document TOC (.tender-toc-block li) click jumps to matching body chapter!
      const inDocLocator = page.locator('.tender-toc-block li > p', { hasText: '第3章' }).first()
      if ((await inDocLocator.count()) > 0) {
        const beforeInDoc = await page.evaluate(() => {
          const vpEl = document.querySelector('.doc-paper-viewport')
          const p = Array.from(document.querySelectorAll('.tender-toc-block li > p')).find((el) =>
            (el.textContent || '').includes('第3章'),
          )
          if (!vpEl || !p) return null
          const vpRect = vpEl.getBoundingClientRect()
          const pRect = p.getBoundingClientRect()
          const top = Math.max(0, Math.round(vpEl.scrollTop + (pRect.top - vpRect.top) - 120))
          vpEl.scrollTo({ top, behavior: 'instant' })
          return { text: p.textContent?.trim(), beforeTop: Math.round(vpEl.scrollTop) }
        })
        await page.waitForTimeout(150)
        await inDocLocator.click()
        await page.waitForTimeout(200)
        await waitForViewportScrollToSettle(2600)
        const inDocAfter = await page.evaluate(() => {
          const vpEl = document.querySelector('.doc-paper-viewport')
          const activeTxt = document.querySelector('.doc-toc-item.is-active')?.textContent?.trim() || ''
          return { afterTop: Math.round(vpEl?.scrollTop ?? -1), activeTxt }
        })
        const jumped =
          Boolean(beforeInDoc) &&
          inDocAfter.afterTop > beforeInDoc.beforeTop + 1500 &&
          inDocAfter.activeTxt.includes('第3章')
        record(
          vp.name,
          'Canvas In-Doc TOC (.tender-toc-block): click jumps smoothly to chapter',
          jumped,
          `"${beforeInDoc?.text?.slice(0, 18)}" scrollTop ${beforeInDoc?.beforeTop} -> ${inDocAfter.afterTop}, active="${inDocAfter.activeTxt}"`,
        )
      } else {
        record(vp.name, 'Canvas In-Doc TOC (.tender-toc-block)', false, 'toc block not found')
      }

      // ================================================================
      // 4. PLACEHOLDER PILL CLICK & QUOTE BAR
      // ================================================================
      await page.evaluate(() => {
        document.querySelector('.doc-paper-viewport')?.scrollTo({ top: 0, behavior: 'instant' })
      })
      await page.waitForTimeout(200)
      await page.locator('.doc-placeholder-pill').first().click()
      await page.waitForTimeout(300)
      const quoteVisible = await page.locator('#composer-quote-bar').isVisible()
      const quoteText = await page.locator('#composer-quote-bar').textContent()
      record(
        vp.name,
        'Canvas: Placeholder pill click quotes into composer',
        quoteVisible && Boolean(quoteText?.includes('待替换')),
        `visible=${quoteVisible}`,
      )
      if (quoteVisible) {
        await page.locator('.composer-quote-dismiss').click()
        record(
          vp.name,
          'Composer: Quote bar dismiss button',
          await page.locator('#composer-quote-bar').isHidden(),
        )
      }
      if (!(await page.locator('#workspace-canvas-pane').isVisible())) {
        await page.locator('#btn-open-canvas').click()
        await page.locator('.doc-paper-viewport').waitFor({ state: 'visible', timeout: 5000 })
      }

      // ================================================================
      // 5. INLINE EDIT + SAVE DRAFT + RELOAD PERSISTENCE + DIFF + VERSION SWITCHER
      // ================================================================
      const saveDisabledBefore = await page.locator('#btn-canvas-save-draft').isDisabled()
      const exportHrefBefore = await page.locator('#btn-canvas-export-docx').getAttribute('href')
      await page.locator('.doc-tiptap-host .ProseMirror h1').first().click()
      await page.keyboard.type('（审计持久化校验）')
      await page.waitForTimeout(300)
      const saveDisabledAfterEdit = await page.locator('#btn-canvas-save-draft').isDisabled()
      await page.locator('#btn-canvas-save-draft').click()
      await page.waitForTimeout(900)
      const saveDisabledAfterSave = await page.locator('#btn-canvas-save-draft').isDisabled()
      const exportHrefAfter = await page.locator('#btn-canvas-export-docx').getAttribute('href')
      const hasDiffBtn = await page.locator('#btn-canvas-diff').isVisible()
      record(
        vp.name,
        'Canvas: Edit + Save Working Draft + Export URL refreshed to draft',
        saveDisabledBefore &&
          !saveDisabledAfterEdit &&
          saveDisabledAfterSave &&
          hasDiffBtn &&
          exportHrefAfter !== exportHrefBefore,
        `hrefChanged=${exportHrefAfter !== exportHrefBefore}, diffBtn=${hasDiffBtn}`,
      )

      // Reload page and assert we stay in Workroom ?project=<id> AND saved edit persists!
      await page.reload({ waitUntil: 'networkidle' })
      await page.locator('#view-workroom').waitFor({ state: 'visible', timeout: 10000 })
      const stayedInWorkroom = new URL(page.url()).searchParams.has('project')
      if (!(await page.locator('#workspace-canvas-pane').isVisible())) {
        await page.locator('#btn-open-canvas').click()
      }
      await page.locator('.doc-tiptap-host .ProseMirror').waitFor({ state: 'visible', timeout: 10000 })
      const persistedText = (await page.locator('.doc-tiptap-host .ProseMirror h1').first().textContent()) || ''
      record(
        vp.name,
        'Workroom Reload Persistence: stays in ?project=<id> & keeps saved draft',
        stayedInWorkroom && persistedText.includes('审计持久化校验'),
        `url=${page.url()}, h1="${persistedText.slice(0, 32)}"`,
      )

      // Diff view & clean exit
      await page.locator('#btn-canvas-diff').click()
      await page.locator('.doc-diff-sheet').waitFor({ state: 'visible', timeout: 6000 })
      const diffTxt = (await page.locator('.doc-diff-sheet').textContent()) || ''
      const noRawComments = !/<!--\s*(?:cover|pagebreak)/i.test(diffTxt)
      const diffHasEdit = diffTxt.includes('审计持久化校验')
      await page.locator('.canvas-diff-back-btn').click()
      const diffExited = await page.locator('.doc-diff-host').isHidden()
      record(
        vp.name,
        'Canvas: Red/Green Diff View clean & Exit Diff',
        noRawComments && diffHasEdit && diffExited,
        `noRawComments=${noRawComments}, hasEdit=${diffHasEdit}, exited=${diffExited}`,
      )

      // Version switcher pills
      const verPills = await page.locator('.canvas-ver-pill').count()
      await page.locator('.canvas-ver-pill').first().click()
      await page.waitForTimeout(500)
      const switchedV01 = await page.locator('.canvas-ver-pill').first().evaluate((el) => el.classList.contains('is-active'))
      await page.locator('.canvas-ver-pill').last().click()
      await page.waitForTimeout(500)
      record(
        vp.name,
        'Canvas: Version Switcher toggles v0.1 <-> 草稿',
        verPills >= 2 && switchedV01,
        `pills=${verPills}, switched=${switchedV01}`,
      )

      // ================================================================
      // 6. TEXT SELECTION -> ANNOTATION BAR -> PIN -> TIMELINE <-> CANVAS -> DISMISS
      // ================================================================
      const selBox = await page.evaluate(() => {
        const vpEl = document.querySelector('.doc-paper-viewport')
        const ps = Array.from(document.querySelectorAll('.doc-tiptap-host .ProseMirror p'))
        const target = ps.find((p) => (p.textContent || '').includes('本方案全面覆盖'))
        if (!vpEl || !target) return null
        const vpRect = vpEl.getBoundingClientRect()
        const tRect = target.getBoundingClientRect()
        vpEl.scrollTo({
          top: Math.max(0, Math.round(vpEl.scrollTop + (tRect.top - vpRect.top) - 180)),
          behavior: 'instant',
        })
        const afterRect = target.getBoundingClientRect()
        return {
          x: afterRect.left + 12,
          y: afterRect.top + 14,
          endX: Math.min(afterRect.right - 12, afterRect.left + 190),
        }
      })
      await page.waitForTimeout(200)
      if (selBox) {
        await page.mouse.move(selBox.x, selBox.y)
        await page.mouse.down()
        await page.mouse.move(selBox.endX, selBox.y, { steps: 8 })
        await page.mouse.up()
      }
      await page.waitForTimeout(300)
      const selDiag = await page.evaluate(() => {
        const sel = window.getSelection()
        const bar = document.querySelector('#annotation-chip-bar')
        return {
          selectedText: sel ? sel.toString().trim() : '',
          barHidden: bar ? bar.classList.contains('hidden') : true,
          barText: bar ? bar.textContent?.trim() : '',
        }
      })
      const chipBarVis = await page.locator('#annotation-chip-bar').isVisible()
      let pinCreated = false
      let cardVisible = false
      let cardLabel = ''
      let timelineJumpOk = false
      let canvasJumpBackOk = false
      let dismissedOk = false

      if (chipBarVis) {
        await page.locator('.annotation-note-toggle').click()
        await page.locator('.annotation-note-input').fill('审计自动化测试批注')
        await page.locator('.annotation-preset-chip').first().click()
        await page.waitForTimeout(700)
        pinCreated = (await page.locator('.annotation-inline-pin').count()) > 0
        if (pinCreated) {
          await page.locator('.annotation-inline-pin').first().click()
          await page.waitForTimeout(250)
          cardVisible = await page.locator('.annotation-focus-card').isVisible()
          cardLabel = (await page.locator('.annotation-focus-jump-btn').textContent())?.trim() || ''
          // Click jump to timeline
          await page.locator('.annotation-focus-jump-btn').click()
          await page.waitForTimeout(350)
          timelineJumpOk = (await page.locator('#timeline .annotation-timeline-card').count()) > 0
          // Click timeline card "定位到原文" -> jumps back to Canvas!
          await page.locator('#timeline .annotation-tl-jump-btn').first().click()
          await page.waitForTimeout(500)
          canvasJumpBackOk = await page.locator('#workspace-canvas-pane').isVisible()
          // Reopen pin & dismiss
          await page.locator('.annotation-inline-pin').first().click()
          await page.locator('.annotation-focus-dismiss-btn').waitFor({ state: 'visible', timeout: 3000 })
          await page.locator('.annotation-focus-dismiss-btn').click()
          await page.waitForTimeout(500)
          dismissedOk = (await page.locator('.annotation-inline-pin').count()) === 0
        }
      }
      record(
        vp.name,
        'Canvas Annotations: select -> note -> submit -> pin -> timeline <-> canvas -> dismiss',
        Boolean(selBox) && chipBarVis && pinCreated && cardVisible && timelineJumpOk && canvasJumpBackOk && dismissedOk,
        `sel="${selDiag.selectedText.slice(0, 14)}", bar=${chipBarVis}, pin=${pinCreated}, card=${cardVisible}(${cardLabel}), tl=${timelineJumpOk}, back=${canvasJumpBackOk}, dismiss=${dismissedOk}`,
      )

      // ================================================================
      // 7. EXPORT GUARD + DOCX DOWNLOAD + PRINT + ORIGINAL DOWNLOAD
      // ================================================================
      await page.locator('#btn-canvas-export-docx').click()
      await page.locator('#export-guard-dialog').waitFor({ state: 'visible', timeout: 3000 })
      await page.locator('#export-guard-dialog .export-guard-btn.is-secondary').click()
      const stayedGuard = await page.locator('#export-guard-dialog').isHidden()

      await page.locator('#btn-canvas-export-docx').click()
      await page.locator('#export-guard-dialog').waitFor({ state: 'visible', timeout: 3000 })
      const dlPromise = page.waitForEvent('download', { timeout: 15000 })
      await page.locator('#export-guard-dialog .export-guard-btn.is-primary').click()
      const download = await dlPromise
      const dlPath = await download.path()
      const docxBytes = await fs.readFile(dlPath)
      const isValidZip = docxBytes[0] === 0x50 && docxBytes[1] === 0x4b
      record(
        vp.name,
        'Canvas Export: Pre-export guard (stay & proceed) + valid .docx ZIP',
        stayedGuard && isValidZip && download.suggestedFilename().endsWith('.docx'),
        `file=${download.suggestedFilename()}, bytes=${docxBytes.length}, PK=${isValidZip}`,
      )

      await page.locator('#btn-canvas-print').click()
      await page.waitForTimeout(200)
      const printCount = await page.evaluate(() => window.__printCalledCount)
      record(vp.name, 'Canvas Print / PDF: invokes print with clean canvas', printCount > 0, `printCount=${printCount}`)

      const origHref = await page.locator('#btn-canvas-download').getAttribute('href')
      const origRes = await context.request.get(new URL(origHref, baseUrl).toString())
      record(vp.name, 'Canvas Download Original: HTTP 200', origRes.status() === 200, `status=${origRes.status()}`)

      // ================================================================
      // 8. SPACE DRAWER + 5 FORMAT PREVIEWS + DOWNLOAD + PROMOTE + GLOBAL DRAG-DROP
      // ================================================================
      await page.locator('#btn-canvas-space-tree').click()
      await page.locator('#drawer-studio').waitFor({ state: 'visible', timeout: 3000 })
      await page.locator('#project-space-file-input').setInputFiles([
        { name: 'scores.csv', mimeType: 'text/csv', buffer: Buffer.from('项目,分值\n技术方案,40\n运维SLA,30\n') },
        { name: 'meta.json', mimeType: 'application/json', buffer: Buffer.from('{"version":"1.0","ok":true}') },
        { name: 'diagram.png', mimeType: 'image/png', buffer: SAMPLE_PNG_BUF },
        {
          name: 'annex.docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          buffer: sampleDocxBuf,
        },
        { name: 'spec.pdf', mimeType: 'application/pdf', buffer: SAMPLE_PDF_BUF },
      ])
      await page.waitForTimeout(1800)
      const drawerRows = await page.locator('#drawer-studio .drawer-finder-row').count()
      record(vp.name, 'Space Drawer: upload 5 formats to Project Space', drawerRows >= 6, `rows=${drawerRows}`)

      // Download link in Space Drawer -> HTTP 200
      const drawerDlHref = await page
        .locator('#drawer-studio .drawer-finder-row', { hasText: 'scores.csv' })
        .locator('.is-download')
        .getAttribute('href')
      const drawerDlRes = await context.request.get(new URL(drawerDlHref, baseUrl).toString())
      record(vp.name, 'Space Drawer: file download HTTP 200', drawerDlRes.status() === 200, `status=${drawerDlRes.status()}`)

      // Preview CSV, JSON, PNG (with fit toggle), DOCX, PDF (with zoom)
      await page.locator('#drawer-studio .drawer-finder-row', { hasText: 'scores.csv' }).locator('.drawer-finder-main').click()
      await page.locator('.data-csv-table').waitFor({ state: 'visible', timeout: 6000 })
      record(vp.name, 'Canvas Viewer: CSV inline table preview', true)

      await page.locator('#btn-canvas-space-tree').click()
      await page.locator('#drawer-studio .drawer-finder-row', { hasText: 'meta.json' }).locator('.drawer-finder-main').click()
      await page.locator('.data-json-pre').waitFor({ state: 'visible', timeout: 6000 })
      record(vp.name, 'Canvas Viewer: JSON formatted preview', true)

      await page.locator('#btn-canvas-space-tree').click()
      await page.locator('#drawer-studio .drawer-finder-row', { hasText: 'diagram.png' }).locator('.drawer-finder-main').click()
      await page.locator('.image-preview-img').waitFor({ state: 'visible', timeout: 6000 })
      await page.locator('#canvas-viewer-actions button').first().click()
      record(
        vp.name,
        'Canvas Viewer: Image preview & Fit/Actual toggle',
        (await page.locator('.image-preview-frame.is-actual').count()) === 1,
      )

      await page.locator('#btn-canvas-space-tree').click()
      await page.locator('#drawer-studio .drawer-finder-row', { hasText: 'annex.docx' }).locator('.drawer-finder-main').click()
      await page.locator('section.ar-docx').waitFor({ state: 'visible', timeout: 10000 })
      record(vp.name, 'Canvas Viewer: Native DOCX preview', true)

      await page.locator('#btn-canvas-space-tree').click()
      await page.locator('#drawer-studio .drawer-finder-row', { hasText: 'spec.pdf' }).locator('.drawer-finder-main').click()
      await page.locator('.pdf-page-canvas').waitFor({ state: 'visible', timeout: 10000 })
      await page.locator('.canvas-zoom-btn').nth(1).click()
      await page.waitForTimeout(300)
      const pdfZoom = await page.locator('.canvas-zoom-label').textContent()
      record(vp.name, 'Canvas Viewer: Native PDF preview + zoom', pdfZoom === '115%', `zoom=${pdfZoom}`)

      // Promote to Shared Space -> switch tab -> verify -> remove -> close via X, backdrop, Escape
      page.once('dialog', (d) => d.accept())
      await page.locator('#btn-canvas-space-tree').click()
      await page.locator('#drawer-studio').waitFor({ state: 'visible', timeout: 3000 })
      await page.locator('#drawer-studio .drawer-finder-row', { hasText: 'scores.csv' }).locator('.is-promote').click()
      await page.waitForTimeout(600)
      await page.locator('#btn-space-tab-shared').click()
      await page.waitForTimeout(600)
      const sharedHasCsv = await page.locator('#drawer-studio .drawer-finder-row', { hasText: 'scores.csv' }).isVisible()
      await page.locator('#drawer-studio .drawer-finder-row', { hasText: 'scores.csv' }).locator('.is-danger').click()
      await page.waitForTimeout(500)
      const sharedRemoved = await page.locator('#drawer-studio .drawer-finder-row', { hasText: 'scores.csv' }).isHidden()
      await page.locator('#btn-close-studio').click()
      const drawerClosedX = await page.locator('#drawer-studio').isHidden()
      await page.locator('#btn-canvas-space-tree').click()
      await page.locator('#drawer-studio').waitFor({ state: 'visible', timeout: 3000 })
      await page.keyboard.press('Escape')
      const drawerClosedEsc = await page.locator('#drawer-studio').isHidden()
      record(
        vp.name,
        'Space Drawer: Promote -> Shared tab -> Remove -> X & Escape close',
        sharedHasCsv && sharedRemoved && drawerClosedX && drawerClosedEsc,
        `promoted=${sharedHasCsv}, removed=${sharedRemoved}, X=${drawerClosedX}, Esc=${drawerClosedEsc}`,
      )

      // Global Drag-and-Drop while Space Drawer is CLOSED!
      const dropResult = await page.evaluate(async () => {
        const dt = new DataTransfer()
        dt.items.add(new File(['招标需求要点：预算 500 万，7x24 驻场。'], 'dropped-note.txt', { type: 'text/plain' }))
        window.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true }))
        const overlayShown = !document.querySelector('#global-space-drop-overlay')?.classList.contains('hidden')
        window.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
        const overlayHiddenAfter = document.querySelector('#global-space-drop-overlay')?.classList.contains('hidden')
        return { overlayShown, overlayHiddenAfter }
      })
      await page.waitForTimeout(1000)
      await page.locator('#btn-canvas-space-tree').click()
      await page.locator('#btn-space-tab-project').click()
      await page.waitForTimeout(400)
      const droppedFileVisible = await page
        .locator('#drawer-studio .drawer-finder-row', { hasText: 'dropped-note.txt' })
        .isVisible()
      await page.locator('#btn-close-studio').click()
      record(
        vp.name,
        'Global Drag-and-Drop (Drawer Closed): overlay shows & file uploads quietly',
        dropResult.overlayShown && dropResult.overlayHiddenAfter && droppedFileVisible,
        `overlay=${dropResult.overlayShown}/${dropResult.overlayHiddenAfter}, uploaded=${droppedFileVisible}`,
      )

      // ================================================================
      // 9. STAGED CONTEXT BAR ("精装修 CLI"), WORKROOM CHAT, FAILED-SEND RETRY, L2 LIVE OPS, VOICE, ACCOUNT & BILLING
      // ================================================================
      if (vp.width < 1024 && (await page.locator('#workspace-canvas-pane').isVisible())) {
        await page.locator('#btn-canvas-mobile-back').click()
        await page.waitForTimeout(300)
      }

      // Verify Staged Context Bar appears after silent uploads (0 turns triggered automatically!)
      const stagedBarVisible = await page.locator('#composer-staged-bar').isVisible()
      const stagedFilesChipText = (await page.locator('#btn-staged-files-chip').textContent())?.trim() || ''
      let stagedPreviewShown = false
      let stagedNoOverflow = true
      if (stagedBarVisible) {
        await page.locator('#btn-staged-files-chip').click()
        await page.waitForTimeout(150)
        stagedPreviewShown = await page.locator('.composer-staged-preview').isVisible()
        stagedNoOverflow = await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth + 1,
        )
        if (opts.screenshotDir) {
          await page.screenshot({ path: path.join(opts.screenshotDir, `${vp.name}-staged-bar.png`) })
        }
        await page.locator('#btn-staged-dispatch').click()
        await page.waitForTimeout(900)
      }
      const stagedClearedAfterDispatch = await page.locator('#composer-staged-bar').isHidden()
      const timelineHasStagedTurn = ((await page.locator('#timeline').textContent()) || '').includes('已暂存')
      record(
        vp.name,
        'Staged Context Bar: silent uploads chip + preview + "一并交给团队" dispatch + clear (0 overflow)',
        stagedBarVisible &&
          stagedFilesChipText.includes('份新资料') &&
          stagedPreviewShown &&
          stagedNoOverflow &&
          stagedClearedAfterDispatch &&
          timelineHasStagedTurn,
        `vis=${stagedBarVisible}, chip=${stagedFilesChipText}, preview=${stagedPreviewShown}, overflowOk=${stagedNoOverflow}, cleared=${stagedClearedAfterDispatch}`,
      )

      // Shift+Enter newline + Enter send
      const input = page.locator('#chat-input')
      await input.click()
      await input.fill('审计消息第一行')
      await page.keyboard.press('Shift+Enter')
      await page.keyboard.type('审计消息第二行')
      const hasNewline = (await input.inputValue()).includes('\n')
      await page.keyboard.press('Enter')
      await page.waitForTimeout(800)
      const sentOk =
        (await input.inputValue()) === '' &&
        ((await page.locator('#timeline').textContent()) || '').includes('审计消息第一行')
      record(
        vp.name,
        'Composer: Shift+Enter newline + Enter send',
        hasNewline && sentOk,
        `newline=${hasNewline}, sent=${sentOk}`,
      )

      // Failed-send retry button test (intercept one POST /events -> abort -> retry succeeds!)
      let abortOnce = true
      expectingAbortedNetwork = true
      await page.route('**/api/container/v1/projects/*/events', async (route) => {
        if (abortOnce && route.request().method() === 'POST') {
          abortOnce = false
          await route.abort('failed')
        } else {
          await route.continue()
        }
      })
      await input.fill('弱网重发测试消息')
      await page.locator('#btn-chat-send').click()
      await page.locator('#composer-retry-bar .failed-retry-btn').waitFor({ state: 'visible', timeout: 5000 })
      expectingAbortedNetwork = false
      const retryBarShown = await page.locator('#composer-retry-bar').isVisible()
      await page.locator('#composer-retry-bar .failed-retry-btn').click()
      await page.waitForTimeout(900)
      const retryBarCleared = await page.locator('#composer-retry-bar').isHidden()
      const retriedDelivered = ((await page.locator('#timeline').textContent()) || '').includes('弱网重发测试消息')
      await page.unroute('**/api/container/v1/projects/*/events')
      record(
        vp.name,
        'Composer: Failed-send retry bar recovers & delivers cleanly',
        retryBarShown && retryBarCleared && retriedDelivered,
        `shown=${retryBarShown}, cleared=${retryBarCleared}, delivered=${retriedDelivered}`,
      )

      // Voice toggle & graceful permission fallback
      await page.locator('#btn-composer-mode').click()
      const voiceVis = await page.locator('#composer-voice-wrap').isVisible()
      await page.locator('#btn-hold-talk').dispatchEvent('pointerdown', { button: 0, pointerId: 1, clientY: 500 })
      await page.waitForTimeout(250)
      await page.locator('#btn-hold-talk').dispatchEvent('pointerup', { button: 0, pointerId: 1, clientY: 500 })
      await page.waitForTimeout(250)
      if (await page.locator('#composer-voice-wrap').isVisible()) {
        await page.locator('#btn-composer-mode').click()
      }
      record(
        vp.name,
        'Composer: Voice mode toggle & graceful fallback',
        voiceVis && (await page.locator('#composer-text-wrap').isVisible()),
      )

      // L2 Live Teamwork Trace expand/collapse (inject a real team_activity event when local)
      if (isLocal && bridgeToken) {
        const currentProjId = new URL(page.url()).searchParams.get('project')
        if (currentProjId) {
          await fetch(`${baseUrl}/api/bridge/v1/projects/${currentProjId}/events`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${bridgeToken}`,
            },
            body: JSON.stringify({
              actor: { role: 'agent', id: 'tech_writer', name: '技术主笔', agentRole: 'tech_writer', agentLabel: '技术主笔' },
              payload: {
                kind: 'team_activity',
                agentRole: 'tech_writer',
                agentLabel: '技术主笔',
                status: 'done',
                targetSection: '第3章 核心业务实施',
                summary: '已完成 SLA 矩阵校核',
              },
            }),
          })
          await page.reload({ waitUntil: 'networkidle' })
          await page.locator('#btn-toggle-live-ops').waitFor({ state: 'visible', timeout: 5000 })
          await page.locator('#btn-toggle-live-ops').click()
          const opsExpanded = await page.locator('#live-ops-feed').isVisible()
          await page.locator('#live-ops-feed .live-ops-close-btn').click()
          const opsCollapsed = await page.locator('#live-ops-feed').isHidden()
          record(
            vp.name,
            'Workroom L2: Live Teamwork Trace expand & collapse',
            opsExpanded && opsCollapsed,
            `expanded=${opsExpanded}, collapsed=${opsCollapsed}`,
          )
        }
      }

      // Account Drawer + Billing Modal 3 tabs + close
      await page.locator('#btn-account-drawer').click()
      await page.locator('#drawer-account').waitFor({ state: 'visible', timeout: 3000 })
      await page.locator('#account-drawer-section .link-btn').click()
      await page.locator('#credits-modal').waitFor({ state: 'visible', timeout: 5000 })
      await page.locator('#credits-modal-tabs [data-billing-tab="team"]').click()
      await page.waitForTimeout(200)
      const teamTabOk = await page
        .locator('#credits-modal-tabs [data-billing-tab="team"]')
        .evaluate((el) => el.classList.contains('active'))
      await page.locator('#credits-modal-tabs [data-billing-tab="pricing"]').click()
      await page.waitForTimeout(200)
      const pricingOk = ((await page.locator('#credits-modal-body').textContent()) || '').includes('三层自动扣费顺序')
      await page.locator('#btn-credits-close').click()
      const billingClosed = await page.locator('#credits-modal').isHidden()
      record(
        vp.name,
        'Account Drawer & Billing Modal: 3 tabs & close',
        teamTabOk && pricingOk && billingClosed,
      )

      // ================================================================
      // 10. RETURNING USER JOURNEY (>= 1 PROJECT) — STOREFRONT + RESUME + SWITCHER
      // ================================================================
      if (vp.width < 1024 && (await page.locator('#workspace-canvas-pane').isVisible())) {
        await page.locator('#btn-canvas-mobile-back').click()
        await page.waitForTimeout(200)
      }
      await page.locator('#btn-back-storefront').click()
      await page.locator('#layer-storefront').waitFor({ state: 'visible', timeout: 4000 })
      await page.waitForTimeout(300)

      const returningSnap = await page.evaluate(() => ({
        pathname: window.location.pathname + window.location.search,
        navCta: document.querySelector('#btn-nav-workroom')?.textContent?.trim(),
        navNewVisible: !document.querySelector('#btn-nav-new-project')?.classList.contains('hidden'),
        heroPrimary: document.querySelector('#btn-hero-start')?.textContent?.trim(),
        heroMode: document.querySelector('#btn-hero-start')?.dataset?.entryMode,
        heroNewVisible: !document.querySelector('#btn-hero-new-project')?.classList.contains('hidden'),
        resumeVisible: !document.querySelector('#sf-resume-section')?.classList.contains('hidden'),
        resumeCards: document.querySelectorAll('#sf-resume-grid .sf-resume-card').length,
      }))
      record(
        vp.name,
        'Storefront Returning User: Topbar "进入工作台"+"新建项目", Hero "继续上次项目", Quick-Resume Strip',
        returningSnap.navCta === '进入工作台' &&
          returningSnap.navNewVisible &&
          returningSnap.heroMode === 'resume' &&
          Boolean(returningSnap.heroPrimary?.startsWith('继续上次项目：')) &&
          returningSnap.heroNewVisible &&
          returningSnap.resumeVisible &&
          returningSnap.resumeCards >= 1,
        JSON.stringify(returningSnap),
      )

      // 1-click resume from Quick-Resume card
      const firstCardId = await page.locator('#sf-resume-grid .sf-resume-card').first().getAttribute('data-project-id')
      await page.locator('#sf-resume-grid .sf-resume-card').first().click()
      await page.locator('#view-workroom').waitFor({ state: 'visible', timeout: 6000 })
      const resumedId = new URL(page.url()).searchParams.get('project')
      record(
        vp.name,
        'Returning User: 1-click Quick-Resume opens exact project',
        Boolean(firstCardId) && resumedId === firstCardId,
        `expected=${firstCardId}, got=${resumedId}`,
      )

      // Start a 2nd project via Storefront Topbar "新建项目" -> verify Project Switcher switches cleanly!
      if (vp.width < 1024 && (await page.locator('#workspace-canvas-pane').isVisible())) {
        await page.locator('#btn-canvas-mobile-back').click()
        await page.waitForTimeout(200)
      }
      await page.locator('#btn-back-storefront').click()
      await page.locator('#layer-storefront').waitFor({ state: 'visible', timeout: 4000 })
      await page.locator('#btn-nav-new-project').click()
      await page.locator('#view-welcome').waitFor({ state: 'visible', timeout: 4000 })
      await page.locator('#wtg-grid .wtg-card[data-template-id]').nth(1).click()
      await page.locator('#view-workroom').waitFor({ state: 'visible', timeout: 10000 })
      await page.waitForTimeout(700)
      const secondProjectId = new URL(page.url()).searchParams.get('project')

      if (vp.width < 1024 && (await page.locator('#workspace-canvas-pane').isVisible())) {
        await page.locator('#btn-canvas-mobile-back').click()
        await page.waitForTimeout(200)
      }
      await page.locator('#btn-projects-drawer').click()
      await page.locator('#drawer-projects').waitFor({ state: 'visible', timeout: 3000 })
      const projItemCount = await page.locator('#projects-drawer-body .project-drawer-item').count()
      // Switch back to the 1st project via project switcher
      await page.locator('#projects-drawer-body .project-drawer-item').last().click()
      await page.waitForTimeout(700)
      const switchedBackId = new URL(page.url()).searchParams.get('project')
      record(
        vp.name,
        'Returning User: New Project + Workroom Project Switcher',
        Boolean(secondProjectId) &&
          secondProjectId !== firstCardId &&
          projItemCount >= 2 &&
          switchedBackId === firstCardId,
        `proj1=${firstCardId}, proj2=${secondProjectId}, switched=${switchedBackId}, count=${projItemCount}`,
      )

      // ================================================================
      // 11. FIRST-CLASS BLANK PROJECT WORKFLOW (0 AI TURNS, RELOAD, UPLOAD, DRAWER QUICK CREATE)
      // ================================================================
      if (vp.width < 1024 && (await page.locator('#workspace-canvas-pane').isVisible())) {
        await page.locator('#btn-canvas-mobile-back').click()
        await page.waitForTimeout(200)
      }
      await page.locator('#btn-projects-drawer').click()
      await page.locator('#drawer-projects').waitFor({ state: 'visible', timeout: 3000 })
      await page.locator('#btn-drawer-new-project').click()
      await page.locator('#view-welcome').waitFor({ state: 'visible', timeout: 4000 })

      // Click first-class Blank Project card (#btn-wtg-card-blank)
      await page.locator('#btn-wtg-card-blank').click()
      await page.locator('#view-workroom').waitFor({ state: 'visible', timeout: 10000 })
      await page.locator('#blank-workroom-empty').waitFor({ state: 'visible', timeout: 6000 })
      await page.waitForTimeout(400)
      if (opts.screenshotDir) {
        await page.screenshot({ path: path.join(opts.screenshotDir, `blank-workroom-${vp.name}.png`) })
      }

      const blankProjectId = new URL(page.url()).searchParams.get('project')
      const blankInitialSnap = await page.evaluate(() => {
        const emptyEl = document.querySelector('#blank-workroom-empty')
        const emptyText = emptyEl?.textContent || ''
        return {
          emptyVisible: Boolean(emptyEl && emptyEl.offsetParent !== null),
          agentBubbles: document.querySelectorAll('#timeline .event-row.role-agent').length,
          canvasHidden: document.querySelector('#workspace-canvas-pane')?.classList.contains('hidden') ?? true,
          attachVisible: !document.querySelector('#lbl-composer-attach')?.classList.contains('hidden'),
          chatFocused: document.activeElement?.id === 'chat-input',
          hasForbiddenLeak: ['沙箱', '本单文件', 'fil_'].some((term) => emptyText.includes(term)),
        }
      })

      // Reload and verify ?project=<blankId> persists cleanly with 0 agent bubbles
      await page.reload({ waitUntil: 'networkidle' })
      await page.locator('#view-workroom').waitFor({ state: 'visible', timeout: 8000 })
      await page.locator('#blank-workroom-empty').waitFor({ state: 'visible', timeout: 6000 })
      const blankIdAfterReload = new URL(page.url()).searchParams.get('project')
      const agentBubblesAfterReload = await page.locator('#timeline .event-row.role-agent').count()

      // Immediately upload a file into Project Space on the blank project (still 0 agent bubbles!)
      await page.locator('#blank-space-file-input').setInputFiles({
        name: '空白项目测试需求.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('空白项目测试上传内容', 'utf8'),
      })
      await page.locator('#composer-staged-bar').waitFor({ state: 'visible', timeout: 8000 })
      await page.waitForTimeout(300)
      const blankAfterUploadSnap = await page.evaluate(() => ({
        stagedText: document.querySelector('#composer-staged-bar')?.textContent || '',
        fileStatusText: document.querySelector('.blank-workroom-file-status')?.textContent || '',
        agentBubbles: document.querySelectorAll('#timeline .event-row.role-agent').length,
      }))

      record(
        vp.name,
        'Blank Project: 1-click create, reload persistence, 0 AI turns, clean empty workroom & immediate upload',
        Boolean(blankProjectId) &&
          blankProjectId !== firstCardId &&
          blankIdAfterReload === blankProjectId &&
          blankInitialSnap.emptyVisible &&
          blankInitialSnap.agentBubbles === 0 &&
          blankInitialSnap.canvasHidden &&
          blankInitialSnap.attachVisible &&
          blankInitialSnap.chatFocused &&
          !blankInitialSnap.hasForbiddenLeak &&
          agentBubblesAfterReload === 0 &&
          blankAfterUploadSnap.stagedText.includes('1 份新资料') &&
          blankAfterUploadSnap.fileStatusText.includes('1 份材料') &&
          blankAfterUploadSnap.agentBubbles === 0,
        JSON.stringify({
          blankProjectId,
          blankIdAfterReload,
          blankInitialSnap,
          agentBubblesAfterReload,
          stagedChip: blankAfterUploadSnap.stagedText.trim(),
          fileStatus: blankAfterUploadSnap.fileStatusText.trim(),
          uploadAgentBubbles: blankAfterUploadSnap.agentBubbles,
        }),
      )

      // Verify footer #btn-welcome-blank also creates a real blank project (not a dead toast!)
      await page.locator('#btn-projects-drawer').click()
      await page.locator('#drawer-projects').waitFor({ state: 'visible', timeout: 3000 })
      await page.locator('#btn-drawer-new-project').click()
      await page.locator('#view-welcome').waitFor({ state: 'visible', timeout: 4000 })
      await page.locator('#btn-welcome-blank').click()
      await page.locator('#view-workroom').waitFor({ state: 'visible', timeout: 10000 })
      await page.locator('#blank-workroom-empty').waitFor({ state: 'visible', timeout: 6000 })
      const footerBlankId = new URL(page.url()).searchParams.get('project')

      // Verify Project Drawer quick "+ 空白项目" (#btn-drawer-new-blank) creates a blank project in 1 click
      await page.locator('#btn-projects-drawer').click()
      await page.locator('#drawer-projects').waitFor({ state: 'visible', timeout: 3000 })
      await page.waitForTimeout(380)
      if (opts.screenshotDir) {
        await page.screenshot({ path: path.join(opts.screenshotDir, `drawer-blank-${vp.name}.png`) })
      }
      await page.locator('#btn-drawer-new-blank').click()
      await page.locator('#view-workroom').waitFor({ state: 'visible', timeout: 10000 })
      await page.locator('#blank-workroom-empty').waitFor({ state: 'visible', timeout: 6000 })
      await page.waitForTimeout(300)
      const drawerBlankId = new URL(page.url()).searchParams.get('project')
      const drawerBlankSnap = await page.evaluate(() => ({
        drawerHidden: document.querySelector('#drawer-projects')?.classList.contains('hidden') ?? false,
        emptyVisible: Boolean(document.querySelector('#blank-workroom-empty')?.offsetParent !== null),
        agentBubbles: document.querySelectorAll('#timeline .event-row.role-agent').length,
      }))

      record(
        vp.name,
        'Blank Project: #btn-welcome-blank footer & #btn-drawer-new-blank quick create',
        Boolean(footerBlankId) &&
          footerBlankId !== blankProjectId &&
          Boolean(drawerBlankId) &&
          drawerBlankId !== footerBlankId &&
          drawerBlankSnap.drawerHidden &&
          drawerBlankSnap.emptyVisible &&
          drawerBlankSnap.agentBubbles === 0,
        `footerBlankId=${footerBlankId}, drawerBlankId=${drawerBlankId}, snap=${JSON.stringify(drawerBlankSnap)}`,
      )

      record(vp.name, 'Zero console/page errors during entire audit', pageErrors.length === 0, pageErrors.join(' ; '))
    } finally {
      // Purge all disposable guest test projects when running against a live deployment!
      if (!isLocal && createdProjectIds.size > 0) {
        const purged = []
        for (const pid of createdProjectIds) {
          try {
            const res = await context.request.delete(`${baseUrl}/api/container/v1/projects/${pid}/purge`)
            purged.push(`${pid}:${res.status()}`)
          } catch {
            purged.push(`${pid}:err`)
          }
        }
        console.log(`[${vp.name}] Purged ${createdProjectIds.size} disposable test project(s): ${purged.join(', ')}`)
      }
      await context.close()
    }
  }

  async function runGatedCheck() {
    if (!isLocal) return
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
    const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ar-interactive-gate-'))
    const gatedRuntime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_gate_audit_secret',
      AUTH_MODE: 'local_account',
      CONTAINER_RECIPE: 'bid-delivery-v1',
      AI_ACCESS_GATE_MODE: 'allowlist_or_invite',
      AI_ALLOWLIST_ACCOUNTS: 'loc_z131629634',
      AI_INVITE_CODES: 'AUDIT2026:10',
      SSE_POLL_INTERVAL_MS: '60000',
    })

    try {
      for (const vp of [
        { name: 'desktop-1440', width: 1440, height: 900 },
        { name: 'mobile-390', width: 390, height: 844 },
      ]) {
        const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } })
        const page = await ctx.newPage()
        const errs = []
        page.on('pageerror', (e) => errs.push(e.message))
        page.on('console', (m) => {
          if (m.type() === 'error' && !/status of 403/i.test(m.text())) errs.push(m.text())
        })
        try {
          await page.goto(gatedRuntime.baseUrl, { waitUntil: 'networkidle' })
          // Storefront & template preview still 100% browsable!
          await page.locator('#cosmos-grid .cosmos-item').first().click()
          await page.locator('#btn-case-use-template').click()
          await page.locator('#view-workroom').waitFor({ state: 'visible', timeout: 10000 })
          await page.waitForTimeout(500)
          if (vp.width < 1024 && (await page.locator('#workspace-canvas-pane').isVisible())) {
            await page.locator('#btn-canvas-mobile-back').click()
            await page.waitForTimeout(250)
          }
          // Guest attempts to send chat -> calm #ai-gate-modal opens, draft preserved, 0 overflow!
          await page.locator('#chat-input').fill('受限访客发送测试')
          await page.locator('#btn-chat-send').click()
          await page.locator('#ai-gate-modal').waitFor({ state: 'visible', timeout: 5000 })
          await page.waitForTimeout(300)
          const draftPreserved = (await page.locator('#chat-input').inputValue()) === '受限访客发送测试'
          const noOverflow = await page.evaluate(
            () => document.documentElement.scrollWidth <= window.innerWidth + 1,
          )
          if (opts.screenshotDir) {
            await page.screenshot({ path: path.join(opts.screenshotDir, `${vp.name}-invite-gate.png`) })
          }
          // Redeem valid invite code -> modal closes -> send succeeds!
          await page.locator('#ai-gate-code-input').fill('AUDIT2026')
          await page.locator('#btn-ai-gate-redeem').click()
          await page.locator('#ai-gate-modal').waitFor({ state: 'hidden', timeout: 5000 })
          await page.locator('#btn-chat-send').click()
          await page.waitForTimeout(800)
          const unlockedSent = ((await page.locator('#timeline').textContent()) || '').includes('受限访客发送测试')
          record(
            vp.name,
            'AI Access Gate Modal: guest blocked -> draft preserved -> invite code unlocks & sends (0 overflow)',
            draftPreserved && noOverflow && unlockedSent && errs.length === 0,
            `draft=${draftPreserved}, overflowOk=${noOverflow}, sent=${unlockedSent}, errs=${errs.length}`,
          )
        } finally {
          await ctx.close()
        }
      }
    } finally {
      await gatedRuntime.close()
      await socketServer.stop()
      await pglite.close()
      await fs.rm(storageDir, { recursive: true, force: true })
    }
  }

  try {
    await runViewport({ name: 'desktop-1440', width: 1440, height: 900 })
    await runViewport({ name: 'mobile-390', width: 390, height: 844 })
    await runGatedCheck()
  } finally {
    await browser.close()
    if (localCleanup) await localCleanup()
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\n=== INTERACTIVE AUDIT SUMMARY: ${results.length - failed.length}/${results.length} PASSED, ${failed.length} FAILED ===`)
  for (const f of failed) {
    console.log(`  FAIL [${f.vp}] ${f.name}: ${f.detail}`)
  }
  if (failed.length > 0) {
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error('Interactive audit crashed:', err)
  process.exitCode = 1
})
