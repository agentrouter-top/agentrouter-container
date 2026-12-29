import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
// @ts-expect-error Pure Node ESM script tested directly
import { parseShardSpec, selectShardFiles } from '../../../scripts/ci-run-sharded-tests.mjs'
// @ts-expect-error Pure Node ESM script tested directly
import { selectWorkspacesForFiles } from '../../../scripts/ci-select-workspaces.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '../../..')
const WORKFLOWS_DIR = path.join(REPO_ROOT, '.github/workflows')

describe('CI workspace selection, round-robin test sharding & workflow safety invariants', () => {
  it('always runs full suites on main push, merge_group, empty diff, protocol, root deps, CI files, or unknown paths', () => {
    expect(selectWorkspacesForFiles([], { eventName: 'push' })).toMatchObject({
      runBridge: true,
      runRuntime: true,
    })
    expect(selectWorkspacesForFiles(['docs/guide.md'], { eventName: 'merge_group' })).toMatchObject({
      runBridge: true,
      runRuntime: true,
    })
    expect(selectWorkspacesForFiles([], { eventName: 'pull_request' })).toMatchObject({
      runBridge: true,
      runRuntime: true,
    })

    const fullTriggerFiles = [
      'package.json',
      'package-lock.json',
      '.node-version',
      'tsconfig.json',
      '.github/workflows/ci.yml',
      'scripts/ci-select-workspaces.mjs',
      'scripts/ci-run-sharded-tests.mjs',
      'scripts/sync-changelog-manifest.mjs',
      'packages/container-protocol/src/recipes/miniprogram-devops-v1.ts',
      'some-new-top-level-dir/index.ts',
    ]
    for (const file of fullTriggerFiles) {
      expect(selectWorkspacesForFiles([file], { eventName: 'pull_request' }), file).toMatchObject({
        runBridge: true,
        runRuntime: true,
      })
    }
  })

  it('scopes pure agent-bridge, sandbox-runner, container-runtime, and docs-only PRs safely', () => {
    // Pure agent-bridge PR (including AGENTS.md!) skips container-runtime
    expect(
      selectWorkspacesForFiles([
        'packages/agent-bridge/src/watch/voice.ts',
        'packages/agent-bridge/workspace-pack/AGENTS.md',
      ]),
    ).toMatchObject({ runBridge: true, runRuntime: false })

    // Pure sandbox-runner PR runs agent-bridge (for watch-active-active-sandboxd E2E) and skips runtime
    expect(selectWorkspacesForFiles(['apps/sandbox-runner/src/executor.ts'])).toMatchObject({
      runBridge: true,
      runRuntime: false,
    })

    // Pure container-runtime PR (including Dockerfile) runs sharded runtime and skips agent-bridge
    expect(
      selectWorkspacesForFiles([
        'apps/container-runtime/server/routes/streaming.ts',
        'apps/container-runtime/Dockerfile',
      ]),
    ).toMatchObject({ runBridge: false, runRuntime: true })

    // Combined bridge + runtime PR runs both in parallel
    expect(
      selectWorkspacesForFiles([
        'packages/agent-bridge/src/tools.ts',
        'apps/container-runtime/web/styles.css',
      ]),
    ).toMatchObject({ runBridge: true, runRuntime: true })

    // Workflow edits outside ci.yml (image.yml / ownership.yml) still run runtime-tests (which assert workflow invariants!)
    expect(selectWorkspacesForFiles(['.github/workflows/image.yml'])).toMatchObject({
      runBridge: false,
      runRuntime: true,
    })
    expect(selectWorkspacesForFiles(['.github/workflows/ownership.yml'])).toMatchObject({
      runBridge: false,
      runRuntime: true,
    })

    // Pure docs / root markdown / ownership checker skips heavy test suites (typecheck still runs!)
    expect(
      selectWorkspacesForFiles([
        'README.md',
        'docs/architecture.md',
        'scripts/check-module-ownership.mjs',
      ]),
    ).toMatchObject({ runBridge: false, runRuntime: false })
  })

  it('partitions all real apps/container-runtime test files across 4 round-robin shards with 100% coverage & 0 overlap', () => {
    expect(parseShardSpec('1/4')).toEqual({ index: 1, total: 4 })
    expect(() => parseShardSpec('0/4')).toThrow()
    expect(() => parseShardSpec('5/4')).toThrow()
    expect(() => parseShardSpec('bad')).toThrow()

    const discovered = execFileSync(
      process.platform === 'win32' ? 'npx.cmd' : 'npx',
      ['vitest', 'list', '--filesOnly'],
      { cwd: path.join(REPO_ROOT, 'apps/container-runtime'), encoding: 'utf8' },
    )
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(s))

    expect(discovered.length).toBeGreaterThanOrEqual(150)

    const seen = new Set<string>()
    const counts: number[] = []
    for (let i = 1; i <= 4; i += 1) {
      const shardFiles = selectShardFiles(discovered, i, 4) as string[]
      counts.push(shardFiles.length)
      for (const f of shardFiles) {
        expect(seen.has(f), `duplicate test file across shards: ${f}`).toBe(false)
        seen.add(f)
      }
    }
    expect(seen.size).toBe(new Set(discovered).size)
    expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1)
  })

  it('enforces required workflow check names, PR-only cancellation, BuildKit caching, and SHA tagging', () => {
    const ciYml = fs.readFileSync(path.join(WORKFLOWS_DIR, 'ci.yml'), 'utf8')
    const imageYml = fs.readFileSync(path.join(WORKFLOWS_DIR, 'image.yml'), 'utf8')
    const ownershipYml = fs.readFileSync(path.join(WORKFLOWS_DIR, 'ownership.yml'), 'utf8')

    // Preserved required check job names
    expect(ciYml).toMatch(/^\s{2}check:\s*$/m)
    expect(ciYml).toContain('name: check')
    expect(ciYml).toContain('if: ${{ always() && !cancelled() }}')
    expect(ownershipYml).toMatch(/^\s{2}ownership:\s*$/m)
    expect(imageYml).toMatch(/^\s{2}image:\s*$/m)

    // PR-only concurrency cancellation (NEVER cancel main or merge_group!)
    expect(ciYml).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}")
    expect(ownershipYml).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}")
    expect(imageYml).toContain('cancel-in-progress: false')

    // Parallel sharding + BuildKit GHA caching + exact <40-char-SHA> image publish
    expect(ciYml).toContain('shard: [1, 2, 3, 4]')
    expect(ciYml).toContain('scripts/ci-select-workspaces.mjs')
    expect(ciYml).toContain('scripts/ci-run-sharded-tests.mjs')
    expect(imageYml).toContain('docker/setup-buildx-action@v3')
    expect(imageYml).toContain('--cache-from type=gha,scope=image-container-runtime')
    expect(imageYml).toContain('--cache-to type=gha,mode=max,scope=image-container-runtime')
    expect(imageYml).toContain('-t "$repo:$GITHUB_SHA"')
    expect(imageYml).toContain('docker push "$repo:$GITHUB_SHA"')
    expect(imageYml).toContain('"!apps/container-runtime/**/*.test.ts"')

    // Selector must avoid octal-quoting CJK paths and strip CR/LF before writing GITHUB_OUTPUT
    const selectorSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts/ci-select-workspaces.mjs'), 'utf8')
    expect(selectorSrc).toContain('core.quotepath=false')
    expect(selectorSrc).toContain('.replace(/[\\r\\n]+/g')

    // Every job in all 3 workflows must specify timeout-minutes
    expect((ciYml.match(/timeout-minutes:/g) ?? []).length).toBeGreaterThanOrEqual(5)
    expect((imageYml.match(/timeout-minutes:/g) ?? []).length).toBe(1)
    expect((ownershipYml.match(/timeout-minutes:/g) ?? []).length).toBe(1)
  })
})
