import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ProjectsDomain } from '../server/domains/projects/projects-repo.ts'
import {
  computeAdvisoryLockKeys,
  isQuotaExempt,
} from '../server/domains/projects/repo/quota-and-locks.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PROJECTS_DIR = path.resolve(__dirname, '..', 'server', 'domains', 'projects')

const EXPECTED_METHODS = [
  'listProjectsBySubject',
  'updateProjectTitle',
  'updateProjectCollaborationMode',
  'listProjectsForAccess',
  'getProjectQuotaForAccess',
  'archiveProject',
  'unarchiveProject',
  'listProjectsForBridge',
  'getProjectOrThrow',
  'createProject',
  'claimProject',
  'heartbeatProject',
  'releaseProject',
] as const

describe('ProjectsDomain Modular Decomposition Parity & Structural Guarantees', () => {
  it('1. Preserves 100% of ProjectsDomain public methods and advisory-lock/quota helpers', () => {
    expect(typeof ProjectsDomain).toBe('function')
    for (const method of EXPECTED_METHODS) {
      expect(typeof (ProjectsDomain.prototype as unknown as Record<string, unknown>)[method], `missing ${method}`).toBe('function')
    }

    const [k1, k2] = computeAdvisoryLockKeys('subject_active_projects', 'usr_alpha')
    const [k1Repeat, k2Repeat] = computeAdvisoryLockKeys('subject_active_projects', 'usr_alpha')
    const [kOther1, kOther2] = computeAdvisoryLockKeys('subject_active_projects', 'usr_beta')
    const [kNs1, kNs2] = computeAdvisoryLockKeys('other_ns', 'usr_alpha')
    expect([k1, k2]).toEqual([k1Repeat, k2Repeat])
    expect([k1, k2]).not.toEqual([kOther1, kOther2])
    expect([k1, k2]).not.toEqual([kNs1, kNs2])
    expect(Number.isInteger(k1) && Number.isInteger(k2)).toBe(true)

    const fakeCtx = { operatorSubjects: ['op_root'] } as never
    expect(isQuotaExempt(fakeCtx, 'op_root')).toBe(true)
    expect(isQuotaExempt(fakeCtx, 'usr_1', true)).toBe(true)
    expect(isQuotaExempt(fakeCtx, 'usr_1', { subject: 'usr_1', isExplicitOperator: true } as never)).toBe(true)
    expect(isQuotaExempt(fakeCtx, 'usr_1', { subject: 'usr_1', isExplicitOperator: false } as never)).toBe(false)
  })

  it('2. Enforces <240L facade, <360L submodules, 0 circular imports, and advisory-lock/transaction preservation', async () => {
    const subFiles = [
      'repo/quota-and-locks.ts',
      'repo/queries-and-mutations.ts',
      'repo/lifecycle.ts',
      'repo/create-and-seed.ts',
      'repo/claim-project.ts',
      'repo/heartbeat-release.ts',
    ]
    const allFiles = ['projects-repo.ts', ...subFiles]
    const graph = new Map<string, string[]>()

    for (const rel of allFiles) {
      const src = await readFile(path.join(PROJECTS_DIR, rel), 'utf8')
      const lines = src.trimEnd().split('\n').length
      if (rel === 'projects-repo.ts') {
        expect(lines, `${rel} is ${lines}L`).toBeLessThan(240)
      } else {
        expect(lines, `${rel} is ${lines}L`).toBeLessThan(360)
      }
      const deps: string[] = []
      for (const m of src.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]!))
        if (allFiles.includes(resolved)) deps.push(resolved)
      }
      graph.set(rel, deps)
    }

    // DFS acyclicity proof across all 7 modules
    const visiting = new Set<string>()
    const visited = new Set<string>()
    const visit = (node: string) => {
      if (visiting.has(node)) throw new Error(`Circular import detected at ${node}`)
      if (visited.has(node)) return
      visiting.add(node)
      for (const dep of graph.get(node) ?? []) visit(dep)
      visiting.delete(node)
      visited.add(node)
    }
    for (const f of allFiles) visit(f)

    // Verify transactional advisory-lock & claim mutex invariants survived verbatim
    const createSrc = await readFile(path.join(PROJECTS_DIR, 'repo/create-and-seed.ts'), 'utf8')
    const lifecycleSrc = await readFile(path.join(PROJECTS_DIR, 'repo/lifecycle.ts'), 'utf8')
    const claimSrc = await readFile(path.join(PROJECTS_DIR, 'repo/claim-project.ts'), 'utf8')
    expect(createSrc).toContain('pg_advisory_xact_lock')
    expect(createSrc).toContain('billing_accounts WHERE id = $1 FOR UPDATE')
    expect(lifecycleSrc).toContain('pg_advisory_xact_lock')
    expect(claimSrc).toContain('claimMutexes.set(projectId, chained)')
    expect(claimSrc).toContain('SELECT * FROM projects WHERE id = $1 FOR UPDATE')
  })
})
