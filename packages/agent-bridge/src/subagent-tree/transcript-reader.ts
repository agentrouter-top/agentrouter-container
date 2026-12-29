// Windows lock-safe `transcript.jsonl` reader with bounded-memory streaming fallback for oversized transcripts.
import { createReadStream } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { createTranscriptLineParser, parseTranscriptContent } from './transcript-parser.ts'
import {
  DEFAULT_TRANSCRIPT_RETRY_DELAYS_MS,
  RETRYABLE_FS_ERRORS,
  getAgyTranscriptPath,
  normalizeMaxTranscriptBytes,
  normalizeRetryDelays,
  sleep,
  type ExtractAgyTranscriptStepsResult,
  type ParsedTranscriptData,
} from './types-and-paths.ts'

export interface ReadAndParseTranscriptOptions {
  retryDelaysMs?: readonly number[]
  maxTranscriptBytes?: number
}

export interface ReadAndParseTranscriptResult {
  foundFile: boolean
  parsed: Omit<ParsedTranscriptData, 'foundFile'> | null
  usedStreaming: boolean
}

async function parseTranscriptFileStreaming(
  transcriptPath: string,
  afterStepIndex: number,
): Promise<Omit<ParsedTranscriptData, 'foundFile'>> {
  const parser = createTranscriptLineParser(afterStepIndex)
  const stream = createReadStream(transcriptPath, { encoding: 'utf8', highWaterMark: 64 * 1024 })
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of rl) {
      parser.feedLine(line)
    }
  } finally {
    rl.close()
    stream.destroy()
  }
  return parser.finalize()
}

/**
 * Read and parse an `agy` `transcript.jsonl` file with Windows lock retry and symlink refusal.
 * - Below or equal to `maxTranscriptBytes` (default 64 MiB): fast-path single `readFile`.
 * - Above `maxTranscriptBytes`: line-by-line `createReadStream` + `readline` so long-running
 *   conversations never OOM the Watch daemon or drop billable steps.
 */
export async function readAndParseTranscriptWithRetry(
  transcriptPath: string,
  afterStepIndex: number,
  options: ReadAndParseTranscriptOptions = {},
): Promise<ReadAndParseTranscriptResult> {
  const delays = normalizeRetryDelays(options.retryDelaysMs ?? DEFAULT_TRANSCRIPT_RETRY_DELAYS_MS)
  const maxBytes = normalizeMaxTranscriptBytes(options.maxTranscriptBytes)

  for (let i = 0; i < delays.length; i += 1) {
    const delay = delays[i] ?? 0
    if (delay > 0) {
      await sleep(delay)
    }
    try {
      const st = await lstat(transcriptPath)
      if (st.isSymbolicLink() || !st.isFile()) {
        return { foundFile: false, parsed: null, usedStreaming: false }
      }
      if (st.size > maxBytes) {
        const parsed = await parseTranscriptFileStreaming(transcriptPath, afterStepIndex)
        return { foundFile: true, parsed, usedStreaming: true }
      }
      const raw = await readFile(transcriptPath, 'utf8')
      const parsed = parseTranscriptContent(raw, afterStepIndex)
      return { foundFile: true, parsed, usedStreaming: false }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? ''
      if (!RETRYABLE_FS_ERRORS.has(code) || i === delays.length - 1) {
        return { foundFile: false, parsed: null, usedStreaming: false }
      }
    }
  }
  return { foundFile: false, parsed: null, usedStreaming: false }
}

/**
 * Read new model-token steps from a single `agy` `transcript.jsonl` strictly after `afterStepIndex`.
 * Enforces Windows file-lock retry (`[0, 50, 150, 300]ms`), oversized streaming guard, and strict `RUNNING`-step clamping.
 */
export async function extractAgyTranscriptSteps(
  conversationId: string,
  afterStepIndex: number,
  options: {
    env?: Record<string, string | undefined>
    retryDelaysMs?: readonly number[]
    maxTranscriptBytes?: number
  } = {},
): Promise<ExtractAgyTranscriptStepsResult> {
  let transcriptPath: string
  try {
    transcriptPath = getAgyTranscriptPath(conversationId, options.env)
  } catch {
    return { steps: [], maxStepIndex: afterStepIndex, foundFile: false }
  }

  const { foundFile, parsed } = await readAndParseTranscriptWithRetry(
    transcriptPath,
    afterStepIndex,
    {
      retryDelaysMs: options.retryDelaysMs ?? DEFAULT_TRANSCRIPT_RETRY_DELAYS_MS,
      maxTranscriptBytes: options.maxTranscriptBytes,
    },
  )
  if (!foundFile || !parsed) {
    return { steps: [], maxStepIndex: afterStepIndex, foundFile: false }
  }

  return {
    steps: parsed.billedSteps,
    maxStepIndex: parsed.maxCompletedStepIndex,
    foundFile: true,
  }
}
