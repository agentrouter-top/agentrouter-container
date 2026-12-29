#!/usr/bin/env node
/**
 * Safe PR workspace-scoped test selector for `agentrouter-container` CI.
 *
 * Fail-closed design:
 *   - Non-PR events (`push` to `main`, `merge_group`, `workflow_dispatch`) ALWAYS run all suites.
 *   - Empty or unreadable diffs ALWAYS fall back to running all suites.
 *   - Root config, lockfiles, `packages/container-protocol/**`, `.github/workflows/ci.yml`,
 *     CI helper scripts, or any unmapped path ALWAYS run all suites.
 *   - Pure `packages/agent-bridge/**` or `apps/sandbox-runner/**` PRs run full `agent-bridge`
 *     (+ all-workspace `typecheck` + `protocol` + `sandbox`) and skip unrelated `container-runtime`.
 *   - Pure `apps/container-runtime/**` PRs run full sharded `container-runtime` (+ all-workspace
 *     `typecheck` + `protocol` + `sandbox`) and skip `agent-bridge` (0 runtime imports in bridge).
 *   - Pure root/docs markdown or non-runtime tooling PRs run `changelog` + all-workspace `typecheck`.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const GLOBAL_FULL_EXACT = new Set([
  'package.json',
  'package-lock.json',
  '.node-version',
  '.github/workflows/ci.yml',
  'scripts/ci-select-workspaces.mjs',
  'scripts/ci-run-sharded-tests.mjs',
  'scripts/sync-changelog-manifest.mjs',
])

const DOCS_ONLY_EXACT = new Set([
  '.gitignore',
  '.dockerignore',
  'LICENSE',
  'scripts/check-module-ownership.mjs',
])

function normalizeRepoPath(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
}

function isRootMarkdown(p) {
  return !p.includes('/') && /\.md$/i.test(p)
}

function isSafeNonCodePath(p) {
  if (DOCS_ONLY_EXACT.has(p) || isRootMarkdown(p)) return true
  if (p.startsWith('docs/') || p.startsWith('evals/')) return true
  if (p.startsWith('scripts/dev/') || /^scripts\/[^/]+\.ps1$/i.test(p)) return true
  return false
}

/**
 * Compute which heavy test jobs must run for a given event and list of changed repo-relative paths.
 * Note: `static-and-small` (changelog + all-4-workspace `typecheck` + `container-protocol` + `sandbox-runner`)
 * ALWAYS runs on every event.
 */
export function selectWorkspacesForFiles(changedFiles, options = {}) {
  const eventName = String(options.eventName ?? 'pull_request').trim()
  if (eventName !== 'pull_request') {
    return { runBridge: true, runRuntime: true, reason: `event:${eventName || 'unknown'}` }
  }

  const files = (Array.isArray(changedFiles) ? changedFiles : [])
    .map(normalizeRepoPath)
    .filter(Boolean)

  if (files.length === 0) {
    return { runBridge: true, runRuntime: true, reason: 'empty-diff-fallback-full' }
  }

  let runBridge = false
  let runRuntime = false
  const reasons = new Set()

  for (const file of files) {
    if (
      GLOBAL_FULL_EXACT.has(file) ||
      /^tsconfig(?:\.[^/]+)?\.json$/i.test(file) ||
      file.startsWith('packages/container-protocol/')
    ) {
      return { runBridge: true, runRuntime: true, reason: `shared:${file}` }
    }
    if (file.startsWith('apps/container-runtime/') || file.startsWith('.github/workflows/')) {
      runRuntime = true
      reasons.add(file.startsWith('.github/workflows/') ? 'workflows' : 'container-runtime')
      continue
    }
    if (file.startsWith('packages/agent-bridge/')) {
      runBridge = true
      reasons.add('agent-bridge')
      continue
    }
    if (file.startsWith('apps/sandbox-runner/')) {
      // `packages/agent-bridge/test/watch-active-active-sandboxd.test.ts` E2E-tests `apps/sandbox-runner`.
      runBridge = true
      reasons.add('sandbox-runner')
      continue
    }
    if (isSafeNonCodePath(file)) {
      reasons.add('docs-or-tooling')
      continue
    }
    // Fail closed on any unrecognized path.
    return { runBridge: true, runRuntime: true, reason: `unknown-path:${file}` }
  }

  return {
    runBridge,
    runRuntime,
    reason: [...reasons].sort().join('+') || 'docs-or-tooling',
  }
}

function readPullRequestChangedFiles(baseRef) {
  const ref = String(baseRef || 'main').trim() || 'main'
  const candidates = [
    ['-c', 'core.quotepath=false', 'diff', '--name-only', `origin/${ref}...HEAD`],
    ['-c', 'core.quotepath=false', 'diff', '--name-only', `origin/${ref}`, 'HEAD'],
  ]
  for (const args of candidates) {
    try {
      const out = execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      const list = out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
      if (list.length > 0) return list
    } catch {
      // try next strategy
    }
  }
  return []
}

function main(argv) {
  let githubOutput = ''
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--github-output' && argv[i + 1]) {
      githubOutput = argv[++i]
    }
  }
  const eventName = process.env.GITHUB_EVENT_NAME || 'pull_request'
  const baseRef = process.env.BASE_REF || process.env.GITHUB_BASE_REF || 'main'
  const changedFiles = eventName === 'pull_request' ? readPullRequestChangedFiles(baseRef) : []
  const plan = selectWorkspacesForFiles(changedFiles, { eventName })

  console.log(
    `[ci-plan] event=${eventName} changed=${changedFiles.length} run_bridge=${plan.runBridge} run_runtime=${plan.runRuntime} reason=${plan.reason}`,
  )
  const safeReason = String(plan.reason ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
  if (githubOutput) {
    appendFileSync(
      githubOutput,
      `run_bridge=${plan.runBridge}\nrun_runtime=${plan.runRuntime}\nreason=${safeReason}\n`,
      'utf8',
    )
  }
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isDirectEntry) {
  main(process.argv.slice(2))
}
