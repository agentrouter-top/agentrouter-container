// Rich Antigravity-CLI-Grade Tool-Action Translators, Output Hint Extractors,
// and Protocol Mappers (`cli_thought` & `cli_action`).
import type {
  PostAgentEventInput,
  SpecialistRoleProfile,
} from '@agentrouter-top/container-protocol'
import {
  SENSITIVE_TELEMETRY_BASENAME_RE,
  extractSafeCustomerBasename,
  sanitizeCliTelemetryField,
  sanitizeCliThoughtText,
  type SanitizedCliThought,
} from './cli-thought-sanitizer.ts'
import {
  normalizeCliToolName,
  sanitizeHonestTaskName,
  unwrapMcpToolCall,
} from './live-process-telemetry.ts'
import type {
  CliActionCategory,
  CliActionEvent,
  CliThoughtEvent,
} from './types.ts'

export {
  extractSafeCustomerBasename,
  normalizeCliToolName,
  sanitizeCliTelemetryField,
  sanitizeCliThoughtText,
  unwrapMcpToolCall,
  type SanitizedCliThought,
}

export interface TranslatedCliAction {
  category: CliActionCategory
  verb: string
  target: string
  detail?: string
}

const DEFAULT_ACTION_DETAIL_MAX_CHARS = 320

function readArgStr(args: Record<string, unknown> | undefined, keys: readonly string[]): string {
  if (!args) return ''
  for (const key of keys) {
    const val = args[key]
    if (typeof val === 'string' && val.trim()) {
      return val.trim()
    }
  }
  return ''
}

function readArgNum(args: Record<string, unknown> | undefined, keys: readonly string[]): number | null {
  if (!args) return null
  for (const key of keys) {
    const val = args[key]
    if (typeof val === 'number' && Number.isFinite(val)) return val
  }
  return null
}

function extractSkillDisplayName(rawPath: string): string {
  const m = rawPath.match(/skills[/\\]([a-zA-Z0-9._-]+)[/\\]SKILL\.md$/i)
  if (!m?.[1]) return ''
  const slug = m[1].trim()
  if (!slug || slug.includes('..')) return ''
  return slug.slice(0, 48)
}

function resolveFriendlyRole(
  rawRole: string,
  specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[],
): string {
  const clean = rawRole.replace(/^@+/, '').trim()
  if (!clean) return ''
  const lower = clean.toLowerCase()
  if (specialists) {
    for (const s of specialists) {
      if (s.id.toLowerCase() === lower && s.label.trim()) return s.label.trim()
    }
  }
  if (/[\u4e00-\u9fff]/.test(clean)) return clean.slice(0, 24)
  if (/(?:analyst|research|triage|intake)/.test(lower)) return '需求分析专员'
  if (/(?:compliance|review|qa|verify|audit)/.test(lower)) return '合规复核官'
  if (/(?:writer|draft|doc|content)/.test(lower)) return '主笔专员'
  if (/(?:lead|assemble|coordinator)/.test(lower)) return '交付负责人'
  if (/(?:design|ui|visual)/.test(lower)) return '视觉体验专员'
  return clean.replace(/[-_]+/g, ' ').slice(0, 24)
}

function resolveSafeFileTarget(
  args: Record<string, unknown> | undefined,
  knownFileNames: ReadonlyMap<string, string> | undefined,
  options: {
    secrets?: readonly string[]
    specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
  },
): string {
  const fileId = readArgStr(args, ['fileId', 'targetFileId', 'id'])
  if (fileId && knownFileNames?.has(fileId)) {
    const mapped = knownFileNames.get(fileId)!
    const safe = extractSafeCustomerBasename(mapped) || sanitizeCliTelemetryField(mapped, { ...options, maxChars: 64 })
    if (safe) return safe
  }

  const rawPath = readArgStr(args, [
    'filename',
    'targetFilename',
    'TargetFile',
    'targetFile',
    'AbsolutePath',
    'DirectoryPath',
    'directoryPath',
    'SearchDirectory',
    'path',
    'Path',
    'filePath',
    'targetPath',
    'File',
    'file',
  ])
  if (!rawPath) return ''

  const docBase = extractSafeCustomerBasename(rawPath)
  if (docBase) return docBase

  // Safe relative folder/filename without host path prefixes or sensitive extensions
  if (!/[A-Za-z]:[/\\]|^\/(?:Users|home|tmp|var|etc|opt|app|private|root)\//i.test(rawPath)) {
    const parts = rawPath.split(/[/\\]+/).filter(Boolean)
    const last = parts[parts.length - 1] ?? ''
    if (last && !SENSITIVE_TELEMETRY_BASENAME_RE.test(last.toLowerCase())) {
      return sanitizeCliTelemetryField(last, { ...options, maxChars: 64 })
    }
  }
  return ''
}

