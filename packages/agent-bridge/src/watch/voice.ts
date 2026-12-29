import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ProjectEvent } from '@agentrouter-top/container-protocol'
import { resolveSafeSandboxPath, sanitizeSegment } from '../path-safety.ts'
import type { SyncSandboxResult, SyncStateFileEntry } from '../sandbox.ts'
import { shouldUseShellForBinary } from './runner-command.ts'
import { isSafeWin32PathArg } from './win32-command-safety.ts'
import {
  FFMPEG_PROBE_TIMEOUT_MS,
  FFMPEG_TRANSCODE_TIMEOUT_MS,
  READ_FILE_AUDIO_EXTENSIONS,
  TRANSCODE_AUDIO_EXTENSIONS,
  type PromptSyncResult,
  type VoiceAttachmentPromptItem,
} from './types.ts'

export function extFromAudioMime(mimeType: string): string {
  const base = mimeType.split(';')[0]?.trim().toLowerCase() ?? ''
  switch (base) {
    case 'audio/mpeg':
    case 'audio/mp3':
      return '.mp3'
    case 'audio/wav':
    case 'audio/wave':
    case 'audio/x-wav':
      return '.wav'
    case 'audio/mp4':
    case 'audio/m4a':
    case 'audio/x-m4a':
      return '.m4a'
    case 'audio/aac':
      return '.aac'
    case 'audio/ogg':
      return '.ogg'
    case 'audio/opus':
      return '.opus'
    case 'audio/flac':
      return '.flac'
    case 'audio/webm':
      return '.webm'
    default:
      return ''
  }
}

export function isVoiceEventAttachment(att: { kind?: string; mimeType: string }): boolean {
  return att.kind === 'voice' || att.mimeType.toLowerCase().startsWith('audio/')
}


async function probeFfmpegCandidate(candidate: string): Promise<boolean> {
  const hasSeparator = candidate.includes('/') || candidate.includes('\\')
  if (hasSeparator) {
    try {
      const info = await stat(candidate)
      if (!info.isFile()) return false
    } catch {
      return false
    }
  }
  const useShell = shouldUseShellForBinary(candidate)
  if (useShell && !isSafeWin32PathArg(candidate)) {
    return false
  }
  return new Promise<boolean>((resolve) => {
    const child = spawn(candidate, ['-version'], {
      shell: useShell,
      stdio: 'ignore',
      windowsHide: true,
    })
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      resolve(false)
    }, FFMPEG_PROBE_TIMEOUT_MS)
    timer.unref()
    child.once('error', () => {
      clearTimeout(timer)
      resolve(false)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve(code === 0)
    })
  })
}

export async function resolveFfmpegBinary(
  env: Record<string, string | undefined> = process.env,
): Promise<string | null> {
  const candidates: string[] = []
  const customBin = env.AR_WATCH_FFMPEG_BIN?.trim()
  if (customBin) {
    candidates.push(customBin)
  }
  candidates.push('ffmpeg')
  if (process.platform === 'win32') {
    candidates.push('F:\\FFMpeg\\ffmpeg.exe')
  }
  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue
    seen.add(candidate)
    if (await probeFfmpegCandidate(candidate)) {
      return candidate
    }
  }
  return null
}

