import fs from 'node:fs'
import { evaluatePreInvocationCoordGuard } from './lib/coord-discipline.mjs'
import { readUnreadSignalsForHook } from './lib/spool-reader.mjs'

async function readStdinUtf8() {
  try {
    return fs.readFileSync(0, 'utf8')
  } catch (err) {
    if (err && err.code !== 'EAGAIN') {
      return ''
    }
    const chunks = []
    for await (const chunk of process.stdin) {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    }
    return Buffer.concat(chunks).toString('utf8')
  }
}

async function main() {
  const raw = await readStdinUtf8()
  if (!raw || raw.trim().length === 0) {
    process.stdout.write('{}\n')
    return
  }

  let hookInput
  try {
    hookInput = JSON.parse(raw)
  } catch {
    process.stdout.write('{}\n')
    return
  }

  const injectSteps = []

  // Component A: Fast-path unread external signal injector (<15ms stat fast-path)
  const unread = readUnreadSignalsForHook(hookInput, { env: process.env })
  if (unread && unread.message) {
    injectSteps.push({
      systemMessage: {
        systemMessage: unread.message,
      },
    })
  }

  // Component B: Gentle dual-role time-awareness guard (purely observational, never terminates)
  const guard = evaluatePreInvocationCoordGuard(hookInput, { env: process.env })
  if (guard && guard.message) {
    injectSteps.push({
      systemMessage: {
        systemMessage: guard.message,
      },
    })
  }

  if (injectSteps.length === 0) {
    process.stdout.write('{}\n')
    return
  }

  // Strict protojson PreInvocationHookResult: ONLY injectSteps & terminationBehavior
  process.stdout.write(
    `${JSON.stringify({
      injectSteps,
      terminationBehavior: '',
    })}\n`,
  )
}

main().catch(() => {
  process.stdout.write('{}\n')
})