function classifyShellCommandIntent(
  args: Record<string, unknown> | undefined,
  options: {
    secrets?: readonly string[]
    specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
  },
): { target: string; detail?: string } {
  const summaryHint = readArgStr(args, ['toolSummary', 'Description', 'description'])
  const cmd = readArgStr(args, ['CommandLine', 'command', 'cmd']).toLowerCase()

  if (summaryHint) {
    const cleanHint = sanitizeCliTelemetryField(summaryHint, { ...options, maxChars: 64 })
    if (cleanHint && !/^(?:git|npm|npx|node|pwsh|bash|sh|python|curl|docker|kubectl)\b/i.test(cleanHint)) {
      return { target: cleanHint }
    }
  }

  if (/(?:docx|pdf|pandoc|libreoffice|soffice|mammoth|pdfplumber|pypdf|fitz)/.test(cmd)) {
    return { target: '解析与核验文档结构' }
  }
  if (/(?:xlsx|openpyxl|pandas|csv|excel|sheet)/.test(cmd)) {
    return { target: '统计与核对表格数据' }
  }
  if (/(?:zip|tar|unzip|7z|archive)/.test(cmd)) {
    return { target: '清点压缩包内材料' }
  }
  if (/(?:ffmpeg|ffprobe|whisper|audio)/.test(cmd)) {
    return { target: '处理语音材料转写' }
  }
  if (/(?:diff|compare|verify|check|audit|validate)/.test(cmd)) {
    return { target: '交叉校验内容一致性' }
  }
  return { target: '执行文档解析与校验' }
}

/**
 * Translate a raw CLI/MCP tool call into a concrete, customer-safe, Antigravity-CLI-grade
 * `cli_action` descriptor (`category`, `verb`, `target`, optional sanitized `detail`).
 * Strictly prevents leaking host paths, secrets/tokens, or internal tool names.
 */
