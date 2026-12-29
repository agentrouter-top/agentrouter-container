// Pure-DOM subagent execution tree section rendered inside L2+ expandable ops trace.

import { formatCompactTokens } from '../state.js'
import { SUBAGENT_NODE_STATUS_LABELS } from './constants.js'
import { sanitizeSubagentEdgeText, sanitizeSubagentToolChip } from './sanitizer.js'

export function renderSubagentTreeSection(subagentTree) {
  if (!subagentTree || !Array.isArray(subagentTree.nodes) || subagentTree.nodes.length === 0) {
    return null
  }
  const section = document.createElement('div')
  section.className = 'team-subagent-tree'

  const head = document.createElement('div')
  head.className = 'team-subagent-tree-head'

  const title = document.createElement('span')
  title.className = 'team-subagent-tree-title'
  title.textContent = '子协作链路'

  const meta = document.createElement('span')
  meta.className = 'team-subagent-tree-meta mono'
  const totalCount = Number(subagentTree.totalNodes || subagentTree.nodes.length)
  meta.textContent = subagentTree.truncated ? `${totalCount} 节点 · 已精简` : `${totalCount} 节点`

  head.append(title, meta)
  section.appendChild(head)

  const cleanSummary = subagentTree.summary ? sanitizeSubagentEdgeText(subagentTree.summary) : ''
  if (cleanSummary) {
    const summaryEl = document.createElement('div')
    summaryEl.className = 'team-subagent-tree-summary'
    summaryEl.textContent = cleanSummary
    section.appendChild(summaryEl)
  }

  const list = document.createElement('div')
  list.className = 'team-subagent-tree-list'

  for (const node of subagentTree.nodes) {
    const clampedDepth = Math.max(0, Math.min(Number(node?.depth || 0) || 0, 4))
    const row = document.createElement('div')
    row.className = `team-subagent-tree-node status-${node.status || 'running'}`
    row.dataset.depth = String(clampedDepth)
    if (clampedDepth > 0) {
      row.style.marginLeft = `${clampedDepth * 14}px`
    }

    const rowHead = document.createElement('div')
    rowHead.className = 'team-subagent-tree-node-head'

    const roleEl = document.createElement('span')
    roleEl.className = 'team-subagent-role'
    roleEl.textContent = sanitizeSubagentEdgeText(node.role || '') || '协作节点'
    rowHead.appendChild(roleEl)

    const statusEl = document.createElement('span')
    statusEl.className = `team-subagent-status status-${node.status || 'running'}`
    statusEl.textContent = SUBAGENT_NODE_STATUS_LABELS[node.status] || '进行中'
    rowHead.appendChild(statusEl)

    const cleanModel = node.model ? sanitizeSubagentEdgeText(node.model) : ''
    if (cleanModel) {
      const modelEl = document.createElement('span')
      modelEl.className = 'team-subagent-model mono'
      modelEl.textContent = cleanModel
      rowHead.appendChild(modelEl)
    }

    const totalTokens =
      Number(node.inputTokens || 0) +
      Number(node.cacheReadTokens || 0) +
      Number(node.outputTokens || 0)
    if (totalTokens > 0 || Number(node.stepCount || 0) > 0) {
      const tokEl = document.createElement('span')
      tokEl.className = 'team-subagent-tokens mono'
      tokEl.textContent =
        totalTokens > 0
          ? `${formatCompactTokens(totalTokens)} tokens`
          : `${Number(node.stepCount || 0)} 步`
      rowHead.appendChild(tokEl)
    }

    row.appendChild(rowHead)

    if (Array.isArray(node.toolNames) && node.toolNames.length > 0) {
      const cleanChips = node.toolNames.map((t) => sanitizeSubagentToolChip(t)).filter(Boolean)
      if (cleanChips.length > 0) {
        const toolsEl = document.createElement('div')
        toolsEl.className = 'team-subagent-tools'
        for (const toolName of cleanChips) {
          const chip = document.createElement('span')
          chip.className = 'team-subagent-tool-chip mono'
          chip.textContent = toolName
          toolsEl.appendChild(chip)
        }
        row.appendChild(toolsEl)
      }
    }

    list.appendChild(row)
  }

  section.appendChild(list)
  return section
}
