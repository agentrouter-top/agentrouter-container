// Pure display formatters & A4 canvas fit-scale geometry helpers.

import {
  A4_DESK_PAD_X,
  A4_MARGIN_COL_WIDTH,
  A4_MIN_SCALE,
  A4_ROW_GAP,
  A4_WIDTH_PX,
} from './store.js'

export function formatYuan(credits, creditsPerYuan = 100) {
  const yuan = Number(credits || 0) / Number(creditsPerYuan || 100)
  return `¥${yuan.toFixed(2)}`
}

export function formatYuanShort(credits, creditsPerYuan = 100) {
  const yuan = Number(credits || 0) / Number(creditsPerYuan || 100)
  return Number.isInteger(yuan) ? `¥${yuan}` : `¥${yuan.toFixed(2)}`
}

export function formatCredits(credits, creditsPerYuan = 100) {
  const n = Number(credits || 0)
  return `${formatYuan(n, creditsPerYuan)}（${n.toLocaleString('zh-CN')} 积分）`
}

export function formatBytes(bytes) {
  const n = Number(bytes || 0)
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MB`
  const gb = n / (1024 * 1024 * 1024)
  return Number.isInteger(gb) ? `${gb} GB` : `${gb.toFixed(2)} GB`
}

export function formatTime(iso) {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

export function formatFullTime(iso) {
  if (!iso) return ''
  try {
    return new Date(iso).toLocaleString('zh-CN')
  } catch {
    return iso
  }
}

export function formatCompactTokens(value) {
  const n = Number(value || 0)
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 10_000) {
    const wan = n / 10_000
    return `${Number.isInteger(wan) ? wan : wan.toFixed(wan >= 100 ? 0 : 1)}万`
  }
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return n.toLocaleString('zh-CN')
}

export function computeA4FitScale(viewportWidthPx, hasMarginNotes = true) {
  const vw = Math.max(0, Number(viewportWidthPx) || 0)
  const reserved = hasMarginNotes
    ? A4_MARGIN_COL_WIDTH + A4_ROW_GAP + A4_DESK_PAD_X
    : A4_DESK_PAD_X
  const availForPaper = Math.max(360, vw - reserved)
  const raw = Math.floor((availForPaper / A4_WIDTH_PX) * 100) / 100
  return Math.min(1.0, Math.max(A4_MIN_SCALE, raw))
}