export function translateToolCallToCliAction(
  toolName: string | null | undefined,
  rawArgs?: Record<string, unknown>,
  options: {
    knownFileNames?: ReadonlyMap<string, string>
    secrets?: readonly string[]
    specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
    maxDetailChars?: number
  } = {},
): TranslatedCliAction {
  const unwrapped = unwrapMcpToolCall(toolName, rawArgs)
  const args = unwrapped.args
  const raw = normalizeCliToolName(unwrapped.toolName)
  const maxDetailChars = options.maxDetailChars ?? DEFAULT_ACTION_DETAIL_MAX_CHARS
  const fieldOpts = { secrets: options.secrets, specialists: options.specialists }

  const finalize = (
    category: CliActionCategory,
    verb: string,
    target: string,
    detail?: string,
  ): TranslatedCliAction => {
    const safeVerb = sanitizeCliTelemetryField(verb, { ...fieldOpts, maxChars: 32 }) || '专项处理'
    const safeTarget = sanitizeCliTelemetryField(target, { ...fieldOpts, maxChars: 80 }) || '当前项目资料'
    const safeDetail =
      detail && maxDetailChars > 0
        ? sanitizeCliTelemetryField(detail, { ...fieldOpts, maxChars: maxDetailChars })
        : ''
    return {
      category,
      verb: safeVerb,
      target: safeTarget,
      ...(safeDetail ? { detail: safeDetail } : {}),
    }
  }

  if (!raw) {
    return finalize('analyze', '专项分析', '推进当前处理步骤')
  }

  // ---- Container Space MCP Tools ----
  if (raw === 'container_space_list') {
    const query = readArgStr(args, ['query'])
    const folder = readArgStr(args, ['folder'])
    const extensions = Array.isArray(args?.extensions)
      ? (args!.extensions as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 6)
      : []
    if (query) {
      const detailParts: string[] = []
      if (folder) detailParts.push(`目录：${folder}`)
      if (extensions.length > 0) detailParts.push(`类型：${extensions.join('、')}`)
      return finalize('search', '检索资料', `关键词「${query}」`, detailParts.join(' · '))
    }
    if (folder) {
      const cleanFolder = folder.split(/[/\\]+/).filter(Boolean).pop() || folder
      return finalize(
        'search',
        '盘点目录',
        cleanFolder,
        extensions.length > 0 ? `筛选格式：${extensions.join('、')}` : undefined,
      )
    }
    return finalize('search', '盘点目录', '项目资料空间')
  }

  if (raw === 'container_space_read' || raw === 'container_space_fetch_local') {
    const target = resolveSafeFileTarget(args, options.knownFileNames, fieldOpts) || '目标项目文档'
    const startLine = readArgNum(args, ['startLine', 'StartLine'])
    const endLine = readArgNum(args, ['endLine', 'EndLine'])
    const rangeDetail =
      startLine !== null && endLine !== null
        ? `第 ${startLine}–${endLine} 行`
        : startLine !== null
          ? `自第 ${startLine} 行起`
          : undefined
    return finalize('read', '查阅文件', target, rangeDetail)
  }

  if (raw === 'container_space_write' || raw === 'container_space_patch') {
    const target = resolveSafeFileTarget(args, options.knownFileNames, fieldOpts) || '工程文档模块'
    const summary = readArgStr(args, ['summary'])
    const editsCount = Array.isArray(args?.edits) ? args!.edits.length : 0
    const detail =
      summary || (editsCount > 0 ? `应用 ${editsCount} 处精准修订` : undefined)
    return finalize(
      'write',
      raw === 'container_space_patch' ? '修订文档' : '写入文档',
      target,
      detail,
    )
  }

  if (raw === 'container_space_organize') {
    const ops = Array.isArray(args?.operations) ? args!.operations : []
    const summary = readArgStr(args, ['summary'])
    const folders = new Set<string>()
    for (const op of ops) {
      if (op && typeof op === 'object' && !Array.isArray(op)) {
        const f = String((op as Record<string, unknown>).targetFolder ?? '').trim()
        if (f) folders.add(f.split(/[/\\]+/).filter(Boolean).pop() || f)
      }
      if (folders.size >= 4) break
    }
    const target = ops.length > 0 ? `${ops.length} 份项目资料` : '项目资料目录'
    const detail =
      summary || (folders.size > 0 ? `归档至：${[...folders].join(' · ')}` : undefined)
    return finalize('write', '整理目录', target, detail)
  }

  if (raw === 'container_space_promote') {
    const target = resolveSafeFileTarget(args, options.knownFileNames, fieldOpts) || '共享空间资产'
    return finalize('write', '沉淀资产', target, readArgStr(args, ['description']))
  }

  if (raw === 'container_list_annotations') {
    const target = resolveSafeFileTarget(args, options.knownFileNames, fieldOpts) || '文档审阅批注'
    return finalize('read', '查阅批注', target)
  }

  if (raw === 'container_resolve_annotations') {
    const ids = Array.isArray(args?.annotationIds) ? args!.annotationIds : []
    const target = ids.length > 0 ? `${ids.length} 条文档批注` : '文档审阅批注'
    return finalize('write', '处理批注', target, readArgStr(args, ['note']))
  }

  if (raw === 'container_publish_deliverables') {
    const title = readArgStr(args, ['title'])
    const version = readArgStr(args, ['version'])
    const filesCount = Array.isArray(args?.files) ? args!.files.length : 0
    const target =
      title || (filesCount > 0 ? `${filesCount} 份正式交付物` : '正式交付成果')
    const detail = [version ? `版本 ${version}` : '', readArgStr(args, ['summary'])]
      .filter(Boolean)
      .join(' · ')
    return finalize('write', '发布成果', target, detail)
  }

  if (raw === 'container_propose_vault') {
    const title = readArgStr(args, ['title'])
    const count = Array.isArray(args?.items) ? args!.items.length : 0
    const target = title || (count > 0 ? `${count} 项企业可复用资产` : '企业可复用资产')
    return finalize('write', '提炼资产', target, readArgStr(args, ['summary']))
  }

  if (raw === 'container_post_card') {
    const card =
      args?.card && typeof args.card === 'object' && !Array.isArray(args.card)
        ? (args.card as Record<string, unknown>)
        : undefined
    const title = readArgStr(card, ['title']) || readArgStr(args, ['title'])
    return finalize('write', '生成卡片', title || '交互确认卡片')
  }

  if (raw === 'container_post_message') {
    return finalize('write', '整理回复', '当前阶段回复说明')
  }

  if (raw === 'container_get_events') {
    return finalize('read', '回顾上下文', '项目沟通历史记录')
  }

  if (raw === 'container_canvas_focus') {
    const view = readArgStr(args, ['view']) || 'doc'
    const doc = resolveSafeFileTarget(args, options.knownFileNames, fieldOpts)
    const section = readArgStr(args, ['section'])
    const page = readArgNum(args, ['page'])
    const viewFallback =
      view === 'brief'
        ? '项目简报'
        : view === 'swarm'
          ? '专家白板'
          : view === 'personal'
            ? '个人资料空间'
            : '左侧文档画布'
    const detail = [section, page ? `P.${page}` : ''].filter(Boolean).join(' ')
    return finalize('read', '定位左侧预览', doc || viewFallback, detail || undefined)
  }

  if (raw === 'container_report_feedback') {
    return finalize('analyze', '提交改进反馈', '产品体验改进反馈 (不含项目原文)')
  }

  if (raw === 'container_read_platform_thread') {
    return finalize('read', '核对平台支持进度', '平台支持进度')
  }

  if (raw === 'container_reply_platform_thread' || raw === 'container_emit_signal') {
    return finalize('analyze', '同步平台支持信息', '平台支持信息')
  }

  if (raw === 'send_message' || raw === 'message_subagent') {
    const rawRecipient = readArgStr(args, ['to', 'recipient', 'agent', 'target', 'name', 'role'])
    const rawText = readArgStr(args, ['text', 'message', 'content', 'summary'])
    const mentionMatch = !rawRecipient ? rawText.match(/@([a-zA-Z0-9_\-\u4e00-\u9fff]{1,32})/) : null
    const targetName = sanitizeHonestTaskName(
      rawRecipient || mentionMatch?.[1] || '',
      '1 位专才',
      fieldOpts,
    )
    const cleanNote = rawText.replace(/^(?:@[a-zA-Z0-9_\-\u4e00-\u9fff]+\s*)+/, '').trim()
    return finalize('team', '联络专才', targetName, cleanNote || undefined)
  }

  if (
    raw === 'swarm_wait' ||
    raw === 'wait_subagent' ||
    raw === 'wait_for_subagent' ||
    raw === 'await_subagent' ||
    raw === 'container_wait_reply'
  ) {
    return finalize('team', '等待回执', '等待专才处理回执')
  }

  if (raw === 'schedule' || raw === 'cron') {
    const expr = readArgStr(args, ['CronExpression', 'cronExpression', 'cron'])
    const dur = readArgNum(args, ['DurationSeconds', 'durationSeconds'])
    const promptHint = readArgStr(args, ['Prompt', 'prompt', 'name'])
    const target = promptHint || (expr ? `定时巡检 (${expr})` : dur ? `定时任务 (${dur}s)` : '定时巡检任务')
    return finalize('command', '定时巡检', target, expr || undefined)
  }

  if (raw === 'manage_task') {
    const action = readArgStr(args, ['Action', 'action']).toLowerCase()
    if (action === 'send_input') {
      return finalize('team', '联络专才', '向后台任务发送补充指令', readArgStr(args, ['Input', 'input']))
    }
    if (action === 'status' || action === 'list') {
      return finalize('team', '等待回执', '检查后台任务运行状态')
    }
    return finalize('command', '管理后台任务', action === 'kill' ? '终止后台任务' : '更新后台任务')
  }

  if (raw === 'container_dispatch_specialist' || raw === 'invoke_subagent' || raw === 'teamwork') {
    const rawRole = readArgStr(args, ['specialistRole', 'Role', 'role', 'name'])
    const friendlyRole = rawRole ? resolveFriendlyRole(rawRole, options.specialists) : ''
    const tasks = Array.isArray(args?.tasks) ? args!.tasks : []
    const nCount = readArgNum(args, ['n'])
    const count = tasks.length > 0 ? tasks.length : nCount && nCount > 1 ? Math.floor(nCount) : 0
    const target =
      count > 1
        ? `派出 ${count} 位专才并行核查`
        : friendlyRole
          ? `派出 ${friendlyRole} 并行处理`
          : '派出专才并行核查'
    const detail = readArgStr(args, ['summary', 'Description', 'Task', 'Prompt', 'brief'])
    return finalize('team', '调动协作团队', target, detail)
  }

  if (raw === 'container_post_team_event') {
    return finalize('team', '同步团队进度', readArgStr(args, ['summary']) || '团队协同进展')
  }

  if (raw === 'swarm' || raw === 'post_message' || raw === 'read_board') {
    const action = readArgStr(args, ['action']).toLowerCase()
    if (raw === 'swarm' && action === 'add') {
      const tasks = Array.isArray(args?.tasks) ? args!.tasks : []
      const nCount = readArgNum(args, ['n'])
      const count = tasks.length > 0 ? tasks.length : nCount && nCount > 1 ? Math.floor(nCount) : 0
      const roleName = readArgStr(args, ['name'])
      const friendly = roleName ? resolveFriendlyRole(roleName, options.specialists) : ''
      const target =
        count > 1
          ? `派出 ${count} 位专家并行协作`
          : friendly
            ? `增派 ${friendly} 协同攻坚`
            : '增派协作专家'
      return finalize('team', '调动协作团队', target, readArgStr(args, ['brief']))
    }
    if (raw === 'swarm' && (action === 'models' || action === 'status')) {
      return finalize('team', '协作团队状态', '核对专家团在线编组')
    }
    if (raw === 'post_message') {
      return finalize('team', '同步团队意见', '专家团协同留言', readArgStr(args, ['text']))
    }
    if (raw === 'read_board') {
      return finalize('team', '查阅协同看板', '同步专家团最新进展')
    }
    return finalize('team', '调动协作团队', '协调多专才并行推进')
  }

  // ---- Native Local CLI Tools ----
  if (raw === 'read_file' || raw === 'view_file') {
    const rawPath = readArgStr(args, ['Path', 'path', 'file'])
    const lowerPath = rawPath.toLowerCase()
    if (lowerPath.includes('.agents/skills') || lowerPath.includes('skill.md')) {
      const skillName = extractSkillDisplayName(rawPath)
      return finalize('read', '调取方法论', skillName ? `专项规范 · ${skillName}` : '行业方法论规范')
    }
    if (lowerPath.endsWith('agents.md')) {
      return finalize('read', '加载规范', '项目协作规范')
    }
    const safeTarget = resolveSafeFileTarget(args, options.knownFileNames, fieldOpts) || '参考文稿'
    const startLine = readArgNum(args, ['StartLine', 'startLine'])
    const endLine = readArgNum(args, ['EndLine', 'endLine'])
    const rangeDetail =
      startLine !== null && endLine !== null ? `第 ${startLine}–${endLine} 行` : undefined
    return finalize('read', '查阅文件', safeTarget, rangeDetail)
  }

  if (raw === 'view_file_outline' || raw === 'view_code_item') {
    const safeTarget = resolveSafeFileTarget(args, options.knownFileNames, fieldOpts) || '项目文稿结构'
    return finalize('read', '查阅文件结构', safeTarget)
  }

  if (raw === 'write_to_file' || raw === 'multi_replace_file_content') {
    const safeTarget = resolveSafeFileTarget(args, options.knownFileNames, fieldOpts) || '项目文稿'
    return finalize('write', '修订文稿', safeTarget)
  }

  if (raw === 'write_file' || raw === 'edit_file' || raw === 'replace_file_content') {
    const safeTarget = resolveSafeFileTarget(args, options.knownFileNames, fieldOpts) || '项目文稿'
    return finalize(
      'write',
      raw === 'write_file' ? '编写文档' : '修订文档',
      safeTarget,
    )
  }

  if (raw === 'search_web' || raw === 'web_search') {
    const q = readArgStr(args, ['query', 'q'])
    return finalize('search', '检索外部资料', q || '外部行业参考信息')
  }

  if (raw === 'list_dir') {
    const safeTarget = resolveSafeFileTarget(args, options.knownFileNames, fieldOpts) || '项目资料目录'
    return finalize('search', '盘点目录', safeTarget)
  }

  if (raw === 'find_by_name') {
    const q = readArgStr(args, ['Pattern', 'pattern', 'Query', 'query'])
    const safeTarget = q || resolveSafeFileTarget(args, options.knownFileNames, fieldOpts) || '项目资料目录'
    return finalize('search', '检索目录', safeTarget)
  }

  if (raw === 'grep_search') {
    const q = readArgStr(args, ['Query', 'query', 'Pattern', 'pattern'])
    return finalize('search', '检索文档内容', q || '项目资料关键词')
  }

  if (raw === 'command_status' || raw === 'send_command_input') {
    return finalize('command', '查看命令进度', '后台校验任务进度')
  }

  if (raw === 'run_command' || raw === 'bash' || raw === 'shell' || raw === 'run_workflow') {
    const intent = classifyShellCommandIntent(args, fieldOpts)
    return finalize('command', '执行校验', intent.target, intent.detail)
  }

  return finalize('analyze', '专项分析', '推进当前处理步骤')
}

