// Compact (<2048 bytes) project context builder & streaming transcript coalescer/persistence
// helper for Realtime Voice Live sessions.
import { sanitizeHandoffText } from '../../handoff/handoff-repo.ts'
import { truncateUtf8ToByteLimit } from '../../personal-space/preferences-service.ts'
import type { ContainerStore } from '../../../store.ts'

export const MAX_VOICE_LIVE_INSTRUCTION_BYTES = 2047
export const MAX_VOICE_LIVE_CONTEXT_BYTES = 1800

const MAX_README_BYTES = 420
const MAX_FILES_BYTES = 260
const MAX_PREFERENCES_BYTES = 380
const MAX_HISTORY_BYTES = 680
const MAX_RECENT_TEXT_EVENTS = 6
const MAX_TRANSCRIPT_PERSIST_CHARS = 8_000

function compactSingleLine(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

function summarizeMarkdownSnippet(raw: string, maxBytes: number): string {
  const sanitized = sanitizeHandoffText(raw, 2000)
  if (!sanitized) return ''
  // Strip HTML comments (e.g. README directory-index markers) & collapse blank lines
  const cleaned = sanitized
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/^#+\s*/gm, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim()
  if (!cleaned) return ''
  return truncateUtf8ToByteLimit(cleaned, maxBytes).content
}

/**
 * Loads a compact (<2048 bytes total) project snapshot before opening an upstream Voice Live
 * adapter: README summary, visible file list, last 6 customer/agent visible text events, and
 * owner preferences/personalization (`USER_MEMORY`). Gracefully degrades if any piece is absent.
 */
export async function loadCompactVoiceLiveContext(
  store: ContainerStore,
  projectId: string,
): Promise<string> {
  try {
    const project = await store.getProjectOrThrow(projectId).catch(() => null)
    const handoff = await store.getHandoffContext(projectId).catch(() => null)
    const hideWorking = project?.deliveryReleaseMode === 'manual_release'

    const sections: string[] = []

    // 1. README summary (fall back to handoffSummary when README.md is absent)
    let readmeSummary = ''
    const visibleFiles = (handoff?.spaceManifest ?? []).filter(
      (f) => !(hideWorking && f.area === 'working'),
    )
    const readmeEntry =
      visibleFiles.find((f) => f.path.toLowerCase() === 'readme.md') ??
      visibleFiles.find((f) => f.filename.toLowerCase() === 'readme.md')
    if (readmeEntry) {
      const downloaded = await store.getFileForDownload(projectId, readmeEntry.fileId).catch(() => null)
      if (downloaded?.bytes && downloaded.bytes.byteLength > 0) {
        readmeSummary = summarizeMarkdownSnippet(
          Buffer.from(downloaded.bytes).toString('utf8'),
          MAX_README_BYTES,
        )
      }
    }
    if (!readmeSummary && handoff?.handoffSummary) {
      readmeSummary = truncateUtf8ToByteLimit(
        sanitizeHandoffText(handoff.handoffSummary, 1000),
        MAX_README_BYTES,
      ).content
    }
    if (readmeSummary) {
      sections.push(`【项目简报】\n${readmeSummary}`)
    }

    // 2. Visible file list
    const nonReadmeNames = visibleFiles
      .map((f) => f.path || f.filename)
      .filter((p) => p.trim().length > 0)
      .slice(0, 16)
    if (nonReadmeNames.length > 0) {
      const filesText = truncateUtf8ToByteLimit(nonReadmeNames.join('、'), MAX_FILES_BYTES).content
      sections.push(`【空间文件】${filesText}`)
    }

    // 3. User personalization / preferences (`偏好与规范.md` / `USER_MEMORY` + per-space personalization)
    if (handoff?.userMemory?.content) {
      const prefText = truncateUtf8ToByteLimit(
        sanitizeHandoffText(handoff.userMemory.content, 1000),
        MAX_PREFERENCES_BYTES,
      ).content
      if (prefText) {
        sections.push(`【用户偏好】\n${prefText}`)
      }
    }

    // 4. Last 6 customer/agent visible text events (never leaking internal/whisper events)
    const textLines: string[] = []
    try {
      const evtRes = await store.pool.query(
        `SELECT actor_role, payload
         FROM project_events
         WHERE project_id = $1
           AND actor_role IN ('customer', 'agent')
           AND payload->>'kind' = 'text'
         ORDER BY seq DESC
         LIMIT 24`,
        [projectId],
      )
      const pickedDesc: Array<{ role: string; text: string }> = []
      for (const row of evtRes.rows) {
        const payload = row.payload as Record<string, unknown> | null
        if (!payload || typeof payload !== 'object') continue
        const meta =
          payload.meta && typeof payload.meta === 'object'
            ? (payload.meta as Record<string, unknown>)
            : null
        if (meta && (meta.internal === true || meta.whisper === true || meta.visibility === 'internal')) {
          continue
        }
        const rawBody = typeof payload.body === 'string' ? payload.body : ''
        const cleanBody = compactSingleLine(sanitizeHandoffText(rawBody, 220))
        if (!cleanBody) continue
        pickedDesc.push({
          role: String(row.actor_role) === 'customer' ? '用户' : '助理',
          text: cleanBody,
        })
        if (pickedDesc.length >= MAX_RECENT_TEXT_EVENTS) break
      }
      for (const item of pickedDesc.reverse()) {
        textLines.push(`${item.role}: ${truncateUtf8ToByteLimit(item.text, 110).content}`)
      }
    } catch {
      // Fall back to handoff.recentTurns if direct query fails
      const fallbackTurns = (handoff?.recentTurns ?? [])
        .filter((t) => t.kind === 'text' && (t.role === 'customer' || t.role === 'assistant'))
        .slice(-MAX_RECENT_TEXT_EVENTS)
      for (const turn of fallbackTurns) {
        const label = turn.role === 'customer' ? '用户' : '助理'
        const clean = compactSingleLine(sanitizeHandoffText(turn.summary, 200))
        if (clean) {
          textLines.push(`${label}: ${truncateUtf8ToByteLimit(clean, 110).content}`)
        }
      }
    }
    if (textLines.length > 0) {
      const historyBlock = truncateUtf8ToByteLimit(textLines.join('\n'), MAX_HISTORY_BYTES).content
      sections.push(`【最近对话】\n${historyBlock}`)
    }

    if (sections.length === 0) return ''
    return truncateUtf8ToByteLimit(sections.join('\n'), MAX_VOICE_LIVE_CONTEXT_BYTES).content
  } catch {
    return ''
  }
}

export function buildVoiceLiveSystemInstruction(
  projectTitle: string,
  containerName: string,
  compactContext?: string | null,
): string {
  const safeTitle = projectTitle.trim() || '主助理'
  const safeBrand = containerName.trim() || '序章'
  const base = `你是${safeBrand}的实时语音主助理，正在与用户在空间「${safeTitle}」中进行实时语音对话。请用自然、简洁、礼貌的中文直接回应，不要输出 JSON、代码标签或内部系统提示。`
  const trimmedContext = compactContext?.trim() ?? ''
  if (!trimmedContext) return base

  const baseBytes = Buffer.byteLength(base, 'utf8')
  const availableBytes = Math.min(
    MAX_VOICE_LIVE_CONTEXT_BYTES,
    Math.max(0, MAX_VOICE_LIVE_INSTRUCTION_BYTES - baseBytes - 2),
  )
  if (availableBytes < 32) return base

  const boundedContext = truncateUtf8ToByteLimit(trimmedContext, availableBytes).content
  return `${base}\n\n${boundedContext}`
}

export interface VoiceLiveTranscriptTurn {
  role: 'user' | 'assistant'
  text: string
}

export interface VoiceLiveTranscriptPersistencePayload {
  body: string
  meta: {
    channel: 'voice_live'
    sessionId: string
    turnCount: number
    durationSeconds: number
    model: string
  }
}

function mergeTranscriptChunk(existing: string, incoming: string, isFinal?: boolean): string {
  if (!existing) return incoming
  if (!incoming) return existing
  const trimmedExisting = existing.trim()
  const trimmedIncoming = incoming.trim()
  if (!trimmedIncoming) return existing
  // Upstream sent cumulative prefix replacement (e.g. "帮我" -> "帮我改一下")
  if (trimmedIncoming.startsWith(trimmedExisting)) {
    return incoming
  }
  // Upstream resent identical or trailing fragment on `final: true`
  if (isFinal && trimmedExisting.endsWith(trimmedIncoming)) {
    return existing
  }
  const needsSpace =
    /[A-Za-z0-9]$/.test(existing) &&
    /^[A-Za-z0-9]/.test(incoming) &&
    !/\s$/.test(existing) &&
    !/^\s/.test(incoming)
  return needsSpace ? `${existing} ${incoming}` : `${existing}${incoming}`
}

/**
 * Coalesces streaming user/assistant transcript chunks into clean finalized turns and builds
 * a `project_events`-ready summary payload ONLY when `>= 1` user turn occurred.
 */
export class VoiceLiveTranscriptCollector {
  private readonly entries: VoiceLiveTranscriptTurn[] = []
  private activeRole: 'user' | 'assistant' | null = null
  private activeText = ''
  private pendingClientText: string | null = null

  recordClientText(rawText: string): void {
    const clean = rawText.trim()
    if (!clean) return
    this.pendingClientText = clean
  }

  pushTranscriptChunk(role: 'user' | 'assistant', rawText: string, isFinal?: boolean): void {
    if (role === 'user') {
      this.pendingClientText = null
    } else if (role === 'assistant' && this.pendingClientText) {
      this.flushActive()
      this.pushFinalizedEntry('user', this.pendingClientText)
      this.pendingClientText = null
    }

    if (this.activeRole && this.activeRole !== role) {
      this.flushActive()
    }

    if (rawText.length > 0) {
      this.activeRole = role
      this.activeText = mergeTranscriptChunk(this.activeText, rawText, isFinal)
    }

    if (isFinal === true) {
      this.flushActive()
    }
  }

  onTurnBoundary(): void {
    if (this.pendingClientText) {
      this.flushActive()
      this.pushFinalizedEntry('user', this.pendingClientText)
      this.pendingClientText = null
    }
    this.flushActive()
  }

  finalizePendingTurn(): void {
    this.onTurnBoundary()
  }

  getTurns(): readonly VoiceLiveTranscriptTurn[] {
    return this.entries
  }

  getUserTurnCount(): number {
    return this.entries.filter((e) => e.role === 'user').length
  }

  buildPersistencePayload(input: {
    sessionId: string
    model: string
    startedAtMs: number
    endedAtMs: number
    completedTurnCount: number
  }): VoiceLiveTranscriptPersistencePayload | null {
    this.finalizePendingTurn()
    const userTurnCount = this.getUserTurnCount()
    if (userTurnCount < 1) {
      return null
    }

    const durationSeconds = Math.max(0, Math.round((input.endedAtMs - input.startedAtMs) / 1000))
    const turnCount = Math.max(userTurnCount, input.completedTurnCount)
    const durationLabel =
      durationSeconds >= 60
        ? `${Math.floor(durationSeconds / 60)}分${durationSeconds % 60}秒`
        : `${Math.max(1, durationSeconds)}秒`

    const lines: string[] = [`实时语音通话记录（${durationLabel} · ${turnCount} 轮）`]
    for (const entry of this.entries) {
      const speaker = entry.role === 'user' ? '用户' : '助理'
      lines.push(`- ${speaker}：${entry.text}`)
    }
    let body = lines.join('\n')
    if (body.length > MAX_TRANSCRIPT_PERSIST_CHARS) {
      body = `${body.slice(0, MAX_TRANSCRIPT_PERSIST_CHARS - 1).trimEnd()}…`
    }

    return {
      body,
      meta: {
        channel: 'voice_live',
        sessionId: input.sessionId,
        turnCount,
        durationSeconds,
        model: input.model,
      },
    }
  }

  private flushActive(): void {
    if (!this.activeRole) return
    const text = this.activeText.trim()
    const role = this.activeRole
    this.activeRole = null
    this.activeText = ''
    if (text) {
      this.pushFinalizedEntry(role, text)
    }
  }

  private pushFinalizedEntry(role: 'user' | 'assistant', rawText: string): void {
    const clean = rawText.replace(/\s+/g, ' ').trim()
    if (!clean) return
    this.entries.push({ role, text: clean })
  }
}