export async function runFfmpegTranscodeToMp3(
  ffmpegBin: string,
  inputPath: string,
  outputPath: string,
  opts?: { platform?: NodeJS.Platform; tmpDir?: string },
): Promise<boolean> {
  const platform = opts?.platform ?? process.platform
  const useShell = shouldUseShellForBinary(ffmpegBin, platform)
  if (useShell && !isSafeWin32PathArg(ffmpegBin)) {
    return false
  }

  // Stage customer audio to a clean UUID path under os.tmpdir() so untrusted filenames
  // can never reach ffmpeg argv or a Windows .cmd/.bat shell.
  const stageDir = opts?.tmpDir ?? os.tmpdir()
  const rawExt = path.extname(inputPath).toLowerCase()
  const safeExt = /^\.[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : ''
  const stageId = randomUUID()
  const stagedInputPath = path.join(stageDir, `ar-ffmpeg-in-${stageId}${safeExt}`)
  const stagedOutputPath = path.join(stageDir, `ar-ffmpeg-out-${stageId}.mp3`)
  if (useShell && (!isSafeWin32PathArg(stagedInputPath) || !isSafeWin32PathArg(stagedOutputPath))) {
    return false
  }

  const destTmpPath = `${outputPath}.tmp.${process.pid}.${stageId}.mp3`
  try {
    await copyFile(inputPath, stagedInputPath)
    const exitCode = await new Promise<number | null>((resolve) => {
      const child = spawn(
        ffmpegBin,
        ['-y', '-i', stagedInputPath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', stagedOutputPath],
        {
          shell: useShell,
          stdio: 'ignore',
          windowsHide: true,
        },
      )
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
        resolve(null)
      }, FFMPEG_TRANSCODE_TIMEOUT_MS)
      timer.unref()
      child.once('error', () => {
        clearTimeout(timer)
        resolve(null)
      })
      child.once('close', (code) => {
        clearTimeout(timer)
        resolve(code)
      })
    })

    if (exitCode !== 0) return false
    const info = await stat(stagedOutputPath)
    if (!info.isFile() || info.size <= 0) return false
    await copyFile(stagedOutputPath, destTmpPath)
    await rename(destTmpPath, outputPath)
    return true
  } catch {
    await rm(destTmpPath, { force: true }).catch(() => {})
    return false
  } finally {
    await rm(stagedInputPath, { force: true }).catch(() => {})
    await rm(stagedOutputPath, { force: true }).catch(() => {})
  }
}

async function fileExistsNonEmpty(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath)
    return info.isFile() && info.size > 0
  } catch {
    return false
  }
}

export async function prepareVoiceAttachmentsForTurn(input: {
  sandboxDir: string
  syncResult: Pick<SyncSandboxResult, 'downloaded' | 'skipped'>
  newCustomerEvents: readonly ProjectEvent[]
  ffmpegBin?: string | null
  env?: Record<string, string | undefined>
  onWarn?: (event: string, fields: Record<string, string | number | boolean | null | undefined>) => void
}): Promise<VoiceAttachmentPromptItem[]> {
  const byFileId = new Map<string, SyncStateFileEntry>()
  for (const entry of [...input.syncResult.downloaded, ...input.syncResult.skipped]) {
    byFileId.set(entry.fileId, entry)
  }

  let syncStateFilesCache: Record<string, SyncStateFileEntry> | null = null
  const getSyncStateFiles = async (): Promise<Record<string, SyncStateFileEntry>> => {
    if (syncStateFilesCache) return syncStateFilesCache
    try {
      const raw = await readFile(path.join(input.sandboxDir, '.ar-sync-state.json'), 'utf8')
      const parsed = JSON.parse(raw) as { files?: Record<string, SyncStateFileEntry> }
      syncStateFilesCache = parsed.files && typeof parsed.files === 'object' ? parsed.files : {}
    } catch {
      syncStateFilesCache = {}
    }
    return syncStateFilesCache
  }

  let resolvedFfmpeg: string | null | undefined = input.ffmpegBin
  const getFfmpeg = async (): Promise<string | null> => {
    if (resolvedFfmpeg === undefined) {
      resolvedFfmpeg = await resolveFfmpegBinary(input.env ?? process.env)
    }
    return resolvedFfmpeg
  }

  const results: VoiceAttachmentPromptItem[] = []

  for (const evt of input.newCustomerEvents) {
    if (evt.actor.role !== 'customer' || evt.payload.kind !== 'text') continue
    for (const att of evt.payload.attachments) {
      if (!isVoiceEventAttachment(att)) continue

      let originalPath: string | null = null
      const synced = byFileId.get(att.fileId)
      if (synced) {
        originalPath = synced.remotePath
          ? resolveSafeSandboxPath(input.sandboxDir, synced.area, synced.remotePath)
          : synced.localPath
      } else {
        const persisted = (await getSyncStateFiles())[att.fileId]
        if (persisted) {
          originalPath = persisted.remotePath
            ? resolveSafeSandboxPath(input.sandboxDir, persisted.area, persisted.remotePath)
            : persisted.localPath
        } else {
          const candidates = [
            resolveSafeSandboxPath(input.sandboxDir, 'inputs', `voice/${att.filename}`),
            resolveSafeSandboxPath(input.sandboxDir, 'inputs', att.filename),
          ]
          for (const candidate of candidates) {
            if (await fileExistsNonEmpty(candidate)) {
              originalPath = candidate
              break
            }
          }
        }
      }

      if (!originalPath) continue

      const ext = path.extname(originalPath).toLowerCase() || extFromAudioMime(att.mimeType)
      let localPath = originalPath
      let transcoded = false

      if (TRANSCODE_AUDIO_EXTENSIONS.has(ext)) {
        const voiceOutDir = path.join(input.sandboxDir, 'working', 'voice')
        const cachedMp3Path = path.join(voiceOutDir, `${sanitizeSegment(att.fileId)}.mp3`)
        if (await fileExistsNonEmpty(cachedMp3Path)) {
          localPath = cachedMp3Path
          transcoded = true
        } else {
          const ffmpeg = await getFfmpeg()
          if (ffmpeg) {
            await mkdir(voiceOutDir, { recursive: true })
            const ok = await runFfmpegTranscodeToMp3(ffmpeg, originalPath, cachedMp3Path)
            if (ok) {
              localPath = cachedMp3Path
              transcoded = true
            } else {
              input.onWarn?.('voice_transcode_fallback', {
                fileId: att.fileId,
                originalPath,
              })
            }
          }
        }
      }

      results.push({
        eventSeq: evt.seq,
        fileId: att.fileId,
        filename: att.filename,
        mimeType: att.mimeType,
        durationMs: att.durationMs,
        originalPath,
        localPath,
        transcoded,
      })
    }
  }

  return results
}

