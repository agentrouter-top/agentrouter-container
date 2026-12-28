// Chat-First (95% Alignment Mode) Watch enforcement & Frontdesk prompt contract.
import { isChatFirstProject, type Project } from '@agentrouter-top/container-protocol'

export const CHAT_FIRST_ALIGNMENT_HOLD_REASON = 'chat_first_alignment_hold' as const

export function isChatFirstAlignmentActive(
  project: Pick<Project, 'collaborationMode'> | null | undefined,
): boolean {
  return isChatFirstProject(project)
}

export function buildChatFirstAlignmentPromptLines(
  project: Pick<Project, 'collaborationMode'> | null | undefined,
): string[] {
  if (!isChatFirstAlignmentActive(project)) return []
  return [
    '## 聊天模式（先聊清楚 / 95% 对齐）— Hard Dialogue-Only Guard',
    '- **Active Collaboration Mode**: `chat_first`（聊天模式 · 先聊清楚）。在需求对齐度达到 **≥95%** 且用户明确点击 **「确认对齐，开始执行」**（或切换至 `自主推进`）之前，严格保持**仅对话澄清**：',
    '  1. **禁止改动文件与派发执行**：本模式下**严禁**写入/修改任何工作区或交付文件、**严禁**调用 `container_dispatch_specialist` 或触发后台制作/构建任务；可只读查看已有参考材料以辅助澄清。',
    '  2. **每轮必须给出 3 个具体方案并标注「推荐」**：每次澄清回复都必须提供 **3 个具体可落地的选项/建议**（如 `方案 1`、`方案 2`、`方案 3`），并在最合适的一项上清晰标注 **`推荐`**，简明说明推荐理由与权衡。',
    '  3. **≥95% 对齐收口引导**：在回复中自然同步当前对齐判断；当核心目标、范围边界、关键约束与交付口径已清晰（对齐度 **≥95%**）时，整理一份简明的结构化「需求对齐摘要」，并明确邀请用户点击输入框上方的 **「确认对齐，开始执行」** 按钮（或切回 `自主推进`）以正式启动执行。',
  ]
}

export function appendChatFirstAlignmentSection(
  lines: string[],
  project: Pick<Project, 'collaborationMode'> | null | undefined,
): void {
  const section = buildChatFirstAlignmentPromptLines(project)
  if (section.length === 0) return
  lines.push('', ...section)
}