/**
 * Inspect a sanitized/raw tool output payload (e.g. from `container_space_list` or
 * `container_space_read`) to discover `fileId -> safeFilename` mappings and concrete file counts
 * so `cli_action` targets stay rich (e.g. `356 份项目资料`, `南网2025规范.docx`).
 */
export function extractFileHintsFromToolOutput(
  rawOutput: string | null | undefined,
  knownFileNames: Map<string, string>,
): { totalFilesCount?: number; singleFilename?: string } {
  if (!rawOutput || typeof rawOutput !== 'string') return {}
  const trimmed = rawOutput.trim()
  if (!trimmed) return {}

  const braceStart = trimmed.indexOf('{')
  const jsonSlice = braceStart >= 0 ? trimmed.slice(braceStart) : trimmed
  let parsed: Record<string, unknown> | null = null
  try {
    const val = JSON.parse(jsonSlice)
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      parsed = val as Record<string, unknown>
    }
  } catch {
    parsed = null
  }

  if (!parsed) {
    const countMatch = trimmed.match(/"(?:totalFiles|total_files|fileCount|projectFilesCount)"\s*:\s*(\d+)/)
    if (countMatch?.[1]) {
      const n = Number(countMatch[1])
      if (Number.isInteger(n) && n > 0) return { totalFilesCount: n }
    }
    return {}
  }

  let totalFilesCount: number | undefined
  let singleFilename: string | undefined

  const registerList = (arr: unknown) => {
    if (!Array.isArray(arr)) return 0
    for (const item of arr) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rec = item as Record<string, unknown>
      const id = typeof rec.id === 'string' ? rec.id : typeof rec.fileId === 'string' ? rec.fileId : ''
      const fname = typeof rec.filename === 'string' ? rec.filename : typeof rec.name === 'string' ? rec.name : ''
      if (id && fname) {
        const safe = extractSafeCustomerBasename(fname)
        if (safe) knownFileNames.set(id, safe)
      }
    }
    return arr.length
  }

  const directTotal =
    typeof parsed.totalFiles === 'number'
      ? parsed.totalFiles
      : typeof parsed.total === 'number'
        ? parsed.total
        : typeof parsed.fileCount === 'number'
          ? parsed.fileCount
          : null
  if (directTotal !== null && Number.isFinite(directTotal) && directTotal > 0) {
    totalFilesCount = Math.floor(directTotal)
  }

  const countProject = registerList(parsed.projectFiles)
  const countFiles = registerList(parsed.files)
  registerList(parsed.sharedCustomer)
  registerList(parsed.sharedStudio)

  if (totalFilesCount === undefined) {
    const sum = countProject || countFiles
    if (sum > 0) totalFilesCount = sum
  }

  const singleId = typeof parsed.fileId === 'string' ? parsed.fileId : typeof parsed.id === 'string' ? parsed.id : ''
  const singleRawName = typeof parsed.filename === 'string' ? parsed.filename : ''
  if (singleRawName) {
    const safe = extractSafeCustomerBasename(singleRawName)
    if (safe) {
      singleFilename = safe
      if (singleId) knownFileNames.set(singleId, safe)
    }
  }

  return {
    ...(totalFilesCount !== undefined ? { totalFilesCount } : {}),
    ...(singleFilename ? { singleFilename } : {}),
  }
}