export function collectFallbackVoiceAttachments(
  sandboxDir: string,
  syncResult: Pick<SyncSandboxResult, 'downloaded' | 'skipped'>,
  newCustomerEvents: readonly ProjectEvent[],
): VoiceAttachmentPromptItem[] {
  const byFileId = new Map<string, SyncStateFileEntry>()
  for (const entry of [...syncResult.downloaded, ...syncResult.skipped]) {
    byFileId.set(entry.fileId, entry)
  }
  const results: VoiceAttachmentPromptItem[] = []
  for (const evt of newCustomerEvents) {
    if (evt.actor.role !== 'customer' || evt.payload.kind !== 'text') continue
    for (const att of evt.payload.attachments) {
      if (!isVoiceEventAttachment(att)) continue
      const entry = byFileId.get(att.fileId)
      if (!entry) continue
      const resolvedPath = entry.remotePath
        ? resolveSafeSandboxPath(sandboxDir, entry.area, entry.remotePath)
        : entry.localPath
      results.push({
        eventSeq: evt.seq,
        fileId: att.fileId,
        filename: att.filename,
        mimeType: att.mimeType,
        durationMs: att.durationMs,
        originalPath: resolvedPath,
        localPath: resolvedPath,
        transcoded: false,
      })
    }
  }
  return results
}

export function appendVoicePromptSection(
  lines: string[],
  voiceAttachments: readonly VoiceAttachmentPromptItem[],
  includeWorkerHandoffRule: boolean,
): void {
  if (voiceAttachments.length === 0) return
  lines.push('')
  lines.push('## Voice Messages Attached (ACTION REQUIRED)')
  for (const v of voiceAttachments) {
    const durationText =
      v.durationMs !== undefined
        ? `${Math.max(1, Math.round(v.durationMs / 1000))}s (${v.durationMs}ms)`
        : 'unknown'
    const transcodeNote = v.transcoded ? ', transcoded=.mp3' : ''
    lines.push(
      `- Event #${v.eventSeq}: \`${v.localPath}\` (filename=${v.filename}, duration=${durationText}${transcodeNote})`,
    )
  }
  lines.push(
    '- **MUST LISTEN BEFORE REPLYING**: You MUST call `read_file` on each local audio file path above BEFORE sending any reply to the customer.',
  )
  lines.push(
    '- Understand the customer\'s spoken intent and reply directly and concisely in plain, natural Chinese (or the customer\'s language), summarizing the concrete facts you heard and giving clear next steps — no sales clichés or generic customer-service greetings.',
  )
  lines.push(
    '- Never fabricate or guess spoken content if an audio file is silent, inaudible, or corrupted — state plainly what could not be heard and ask the customer to re-record or type it.',
  )
  if (includeWorkerHandoffRule) {
    lines.push(
      '- **Worker Voice Context Handoff**: Whenever you write `.ar-studio-dispatch.json` (`summary`) or append to `.ar-studio-notes.md`, you MUST include a clear summary/transcript of the customer\'s spoken requirements from the voice message(s) so the Background Studio Worker has full context.',
    )
  }
}

