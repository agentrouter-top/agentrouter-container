// Pure Porcelain Dual-Pool Balance Meter, Per-Project Lane Attribution & CSV Helper (`U1` 880x640px Δ0px).
// Strictly safe DOM `h(...)` builders only: zero raw HTML injection, zero blur filters, zero native confirm dialogs.

import { h, svgEl } from './dom-utils.js'

export const DEFAULT_INLINE_BREAKDOWN_TEMPLATE =
  '专才推进可用 ¥{workerSpendableYuan} · 主顾问常驻保护 ¥{protectedFloorYuan}（防后台任务用尽余额导致无法对话）'

export const DEFAULT_WORKER_RESERVE_PROTECTED_MSG =
  '当前专才推进额度已触及主顾问预留保护线，无法新启动后台批量成稿；您仍可随时与我对话咨询或查看现有文件，补充额度后即可继续推进全量生成。'

const LANE_LABELS_ZH = Object.freeze({
  frontdesk: '主顾问对话',
  worker: '专才推进',
})

function nonNegInt(v) {
  const n = Number(v ?? 0)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

export function formatCnyCredits(credits, creditsPerYuan = 100) {
  const n = Number(credits)
  if (!Number.isFinite(n)) return '0.00'
  const cpy = Number(creditsPerYuan) > 0 ? Number(creditsPerYuan) : 100
  return Math.max(0, n / cpy).toFixed(2)
}

function formatTokensShort(n) {
  const v = Math.max(0, Number(n || 0))
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`
  if (v >= 10_000) return `${(v / 1_000).toFixed(1)}K`
  if (v >= 1_000) return `${(v / 1_000).toFixed(2)}K`
  return v.toLocaleString('en-US')
}

export function normalizeUsageByLane(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [lane, metrics] of Object.entries(raw)) {
    if (!lane || !metrics || typeof metrics !== 'object') continue
    out[lane] = {
      billableTokens: nonNegInt(metrics.billableTokens),
      creditsCharged: nonNegInt(metrics.creditsCharged),
      arrearsCredits: nonNegInt(metrics.arrearsCredits),
    }
  }
  return out
}

export function normalizeLaneQuotaFromApi(billing) {
  if (!billing || typeof billing !== 'object') return null
  const raw = billing.laneQuota && typeof billing.laneQuota === 'object' ? billing.laneQuota : null
  if (!raw && billing.protectedFrontdeskFloor === undefined && billing.workerSpendableCredits === undefined) {
    return null
  }
  const activeBalance = nonNegInt(
    raw?.totalBalanceCredits ??
      billing.activeAccount?.balanceCredits ??
      billing.balanceCredits ??
      0,
  )
  const targetReserveCredits = nonNegInt(
    raw?.targetReserveCredits ?? billing.frontdeskReserveCredits ?? 0,
  )
  const protectedFloorCredits = nonNegInt(
    raw?.protectedFloorCredits ??
      billing.protectedFrontdeskFloor ??
      Math.min(activeBalance, targetReserveCredits),
  )
  const workerSpendableCredits = nonNegInt(
    raw?.workerSpendableCredits ??
      billing.workerSpendableCredits ??
      Math.max(0, activeBalance - protectedFloorCredits),
  )
  const rawState = String(raw?.workerQuotaState ?? billing.workerQuotaState ?? 'available')
  const workerQuotaState =
    rawState === 'reserve_only' || rawState === 'exhausted' ? rawState : 'available'
  const rawMsgs = raw?.policyMeta?.messages && typeof raw.policyMeta.messages === 'object'
    ? raw.policyMeta.messages
    : {}

  return {
    enabled: raw?.enabled !== undefined ? Boolean(raw.enabled) : true,
    totalBalanceCredits: activeBalance,
    targetReserveCredits,
    protectedFloorCredits,
    workerSpendableCredits,
    workerQuotaState,
    activeWorkerLeases: nonNegInt(raw?.activeWorkerLeases),
    activeLeasedCredits: nonNegInt(raw?.activeLeasedCredits),
    passReserveTargetTokens: nonNegInt(raw?.passReserveTargetTokens),
    workerArrearsCredits: nonNegInt(raw?.workerArrearsCredits),
    spendableByLane: raw?.spendableByLane && typeof raw.spendableByLane === 'object'
      ? { ...raw.spendableByLane }
      : {},
    perLaneUsage: normalizeUsageByLane(raw?.perLaneUsage),
    policyMeta: {
      source: String(raw?.policyMeta?.source || 'platform_default'),
      reserveMode: String(raw?.policyMeta?.reserveMode || 'fixed'),
      protectedLanes: Array.isArray(raw?.policyMeta?.protectedLanes)
        ? raw.policyMeta.protectedLanes.map(String)
        : ['frontdesk'],
      gatedLanes: Array.isArray(raw?.policyMeta?.gatedLanes)
        ? raw.policyMeta.gatedLanes.map(String)
        : ['worker'],
      messages: {
        workerReserveProtected: String(
          rawMsgs.workerReserveProtected || DEFAULT_WORKER_RESERVE_PROTECTED_MSG,
        ),
        inlineBalanceBreakdownTemplate: String(
          rawMsgs.inlineBalanceBreakdownTemplate || DEFAULT_INLINE_BREAKDOWN_TEMPLATE,
        ),
      },
    },
  }
}

export function cloneLaneQuota(lq) {
  if (!lq || typeof lq !== 'object') return null
  return normalizeLaneQuotaFromApi({ laneQuota: lq })
}

export function formatDualPoolInlineBreakdown(laneQuota, creditsPerYuan = 100) {
  const tpl =
    laneQuota?.policyMeta?.messages?.inlineBalanceBreakdownTemplate ||
    DEFAULT_INLINE_BREAKDOWN_TEMPLATE
  const workerYuan = formatCnyCredits(laneQuota?.workerSpendableCredits ?? 0, creditsPerYuan)
  const floorYuan = formatCnyCredits(laneQuota?.protectedFloorCredits ?? 0, creditsPerYuan)
  return tpl
    .replaceAll('{workerSpendableYuan}', workerYuan)
    .replaceAll('{protectedFloorYuan}', floorYuan)
}

export function buildDualPoolCardNode(d, config) {
  const lq = config?.laneQuota
  if (!lq || lq.enabled === false) return null

  const cpy = config?.creditsPerYuan || 100
  const totalCr = Math.max(0, Number(lq.totalBalanceCredits ?? 0))
  const floorCr = Math.max(0, Number(lq.protectedFloorCredits ?? 0))
  const workerCr = Math.max(0, Number(lq.workerSpendableCredits ?? 0))
  const totalYuan = formatCnyCredits(totalCr, cpy)
  const floorPct = totalCr > 0 ? Math.min(100, Math.round((floorCr / totalCr) * 1000) / 10) : 0
  const workerPct = totalCr > 0 ? Math.max(0, Math.round((100 - floorPct) * 10) / 10) : 0

  const state = lq.workerQuotaState || 'available'
  const pillClass =
    state === 'exhausted'
      ? 'v5x-dp-pill is-zero'
      : state === 'reserve_only'
        ? 'v5x-dp-pill is-reserve'
        : 'v5x-dp-pill is-ok'
  const pillLabel =
    state === 'exhausted'
      ? '额度已用尽'
      : state === 'reserve_only'
        ? '主顾问保底保护生效 · 专才暂停'
        : '主顾问 + 专才双池充裕'

  const breakdownChildren = [
    h('span', {
      id: 'v5x-dual-pool-breakdown',
      class: 'v5x-dp-breakdown-text',
      text: formatDualPoolInlineBreakdown(lq, cpy),
    }, [], d),
  ]
  if (lq.activeLeasedCredits > 0) {
    breakdownChildren.push(
      h('span', {
        id: 'v5x-dual-pool-leased',
        class: 'v5x-dp-lease-tag v5x-mono',
        text: `执行中预占 ¥${formatCnyCredits(lq.activeLeasedCredits, cpy)}`,
      }, [], d),
    )
  }

  const cardChildren = [
    h('div', { class: 'v5x-dp-head' }, [
      h('span', { class: 'v5x-dp-title' }, [
        h('span', { text: '总余额 ' }, [], d),
        h('strong', { id: 'v5x-dp-total-balance', class: 'v5x-mono', text: `¥${totalYuan}` }, [], d),
      ], d),
      h('span', { id: 'v5x-dp-status-pill', class: pillClass, text: pillLabel }, [], d),
    ], d),
    h('div', { class: 'v5x-dp-breakdown' }, breakdownChildren, d),
    h('div', { class: 'v5x-dp-bar', 'aria-hidden': 'true' }, [
      h('div', { class: 'v5x-dp-seg-floor', style: { width: `${floorPct}%` } }, [], d),
      h('div', { class: 'v5x-dp-seg-worker', style: { width: `${workerPct}%` } }, [], d),
    ], d),
  ]

  const subParts = []
  if (lq.passReserveTargetTokens > 0) {
    subParts.push(`月卡保护线：为主顾问对话常驻预留 ${formatTokensShort(lq.passReserveTargetTokens)} tokens`)
  }
  if (lq.workerArrearsCredits > 0) {
    subParts.push(
      `待结专才超额 ¥${formatCnyCredits(lq.workerArrearsCredits, cpy)}（将在下次充值专才可用额度中自动结清，不影响主顾问对话）`,
    )
  }
  if (subParts.length > 0) {
    cardChildren.push(h('div', { class: 'v5x-dp-sub v5x-mono', text: subParts.join(' · ') }, [], d))
  }

  return h('section', {
    id: 'v5x-dual-pool-card',
    class: 'v5x-dual-pool-card',
    dataset: { workerQuotaState: state },
    'aria-label': '双池额度与主顾问保护线',
  }, cardChildren, d)
}

export function buildProjectLaneSplitNode(d, proj, creditsPerYuan = 100) {
  const lanesMap = normalizeUsageByLane(proj?.usageByLane)
  const fdTokens = nonNegInt(proj?.frontdeskBillableTokens ?? lanesMap.frontdesk?.billableTokens)
  const wkTokens = nonNegInt(proj?.workerBillableTokens ?? lanesMap.worker?.billableTokens)
  const fdCredits = nonNegInt(proj?.frontdeskCreditsCharged ?? lanesMap.frontdesk?.creditsCharged)
  const wkCredits = nonNegInt(proj?.workerCreditsCharged ?? lanesMap.worker?.creditsCharged)

  const entries = [
    { key: 'frontdesk', label: LANE_LABELS_ZH.frontdesk, tone: 'is-fd', tokens: fdTokens, credits: fdCredits },
    { key: 'worker', label: LANE_LABELS_ZH.worker, tone: 'is-wk', tokens: wkTokens, credits: wkCredits },
  ]
  for (const [k, m] of Object.entries(lanesMap)) {
    if (k === 'frontdesk' || k === 'worker') continue
    if (m.billableTokens > 0 || m.creditsCharged > 0) {
      entries.push({ key: k, label: k, tone: 'is-extra', tokens: m.billableTokens, credits: m.creditsCharged })
    }
  }
  const totalTok = entries.reduce((sum, e) => sum + e.tokens, 0)
  const totalCr = entries.reduce((sum, e) => sum + e.credits, 0)
  if (totalTok <= 0 && totalCr <= 0) return null

  return h('div', { class: 'v5x-lane-split', dataset: { laneSplitProject: proj.projectId } }, [
    h('span', { class: 'v5x-lane-split-lbl', text: '双池归因' }, [], d),
    ...entries.map((e) => {
      const pct = totalTok > 0 ? Math.round((e.tokens / totalTok) * 100) : 0
      return h('span', { class: `v5x-lane-pill ${e.tone}`, dataset: { laneKey: e.key } }, [
        h('span', { class: 'v5x-lane-dot', 'aria-hidden': 'true' }, [], d),
        h('span', { class: 'v5x-lane-name', text: e.label }, [], d),
        h('span', {
          class: 'v5x-mono v5x-lane-val',
          text: `${formatTokensShort(e.tokens)} (${pct}%) · ¥${formatCnyCredits(e.credits, creditsPerYuan)}`,
        }, [], d),
      ], d)
    }),
  ], d)
}

export function buildProjectCsvWithLanes(proj, creditsPerYuan, statusLabel, sanitizeCsvCell) {
  const headers = [
    '项目ID', '项目名称', '状态', '轮次',
    '未命中输入Tokens', '缓存命中Tokens', '输出Tokens', '计费Tokens',
    '已扣积分', '折合人民币(元)', '更新时间',
    '主顾问Tokens', '专才Tokens', '主顾问费用(元)', '专才费用(元)',
  ]
  const fdTokens = nonNegInt(proj.frontdeskBillableTokens ?? proj.usageByLane?.frontdesk?.billableTokens)
  const wkTokens = nonNegInt(proj.workerBillableTokens ?? proj.usageByLane?.worker?.billableTokens)
  const fdCredits = nonNegInt(proj.frontdeskCreditsCharged ?? proj.usageByLane?.frontdesk?.creditsCharged)
  const wkCredits = nonNegInt(proj.workerCreditsCharged ?? proj.usageByLane?.worker?.creditsCharged)
  const values = [
    proj.projectId, proj.title, statusLabel, proj.turnCount,
    proj.inputTokens, proj.cacheReadTokens, proj.outputTokens, proj.billableTokens,
    proj.chargedCredits, formatCnyCredits(proj.chargedCredits, creditsPerYuan), proj.updatedAt,
    fdTokens, wkTokens, formatCnyCredits(fdCredits, creditsPerYuan), formatCnyCredits(wkCredits, creditsPerYuan),
  ]
  return `\uFEFF${headers.map(sanitizeCsvCell).join(',')}\n${values.map(sanitizeCsvCell).join(',')}\n`
}

export const STATUS_LABELS_ZH = Object.freeze({
  open: '进行中', in_progress: '协作中', awaiting_customer: '待确认',
  delivered: '已交付', completed: '已完成', archived: '已归档', cancelled: '已取消',
})

export function formatTokensCompact(n) {
  return formatTokensShort(n)
}

export function formatUpdatedShort(iso) {
  if (!iso) return '—'
  const s = String(iso)
  return s.length >= 16 ? `${s.slice(5, 10)} ${s.slice(11, 16)}` : s.slice(0, 10)
}

export function computeCacheHitPct(inputTokens, cacheReadTokens) {
  const denom = Math.max(0, inputTokens) + Math.max(0, cacheReadTokens)
  return denom <= 0 ? 0 : Math.round((Math.max(0, cacheReadTokens) / denom) * 100)
}

export function normalizeProjectUsageRows(rows) {
  if (!Array.isArray(rows)) return []
  return rows
    .filter((r) => r && typeof r === 'object' && r.projectId)
    .map((r) => ({
      projectId: String(r.projectId),
      title: String(r.title || '未命名工程'),
      status: String(r.status || 'open'),
      turnCount: nonNegInt(r.turnCount),
      inputTokens: nonNegInt(r.inputTokens),
      cacheReadTokens: nonNegInt(r.cacheReadTokens),
      outputTokens: nonNegInt(r.outputTokens),
      billableTokens: nonNegInt(r.billableTokens),
      chargedCredits: nonNegInt(r.chargedCredits),
      frontdeskBillableTokens: nonNegInt(r.frontdeskBillableTokens),
      workerBillableTokens: nonNegInt(r.workerBillableTokens),
      frontdeskCreditsCharged: nonNegInt(r.frontdeskCreditsCharged),
      workerCreditsCharged: nonNegInt(r.workerCreditsCharged),
      workerArrearsCredits: nonNegInt(r.workerArrearsCredits),
      workerQuotaState: String(r.workerQuotaState || 'available'),
      usageByLane: normalizeUsageByLane(r.usageByLane),
      updatedAt: String(r.updatedAt || ''),
    }))
}

function createLedgerChevronSvg(docOverride) {
  return svgEl('svg', {
    width: '11', height: '11', viewBox: '0 0 12 12', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.6', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  }, [svgEl('path', { d: 'M4.2 2.5 7.8 6l-3.6 3.5' }, [], docOverride)], docOverride)
}

export function buildProjectLedgerRowNode(
  d,
  proj,
  { cpy = 100, isOpen = false, showTokenSplit = true, onToggle = null, onExportCsv = null } = {},
) {
  const rawTotal = proj.inputTokens + proj.cacheReadTokens + proj.outputTokens
  const displayTokens = proj.billableTokens > 0 ? proj.billableTokens : rawTotal
  const cachePct = computeCacheHitPct(proj.inputTokens, proj.cacheReadTokens)
  const statusLabel = STATUS_LABELS_ZH[proj.status] || proj.status
  const splitSummary = showTokenSplit
    ? ` · 输入 ${formatTokensShort(proj.inputTokens)}（缓存命中 ${formatTokensShort(proj.cacheReadTokens)} · ${cachePct}%）/ 输出 ${formatTokensShort(proj.outputTokens)}`
    : ''

  const headBtn = h('button', {
    type: 'button', class: 'v5x-ledger-proj-head', 'aria-expanded': String(isOpen),
    dataset: { toggleProject: proj.projectId },
    on: { click: () => onToggle?.(proj.projectId) },
  }, [
    h('span', { class: 'v5x-ledger-chev', 'aria-hidden': 'true' }, [createLedgerChevronSvg(d)], d),
    h('div', { class: 'v5x-ledger-pmeta' }, [
      h('div', { class: 'v5x-ledger-pname', text: proj.title }, [], d),
      h('div', { class: 'v5x-ledger-psub', text: `${statusLabel}${splitSummary}` }, [], d),
    ], d),
    h('div', { class: 'v5x-ledger-col-num', text: `${proj.turnCount} 轮` }, [], d),
    h('div', { class: 'v5x-ledger-col-num', text: `${formatTokensShort(displayTokens)} tokens` }, [], d),
    h('div', { class: 'v5x-ledger-col-cost', text: `¥${formatCnyCredits(proj.chargedCredits, cpy)}` }, [], d),
  ], d)

  const children = [headBtn]
  if (isOpen) {
    const shareBase = Math.max(1, rawTotal)
    const breakdownRows = [
      { dot: 'is-in', label: '未命中输入 (Input)', desc: '新上下文与指令输入', tokens: proj.inputTokens, pct: Math.round((proj.inputTokens / shareBase) * 100), note: '100% 计权' },
      { dot: 'is-cache', label: '缓存命中 (Cache Read)', desc: '上下文前缀复用显著降本', tokens: proj.cacheReadTokens, pct: Math.round((proj.cacheReadTokens / shareBase) * 100), note: `命中率 ${cachePct}%` },
      { dot: 'is-out', label: '模型输出 (Output)', desc: '交付成稿、审校与工具输出', tokens: proj.outputTokens, pct: Math.round((proj.outputTokens / shareBase) * 100), note: `${proj.turnCount} 轮协作` },
    ]
    const detailTable = h('table', { class: 'v5x-detail-table' }, [
      h('thead', {}, [h('tr', {}, [
        h('th', { text: '用量组成' }, [], d),
        h('th', { class: 'is-r', text: 'Tokens' }, [], d),
        h('th', { text: '构成占比' }, [], d),
        h('th', { class: 'is-r', text: '计费与说明' }, [], d),
      ], d)], d),
      h('tbody', {}, breakdownRows.map((row) => h('tr', {}, [
        h('td', {}, [
          h('div', { class: 'v5x-detail-name' }, [
            h('span', { class: `v5x-detail-dot ${row.dot}`, 'aria-hidden': 'true' }, [], d),
            h('span', { text: row.label }, [], d),
          ], d),
          h('div', { class: 'v5x-detail-sub', text: row.desc }, [], d),
        ], d),
        h('td', { class: 'is-r v5x-mono', text: row.tokens.toLocaleString('en-US') }, [], d),
        h('td', {}, [h('div', { class: 'v5x-share-bar' }, [
          h('div', { class: 'v5x-share-track' }, [
            h('div', { class: `v5x-share-fill ${row.dot}`, style: { width: `${Math.min(100, row.pct)}%` } }, [], d),
          ], d),
          h('span', { class: 'v5x-share-pct v5x-mono', text: `${row.pct}%` }, [], d),
        ], d)], d),
        h('td', { class: 'is-r v5x-detail-note', text: row.note }, [], d),
      ], d)), d),
    ], d)
    const detailFoot = h('div', { class: 'v5x-ledger-foot' }, [
      h('span', {}, [
        '计费加权 ',
        h('strong', { class: 'v5x-mono', text: `${formatTokensShort(proj.billableTokens)} tokens` }, [], d),
        ' · 已结算 ',
        h('strong', { class: 'v5x-mono', text: `¥${formatCnyCredits(proj.chargedCredits, cpy)}` }, [], d),
        `（${proj.chargedCredits.toLocaleString('en-US')} 积分）· 更新于 ${formatUpdatedShort(proj.updatedAt)}`,
      ], d),
      h('button', {
        type: 'button', class: 'v5x-micro-btn', dataset: { exportProjectCsv: proj.projectId },
        text: '导出明细 CSV', on: { click: () => onExportCsv?.(proj) },
      }, [], d),
    ], d)
    const laneSplitNode = buildProjectLaneSplitNode(d, proj, cpy)
    children.push(
      h('div', { class: 'v5x-ledger-details' }, laneSplitNode ? [laneSplitNode, detailTable, detailFoot] : [detailTable, detailFoot], d),
    )
  }

  return h('div', { class: `v5x-ledger-proj${isOpen ? ' is-open' : ''}`, dataset: { projectUsageId: proj.projectId } }, children, d)
}
