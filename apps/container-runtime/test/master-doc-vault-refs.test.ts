import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { BID_DELIVERY_RECIPE_V1 } from '@agentrouter-top/container-protocol'
import { MasterDocCompilerDomain } from '../server/domains/spaces/master-doc-compiler.ts'
import { SharedSpacesDomain } from '../server/domains/spaces/shared-spaces-repo.ts'
import type { StoreDomainContext } from '../server/domains/shared/types.ts'

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

interface MockProjectFileRow {
  id: string
  project_id: string
  area: 'inputs' | 'working' | 'deliverables'
  path: string
  filename: string
  mime_type: string
  sha256: string
  storage_rel_path: string
  sort_ts: string
}

interface MockSpaceFileRow {
  id: string
  scope: 'shared_customer' | 'shared_studio'
  owner_subject: string | null
  path: string
  filename: string
  mime_type: string
  sha256: string
  storage_rel_path: string
  sort_ts: string
}

function createMockMasterDocContext(input: {
  projects: Record<string, { id: string; subject: string; title: string; deliveryReleaseMode?: string }>
  projectFiles: MockProjectFileRow[]
  spaceFiles: MockSpaceFileRow[]
  blobs: Record<string, string>
}): StoreDomainContext {
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM sandbox_files')) {
        const [projectId, allowedAreas] = params as [string, string[]]
        return {
          rows: input.projectFiles.filter(
            (f) => f.project_id === projectId && allowedAreas.includes(f.area),
          ),
        }
      }
      if (sql.includes('FROM space_files')) {
        if (sql.includes('WHERE id = $1')) {
          const [id, owner] = params as [string, string]
          return {
            rows: input.spaceFiles.filter(
              (f) =>
                f.id === id &&
                ((f.scope === 'shared_customer' && f.owner_subject === owner) ||
                  (f.scope === 'shared_studio' && f.owner_subject === null)),
            ),
          }
        }
        if (sql.includes('AND path = $2')) {
          const [owner, relPath] = params as [string, string]
          return {
            rows: input.spaceFiles.filter(
              (f) => f.scope === 'shared_customer' && f.owner_subject === owner && f.path === relPath,
            ),
          }
        }
        const [owner] = params as [string]
        return {
          rows: input.spaceFiles.filter(
            (f) => f.scope === 'shared_customer' && f.owner_subject === owner,
          ),
        }
      }
      return { rows: [] }
    },
  }

  return {
    pool,
    container: BID_DELIVERY_RECIPE_V1,
    storage: {
      readStoredFile: async (storageRelPath: string) => {
        const text = input.blobs[storageRelPath]
        if (text === undefined) throw new Error(`Missing blob ${storageRelPath}`)
        return Buffer.from(text, 'utf8')
      },
    },
    getProjectOrThrow: async (projectId: string) => {
      const p = input.projects[projectId]
      if (!p) throw new Error(`Project not found: ${projectId}`)
      return {
        id: p.id,
        subject: p.subject,
        title: p.title,
        deliveryReleaseMode: p.deliveryReleaseMode ?? 'direct_publish',
      }
    },
    getWorkspaceAccess: () => 'subject_only',
  } as unknown as StoreDomainContext
}

