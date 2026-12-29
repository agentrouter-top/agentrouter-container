// UTF-8 split-safe, byte-bounded NDJSON stream consumer for `sandboxd` `/v1/exec`.
import { StringDecoder } from 'node:string_decoder'
import {
  DEFAULT_SANDBOXD_MAX_OUTPUT_BYTES,
  SandboxdClientError,
  scrubSandboxdErrorText,
  type SandboxdArtifactsDiff,
  type SandboxdExecInput,
  type SandboxdExecResult,
} from './config-and-tokens.ts'

export interface BoundedTextAccumulator {
  text: string
  bytes: number
  truncated: boolean
}

function sliceUtf8ToMaxBytes(str: string, maxBytes: number): string {
  if (maxBytes <= 0 || str.length === 0) return ''
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str
  const buf = Buffer.from(str, 'utf8').subarray(0, maxBytes)
  const decoder = new StringDecoder('utf8')
  // decoder.write drops any incomplete trailing UTF-8 sequence cleanly (without emitting U+FFFD!)
  return decoder.write(buf)
}

function appendBoundedUtf8(
  acc: BoundedTextAccumulator,
  chunk: string,
  maxBytes: number,
): void {
  if (chunk.length === 0) return
  const chunkBytes = Buffer.byteLength(chunk, 'utf8')
  const remaining = maxBytes - acc.bytes
  if (remaining <= 0) {
    acc.truncated = true
    return
  }
  if (chunkBytes <= remaining) {
    acc.text += chunk
    acc.bytes += chunkBytes
    return
  }
  const clipped = sliceUtf8ToMaxBytes(chunk, remaining)
  acc.text += clipped
  acc.bytes += Buffer.byteLength(clipped, 'utf8')
  acc.truncated = true
}

function boundFinalText(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false }
  }
  return { text: sliceUtf8ToMaxBytes(text, maxBytes), truncated: true }
}

export interface ConsumeNdjsonStreamOptions {
  stream: AsyncIterable<Buffer>
  input: SandboxdExecInput
  startedAt: number
  nowFn: () => number
  initialExecId: string | null
  onExecId: (execId: string) => void
  triggerCancel: () => void
  secretsToScrub: readonly (string | undefined)[]
}

/**
 * Consume an `application/x-ndjson` `/v1/exec` stream using `StringDecoder('utf8')` (preserving
 * multi-byte UTF-8 characters split across TCP chunks) and strict `maxOutputBytes` accumulation caps.
 */