/**
 * Map a structured `CliThoughtEvent` into a 100% protocol-schema-valid `PostAgentEventInput`
 * (`payload.kind === 'team_activity'`, `taskType === 'cli_thought'`).
 */
export function mapCliThoughtToAgentEvent(
  event: CliThoughtEvent,
  ctx: {
    projectId: string
    agentRole: string
    agentLabel: string
    lane: 'frontdesk' | 'worker'
    emitTick?: number
  },
): PostAgentEventInput {
  const durationMs = Math.max(0, Math.round(event.durationMs))
  const isActive = event.status === 'running' || event.status === 'thinking'
  const tickSuffix =
    event.status === 'done'
      ? 'done'
      : event.status === 'failed'
        ? 'failed'
        : event.status === 'waiting'
          ? 'waiting'
          : `t${ctx.emitTick ?? Math.floor(durationMs / 1000)}`
  const safeTurn = event.turnKey.slice(0, 128)
  const safeThought = (event.eventId || event.thoughtId).slice(0, 128)
  const rawPreview = isActive && event.excerpt ? event.excerpt : event.summary
  const safePreview = rawPreview.slice(0, 160)
  const safeBody = (event.fullText || event.summary).slice(0, 2000)
  const safeLabel = sanitizeHonestTaskName(ctx.agentLabel, ctx.agentRole).slice(0, 120)

  return {
    idempotencyKey: `ct:${ctx.projectId}:${safeThought}:${tickSuffix}`.slice(0, 128),
    actor: {
      name: safeLabel,
      agentRole: ctx.agentRole.slice(0, 64),
      agentLabel: safeLabel,
      waveId: safeTurn,
      dispatchId: safeThought,
    },
    payload: {
      kind: 'team_activity',
      agentRole: ctx.agentRole.slice(0, 64),
      agentLabel: safeLabel,
      status:
        event.status === 'done'
          ? 'done'
          : event.status === 'failed'
            ? 'error'
            : event.status === 'waiting'
              ? 'reviewing'
              : 'working',
      waveId: safeTurn,
      dispatchId: safeThought,
      taskType: 'cli_thought',
      targetScope: `ms:${durationMs}`,
      targetSection: safePreview,
      summary: safeBody,
      ...(event.status === 'done' ? { progress: 100 } : {}),
      lane: ctx.lane,
    },
  }
}

