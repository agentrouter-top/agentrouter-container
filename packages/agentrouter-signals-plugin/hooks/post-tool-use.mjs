import fs from 'node:fs'
import { recordPostToolUse } from './lib/coord-discipline.mjs'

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
  if (raw && raw.trim().length > 0) {
    try {
      const hookInput = JSON.parse(raw)
      recordPostToolUse(hookInput, { env: process.env })
    } catch {
      // fail-open
    }
  }
  // Strict protojson PostToolUseHookResult: never tamper with tool output
  process.stdout.write('{}\n')
}

main().catch(() => {
  process.stdout.write('{}\n')
})