export async function consumeSandboxdNdjsonStream(
  opts: ConsumeNdjsonStreamOptions,
): Promise<SandboxdExecResult> {
  const { stream, input, startedAt, nowFn, onExecId, triggerCancel, secretsToScrub } = opts
  const maxOutputBytes =
    typeof input.maxOutputBytes === 'number' &&
    Number.isFinite(input.maxOutputBytes) &&
    input.maxOutputBytes > 0
      ? Math.floor(input.maxOutputBytes)
      : DEFAULT_SANDBOXD_MAX_OUTPUT_BYTES
  const maxLineChars = Math.max(maxOutputBytes * 2 + 65_536, 16 * 1024 * 1024)

  let activeExecId = opts.initialExecId
  let lineBuf = ''
  let exitResult: SandboxdExecResult | null = null
  let streamError: { code: string; error: string } | null = null
  const stdoutAcc: BoundedTextAccumulator = { text: '', bytes: 0, truncated: false }
  const stderrAcc: BoundedTextAccumulator = { text: '', bytes: 0, truncated: false }

  const handleLine = (rawLine: string) => {
    const line = rawLine.trim()
    if (!line) return
    let evt: Record<string, unknown>
    try {
      evt = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    if (evt.type === 'start' && typeof evt.execId === 'string') {
      activeExecId = evt.execId
      onExecId(evt.execId)
      input.onStart?.({
        execId: evt.execId,
        projectId: String(evt.projectId ?? input.projectId),
        timestamp: String(evt.timestamp ?? new Date().toISOString()),
      })
      if (input.signal?.aborted) triggerCancel()
    } else if (evt.type === 'stdout' && typeof evt.data === 'string') {
      appendBoundedUtf8(stdoutAcc, evt.data, maxOutputBytes)
      input.onStdout?.(evt.data)
    } else if (evt.type === 'stderr' && typeof evt.data === 'string') {
      appendBoundedUtf8(stderrAcc, evt.data, maxOutputBytes)
      input.onStderr?.(evt.data)
    } else if (evt.type === 'heartbeat' && typeof evt.execId === 'string') {
      input.onHeartbeat?.({
        execId: evt.execId,
        elapsedMs: typeof evt.elapsedMs === 'number' ? evt.elapsedMs : nowFn() - startedAt,
      })
    } else if (evt.type === 'exit') {
      const finalStdout =
        typeof evt.stdout === 'string'
          ? boundFinalText(evt.stdout, maxOutputBytes)
          : { text: stdoutAcc.text, truncated: stdoutAcc.truncated }
      const finalStderr =
        typeof evt.stderr === 'string'
          ? boundFinalText(evt.stderr, maxOutputBytes)
          : { text: stderrAcc.text, truncated: stderrAcc.truncated }

      exitResult = {
        execId: String(evt.execId ?? activeExecId ?? ''),
        exitCode: typeof evt.exitCode === 'number' ? evt.exitCode : null,
        signal: (typeof evt.signal === 'string' ? evt.signal : null) as NodeJS.Signals | null,
        timedOut: Boolean(evt.timedOut),
        cancelled: Boolean(evt.cancelled),
        truncated:
          Boolean(evt.truncated) ||
          stdoutAcc.truncated ||
          stderrAcc.truncated ||
          finalStdout.truncated ||
          finalStderr.truncated,
        stdout: finalStdout.text,
        stderr: finalStderr.text,
        durationMs: typeof evt.durationMs === 'number' ? evt.durationMs : nowFn() - startedAt,
        artifactsDiff:
          evt.artifactsDiff && typeof evt.artifactsDiff === 'object'
            ? (evt.artifactsDiff as SandboxdArtifactsDiff)
            : { created: [], modified: [], deleted: [] },
      }
    } else if (evt.type === 'error') {
      streamError = {
        code: String(evt.code ?? 'EXEC_ERROR'),
        error: scrubSandboxdErrorText(
          String(evt.error ?? 'Unknown sandboxd stream error'),
          secretsToScrub,
        ),
      }
    }
  }

  const decoder = new StringDecoder('utf8')
  for await (const rawChunk of stream) {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
    lineBuf += decoder.write(chunk)
    let nl = lineBuf.indexOf('\n')
    while (nl !== -1) {
      handleLine(lineBuf.slice(0, nl))
      lineBuf = lineBuf.slice(nl + 1)
      nl = lineBuf.indexOf('\n')
    }
    if (lineBuf.length > maxLineChars) {
      stdoutAcc.truncated = true
      lineBuf = ''
    }
  }
  lineBuf += decoder.end()
  if (lineBuf.trim()) {
    handleLine(lineBuf)
  }

  if (streamError) {
    const errInfo = streamError as { code: string; error: string }
    throw new SandboxdClientError(
      'SANDBOXD_EXEC_ERROR',
      `sandboxd [${errInfo.code}]: ${errInfo.error}`,
      { retryable: false },
    )
  }

  if (exitResult) {
    return exitResult
  }

  return {
    execId: activeExecId ?? '',
    exitCode: input.signal?.aborted ? 124 : 1,
    signal: null,
    timedOut: Boolean(input.signal?.aborted),
    cancelled: Boolean(input.signal?.aborted),
    truncated: stdoutAcc.truncated || stderrAcc.truncated,
    stdout: stdoutAcc.text,
    stderr: stderrAcc.text,
    durationMs: nowFn() - startedAt,
    artifactsDiff: { created: [], modified: [], deleted: [] },
  }
}

export function formatSandboxdExecHttpError(
  statusCode: number,
  errText: string,
  secrets: readonly (string | undefined)[],
): string {
  let errMsg = `sandboxd /v1/exec failed with HTTP ${statusCode}`
  try {
    const parsedErr = JSON.parse(errText) as { error?: string; code?: string }
    if (parsedErr.error) errMsg = `sandboxd [${parsedErr.code ?? statusCode}]: ${parsedErr.error}`
  } catch {
    if (errText.trim()) errMsg = `${errMsg}: ${errText.trim().slice(0, 300)}`
  }
  return scrubSandboxdErrorText(errMsg, secrets)
}