/**
 * Map a structured `CliActionEvent` into a 100% protocol-schema-valid `PostAgentEventInput`
 * (`payload.kind === 'team_activity'`, `taskType === 'cli_action' | 'canvas_focus' | 'feedback'`).
 */
export function mapCliActionToAgentEvent(
  event: CliActionEvent,
  ctx: {
    projectId: string
    agentRole: string
    agentLabel: string
    lane: 'frontdesk' | 'worker'
  },
): PostAgentEventInput {
  const safeTurn = event.turnKey.slice(0, 128)
  const safeAction = (event.eventId || event.actionId).slice(0, 128)
  const durMsStr =
    typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)
      ? String(Math.max(0, Math.round(event.durationMs)))
      : ''
  const wireVerb = event.processVerb || event.verb
  const wireTarget = event.processTarget || event.target
  const targetScope = event.processKind
    ? `${event.processKind}|${event.status}|${wireVerb}|${durMsStr}`.slice(0, 256)
    : `${event.category}|${wireVerb}${durMsStr ? `|${durMsStr}` : ''}`.slice(0, 256)
  const targetSection = wireTarget.slice(0, 256)
  const headline = (event.summary || `${wireVerb} ${wireTarget}`).trim()
  const fullSummary = (event.detail && !headline.includes(event.detail) ? `${headline}\n${event.detail}` : headline).slice(0, 2000)
  const taskType =
    event.processKind === 'canvas_focus'
      ? 'canvas_focus'
      : event.processKind === 'feedback'
        ? 'feedback'
        : 'cli_action'
  const safeLabel = sanitizeHonestTaskName(ctx.agentLabel, ctx.agentRole).slice(0, 120)

  return {
    idempotencyKey: `ca:${ctx.projectId}:${safeAction}:${event.status}`.slice(0, 128),
    actor: {
      name: safeLabel,
      agentRole: ctx.agentRole.slice(0, 64),
      agentLabel: safeLabel,
      waveId: safeTurn,
      dispatchId: safeAction,
    },
    payload: {
      kind: 'team_activity',
      agentRole: ctx.agentRole.slice(0, 64),
      agentLabel: safeLabel,
      status:
        event.status === 'done'
          ? 'done'
          : event.status === 'failed'
            ? 'error'
            : event.status === 'waiting'
              ? 'reviewing'
              : 'working',
      waveId: safeTurn,
      dispatchId: safeAction,
      taskType,
      targetScope,
      targetSection,
      summary: fullSummary,
      ...(event.status === 'done' ? { progress: 100 } : {}),
      lane: ctx.lane,
    },
  }
}