describe('MasterDocCompilerDomain ref://vault/... & SharedSpacesDomain compounding asset policy', () => {
  it('1. SharedSpacesDomain accepts safe compounding asset extensions under shared_customer assets/* while still blocking dangerous files and non-asset extensions', () => {
    const ctx = createMockMasterDocContext({ projects: {}, projectFiles: [], spaceFiles: [], blobs: {} })
    const spaces = new SharedSpacesDomain(ctx)

    // Safe compounding assets under shared_customer assets/{data-schemas,styles,charts,modules}/
    for (const relPath of [
      'assets/data-schemas/financial-kpi.json',
      'assets/data-schemas/staffing.yaml',
      'assets/styles/executive-porcelain.css',
      'assets/charts/budget-waterfall.py',
      'assets/modules/exec-summary/SKILL.md',
    ]) {
      const res = spaces.validateAndNormalizeSpaceUpload({
        scope: 'shared_customer',
        relativePath: relPath,
        filename: relPath.split('/').pop()!,
        data: Buffer.from('ok', 'utf8'),
      })
      expect(res.normalizedPath).toBe(relPath)
    }

    // Dangerous executable/XSS extensions are ALWAYS blocked even under assets/*
    for (const dangerous of [
      'assets/charts/evil.js',
      'assets/styles/xss.html',
      'assets/charts/xss.svg',
      'assets/modules/exec-summary/run.sh',
      'assets/data-schemas/drop.exe',
    ]) {
      expect(() =>
        spaces.validateAndNormalizeSpaceUpload({
          scope: 'shared_customer',
          relativePath: dangerous,
          filename: dangerous.split('/').pop()!,
          data: Buffer.from('bad', 'utf8'),
        }),
      ).toThrow(/not permitted/)
    }

    // Non-asset paths and shared_studio keep strict recipe allowedFileExtensions
    expect(() =>
      spaces.validateAndNormalizeSpaceUpload({
        scope: 'shared_customer',
        relativePath: 'misc/script.py',
        filename: 'script.py',
        data: Buffer.from('print(1)', 'utf8'),
      }),
    ).toThrow(/not allowed by container policy/)

    expect(() =>
      spaces.validateAndNormalizeSpaceUpload({
        scope: 'shared_studio',
        relativePath: 'assets/charts/waterfall.py',
        filename: 'waterfall.py',
        data: Buffer.from('print(1)', 'utf8'),
      }),
    ).toThrow(/not allowed by container policy/)
  })

  it('2. resolves ref://vault/assets/* and vault-links.json in MasterDocCompilerDomain with strict tenant isolation, draft blocking & traversal guards', async () => {
    const manifestAlice = [
      'doc_id: bid_2026_q4',
      'title: "{{fact.company_name}} 投标方案"',
      'version: v1.0',
      'facts_import:',
      '  - ref://vault/assets/data-schemas/*',
      'sections:',
      '  - moduleId: exec-summary',
      '    title: 执行摘要',
      '    path: ref://vault/assets/modules/exec-summary/template.md',
      '  - moduleId: std-sla',
      '    title: 服务承诺',
      '    path: ref://vault/std_sla',
      '  - moduleId: draft-block',
      '    title: 内部草稿',
      '    path: ref://vault/draft_notes',
    ].join('\n')

    const manifestBobLeak = [
      'doc_id: bob_attempt',
      'title: Bob Bid',
      'facts_import:',
      '  - ref://vault/assets/data-schemas/defaults.json',
      'sections:',
      '  - moduleId: steal-direct',
      '    path: ref://vault/assets/modules/exec-summary/template.md',
      '  - moduleId: steal-by-id',
      '    path: ref://vault/stolen_link',
    ].join('\n')

    const defaultsJson = JSON.stringify({ company_name: '华东星辰科技', sla_pct: '99.95%' })
    const execTpl = '## 执行摘要\n{{fact.company_name}} 承诺核心系统可用率达 {{fact.sla_pct}}。'
    const stdSlaMd = '## 标准服务承诺\n全年 7×24 小时响应。'
    const draftMd = '内部未发布草稿价格 100 万'

    const vaultLinksAlice = JSON.stringify({
      version: 1,
      links: [
        { id: 'std_sla', authority: 'official_issued', vaultFileId: 'sf_alice_sla', vaultScope: 'shared_customer' },
        { id: 'draft_notes', authority: 'internal_draft', vaultFileId: 'sf_alice_draft', vaultScope: 'shared_customer' },
      ],
    })
    const vaultLinksBob = JSON.stringify({
      version: 1,
      links: [
        { id: 'stolen_link', authority: 'official_issued', vaultFileId: 'sf_alice_sla', vaultScope: 'shared_customer' },
      ],
    })

    const blobs: Record<string, string> = {
      'p/alice/document.yaml': manifestAlice,
      'p/alice/vault-links.json': vaultLinksAlice,
      'p/bob/document.yaml': manifestBobLeak,
      'p/bob/vault-links.json': vaultLinksBob,
      's/alice/defaults.json': defaultsJson,
      's/alice/exec-tpl.md': execTpl,
      's/alice/std-sla.md': stdSlaMd,
      's/alice/draft.md': draftMd,
    }

    const ctx = createMockMasterDocContext({
      projects: {
        prj_alice: { id: 'prj_alice', subject: 'usr_alice', title: 'Alice Project' },
        prj_bob: { id: 'prj_bob', subject: 'usr_bob', title: 'Bob Project' },
      },
      projectFiles: [
        { id: 'pf_a1', project_id: 'prj_alice', area: 'working', path: 'document.yaml', filename: 'document.yaml', mime_type: 'text/yaml', sha256: sha256(manifestAlice), storage_rel_path: 'p/alice/document.yaml', sort_ts: '2026-12-29T12:00:00Z' },
        { id: 'pf_a2', project_id: 'prj_alice', area: 'working', path: 'vault-links.json', filename: 'vault-links.json', mime_type: 'application/json', sha256: sha256(vaultLinksAlice), storage_rel_path: 'p/alice/vault-links.json', sort_ts: '2026-12-29T12:00:00Z' },
        { id: 'pf_b1', project_id: 'prj_bob', area: 'working', path: 'document.yaml', filename: 'document.yaml', mime_type: 'text/yaml', sha256: sha256(manifestBobLeak), storage_rel_path: 'p/bob/document.yaml', sort_ts: '2026-12-29T12:00:00Z' },
        { id: 'pf_b2', project_id: 'prj_bob', area: 'working', path: 'vault-links.json', filename: 'vault-links.json', mime_type: 'application/json', sha256: sha256(vaultLinksBob), storage_rel_path: 'p/bob/vault-links.json', sort_ts: '2026-12-29T12:00:00Z' },
      ],
      spaceFiles: [
        { id: 'sf_alice_def', scope: 'shared_customer', owner_subject: 'usr_alice', path: 'assets/data-schemas/defaults.json', filename: 'defaults.json', mime_type: 'application/json', sha256: sha256(defaultsJson), storage_rel_path: 's/alice/defaults.json', sort_ts: '2026-12-29T12:00:00Z' },
        { id: 'sf_alice_tpl', scope: 'shared_customer', owner_subject: 'usr_alice', path: 'assets/modules/exec-summary/template.md', filename: 'template.md', mime_type: 'text/markdown', sha256: sha256(execTpl), storage_rel_path: 's/alice/exec-tpl.md', sort_ts: '2026-12-29T12:00:00Z' },
        { id: 'sf_alice_sla', scope: 'shared_customer', owner_subject: 'usr_alice', path: 'assets/modules/std-sla/body.md', filename: 'body.md', mime_type: 'text/markdown', sha256: sha256(stdSlaMd), storage_rel_path: 's/alice/std-sla.md', sort_ts: '2026-12-29T12:00:00Z' },
        { id: 'sf_alice_draft', scope: 'shared_customer', owner_subject: 'usr_alice', path: 'assets/modules/draft/notes.md', filename: 'notes.md', mime_type: 'text/markdown', sha256: sha256(draftMd), storage_rel_path: 's/alice/draft.md', sort_ts: '2026-12-29T12:00:00Z' },
      ],
      blobs,
    })

    const compiler = new MasterDocCompilerDomain(ctx)

    // Alice compiles seamlessly with vault facts + vault module section + official linked ref, while internal_draft is blocked!
    const aliceRes = await compiler.resolveProjectMasterDoc('prj_alice', 'usr_alice')
    expect(aliceRes.available).toBe(true)
    expect(aliceRes.title).toBe('华东星辰科技 投标方案')
    expect(aliceRes.markdown).toContain('华东星辰科技 承诺核心系统可用率达 99.95%')
    expect(aliceRes.markdown).toContain('全年 7×24 小时响应')
    expect(aliceRes.markdown).not.toContain('内部未发布草稿价格')
    expect(aliceRes.unresolvedRefs).toContain('vault_draft_ref:ref://vault/draft_notes')

    // Bob receives ZERO bytes from Alice's vault assets or vaultFileId!
    const bobRes = await compiler.resolveProjectMasterDoc('prj_bob', 'usr_bob')
    expect(bobRes.markdown).not.toContain('华东星辰科技')
    expect(bobRes.markdown).not.toContain('全年 7×24 小时响应')
    expect(bobRes.unresolvedRefs).toEqual(
      expect.arrayContaining([
        'facts_import:ref://vault/assets/data-schemas/defaults.json',
        'section:ref://vault/assets/modules/exec-summary/template.md',
        'section:ref://vault/stolen_link',
      ]),
    )

    // Traversal attack under ref://vault/ throws 400 path_traversal_blocked
    const evilManifest = 'doc_id: evil\nsections:\n  - path: ref://vault/assets/../../etc/passwd\n'
    blobs['p/evil/document.yaml'] = evilManifest
    const evilCtx = createMockMasterDocContext({
      projects: { prj_evil: { id: 'prj_evil', subject: 'usr_alice', title: 'Evil' } },
      projectFiles: [
        { id: 'pf_e1', project_id: 'prj_evil', area: 'working', path: 'document.yaml', filename: 'document.yaml', mime_type: 'text/yaml', sha256: sha256(evilManifest), storage_rel_path: 'p/evil/document.yaml', sort_ts: '2026-12-29T12:00:00Z' },
      ],
      spaceFiles: [],
      blobs,
    })
    await expect(new MasterDocCompilerDomain(evilCtx).resolveProjectMasterDoc('prj_evil', 'usr_alice')).rejects.toThrow(
      /Unsafe segment|Disallowed vault reference/,
    )
  })
})
