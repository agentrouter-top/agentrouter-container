import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createBridgeTools,
  getProjectSandboxDir,
  runSandboxDocAssemble,
  runSandboxDocCi,
  type AgentBridgeClient,
  type HeartbeatManager,
} from '../src/index.ts'

function sha256(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex')
}

function createMockVaultClient(files: {
  sharedCustomer?: Array<{
    id: string
    path: string
    filename: string
    description?: string
    updatedAt?: string
    content: string
  }>
  sharedStudio?: Array<{
    id: string
    path: string
    filename: string
    description?: string
    updatedAt?: string
    content: string
  }>
  projectFiles?: Array<{
    id: string
    area?: 'inputs' | 'working' | 'deliverables'
    path: string
    filename: string
    updatedAt?: string
    content: string
  }>
  vaultItems?: Array<{
    id: string
    category: string
    title: string
    summary?: string
    tags?: string[]
    content: string
    updatedAt?: string
  }>
}) {
  const byId = new Map<string, { content: string; filename: string }>()
  for (const list of [files.sharedCustomer, files.sharedStudio, files.projectFiles]) {
    for (const f of list ?? []) {
      byId.set(f.id, { content: f.content, filename: f.filename })
    }
  }

  return {
    getProjectSpaces: async () => ({
      sharedCustomer: (files.sharedCustomer ?? []).map((f) => ({
        id: f.id,
        path: f.path,
        filename: f.filename,
        mimeType: 'text/markdown',
        sizeBytes: Buffer.byteLength(f.content, 'utf8'),
        sha256: sha256(f.content),
        description: f.description ?? null,
        updatedAt: f.updatedAt ?? '2026-12-28T10:00:00Z',
      })),
      sharedStudio: (files.sharedStudio ?? []).map((f) => ({
        id: f.id,
        path: f.path,
        filename: f.filename,
        mimeType: 'text/markdown',
        sizeBytes: Buffer.byteLength(f.content, 'utf8'),
        sha256: sha256(f.content),
        description: f.description ?? null,
        updatedAt: f.updatedAt ?? '2026-12-28T09:00:00Z',
      })),
      projectFiles: (files.projectFiles ?? []).map((f) => ({
        id: f.id,
        area: f.area ?? 'inputs',
        path: f.path,
        filename: f.filename,
        mimeType: 'text/markdown',
        bytes: Buffer.byteLength(f.content, 'utf8'),
        sha256: sha256(f.content),
        version: null,
        uploadedBy: 'customer',
        createdAt: f.updatedAt ?? '2026-12-28T08:00:00Z',
        updatedAt: f.updatedAt ?? '2026-12-28T08:00:00Z',
      })),
      externalRefs: [],
    }),
    getSandbox: async () => ({
      files: [],
      vault: {
        items: (files.vaultItems ?? []).map((item) => ({
          id: item.id,
          category: item.category,
          title: item.title,
          summary: item.summary ?? null,
          tags: item.tags ?? [],
          content: item.content,
          updatedAt: item.updatedAt ?? '2026-12-28T11:00:00Z',
        })),
      },
    }),
    readSpaceFileText: async (_projectId: string, fileId: string) => {
      const hit = byId.get(fileId)
      if (!hit) throw new Error(`File not found: ${fileId}`)
      return { content: hit.content, totalLines: hit.content.split('\n').length }
    },
    downloadSpaceFile: async (fileId: string) => {
      const hit = byId.get(fileId)
      if (!hit) throw new Error(`Space file not found: ${fileId}`)
      const bytes = new Uint8Array(Buffer.from(hit.content, 'utf8'))
      return { bytes, sha256: sha256(bytes), contentType: 'text/markdown; charset=utf-8' }
    },
    downloadFile: async (_projectId: string, fileId: string) => {
      const hit = byId.get(fileId)
      if (!hit) throw new Error(`Project file not found: ${fileId}`)
      const bytes = new Uint8Array(Buffer.from(hit.content, 'utf8'))
      return { bytes, sha256: sha256(bytes), contentType: 'text/markdown; charset=utf-8' }
    },
  } as unknown as AgentBridgeClient
}

const stubHeartbeats = {
  start: () => ({ projectId: 'p1', leaseExpiresAt: '', leaseTtlSeconds: 300 }),
  stop: () => {},
  stopAll: () => {},
} as unknown as HeartbeatManager

describe('Layer 1 Personal Vault MCP Tools (container_vault_search & container_vault_link)', () => {
  let tmpWorkDir = ''

  beforeEach(async () => {
    tmpWorkDir = await mkdtemp(path.join(os.tmpdir(), 'ar-vault-tools-'))
  })

  afterEach(async () => {
    if (tmpWorkDir) {
      await rm(tmpWorkDir, { recursive: true, force: true })
    }
  })

  it('container_vault_search ranks metadata + bounded snippets and filters by scope, extension, and authority', async () => {
    const policyText =
      '# ISO-27001 Security Policy\n\nSection 4.2 requires AES-256 encryption at rest and quarterly compliance audits across all production databases.\n'
    const draftText = '# Internal Draft Notes\n\nEarly brainstorm about encryption and SLA targets.\n'
    const client = createMockVaultClient({
      sharedCustomer: [
        {
          id: 'spf_policy_1',
          path: 'standards/iso-27001-policy-official.md',
          filename: 'iso-27001-policy-official.md',
          description: 'Official information security policy v3.2',
          content: policyText,
        },
        {
          id: 'spf_draft_1',
          path: 'notes/security-draft.txt',
          filename: 'security-draft.txt',
          description: 'internal draft brainstorm',
          content: draftText,
        },
      ],
      sharedStudio: [
        {
          id: 'spf_studio_1',
          path: 'templates/architecture-checklist.md',
          filename: 'architecture-checklist.md',
          description: 'Reusable studio checklist',
          content: '# Architecture Checklist\n- Verify HA failover\n',
        },
      ],
      vaultItems: [
        {
          id: 'vlt_sla_1',
          category: 'standards',
          title: 'SLA Baseline',
          summary: '99.95% uptime SLA commitment',
          tags: ['sla', 'official'],
          content: 'Core platform SLA availability must stay >= 99.95% monthly.',
        },
      ],
    })

    const tools = createBridgeTools({ client, heartbeats: stubHeartbeats, workDir: tmpWorkDir })
    const searchTool = tools.find((t) => t.name === 'container_vault_search')!

    // 1. Query with includeSnippets: true finds snippet match and ranks official policy first
    const res = (await searchTool.execute({
      projectId: 'prj-vault-1',
      query: 'AES-256 encryption',
      includeSnippets: true,
    })) as {
      totalMatched: number
      results: Array<{
        fileId: string
        spaceScope: string
        authority: string
        snippet?: string
      }>
    }
    expect(res.totalMatched).toBeGreaterThanOrEqual(1)
    expect(res.results[0]!.fileId).toBe('spf_policy_1')
    expect(res.results[0]!.authority).toBe('official_issued')
    expect(res.results[0]!.snippet).toContain('AES-256 encryption')

    // 2. Filter by scope + extension + authority
    const filtered = (await searchTool.execute({
      projectId: 'prj-vault-1',
      scopes: ['shared_customer'],
      extensions: ['.txt'],
      authority: ['internal_draft'],
    })) as {
      results: Array<{ fileId: string; authority: string }>
    }
    expect(filtered.results).toHaveLength(1)
    expect(filtered.results[0]!.fileId).toBe('spf_draft_1')
    expect(filtered.results[0]!.authority).toBe('internal_draft')

    // 3. Vault item search
    const vaultRes = (await searchTool.execute({
      projectId: 'prj-vault-1',
      scopes: ['vault'],
      query: '99.95%',
      includeSnippets: true,
    })) as {
      results: Array<{ fileId: string; spaceScope: string; snippet?: string }>
    }
    expect(vaultRes.results).toHaveLength(1)
    expect(vaultRes.results[0]!.fileId).toBe('vlt_sla_1')
    expect(vaultRes.results[0]!.spaceScope).toBe('vault')
    expect(vaultRes.results[0]!.snippet).toContain('99.95%')
  })

  it('container_vault_link downloads atomic snapshot with SHA-256, rejects path traversal, warns on internal_draft, and passes end-to-end doc_assemble + doc_ci vault_ref_integrity', async () => {
    const projectId = 'prj-e2e-vault'
    const policyContent =
      '# 信息安全管理制度 V3.2\n\n第4.2条要求全量核心数据加密落盘并按季审计。\n'
    const draftContent = '# 未定稿草稿\n\n待确认的预算草案。\n'

    const client = createMockVaultClient({
      sharedCustomer: [
        {
          id: 'spf_iso27001',
          path: 'policies/iso-27001-policy.md',
          filename: 'iso-27001-policy.md',
          description: '正式印发版本 V3.2',
          content: policyContent,
        },
        {
          id: 'spf_budget_draft',
          path: 'drafts/budget-draft.md',
          filename: 'budget-draft.md',
          content: draftContent,
        },
      ],
    })

    const tools = createBridgeTools({ client, heartbeats: stubHeartbeats, workDir: tmpWorkDir })
    const linkTool = tools.find((t) => t.name === 'container_vault_link')!
    const searchTool = tools.find((t) => t.name === 'container_vault_search')!

    // 1. Reject path traversal attempts in vaultLinksPath, snapshotDir, and sourcePath
    await expect(
      linkTool.execute({
        projectId,
        vaultFileId: 'spf_iso27001',
        vaultLinksPath: '../escaped-vault-links.json',
      }),
    ).rejects.toThrow(/Path traversal|safe relative path/i)

    await expect(
      linkTool.execute({
        projectId,
        vaultFileId: 'spf_iso27001',
        snapshotDir: '../../outside',
      }),
    ).rejects.toThrow(/Path traversal|safe relative path/i)

    await expect(
      linkTool.execute({
        projectId,
        sourcePath: '../secret.txt',
        fetchSnapshot: false,
      }),
    ).rejects.toThrow(/Path traversal|safe relative path/i)

    // 2. Link official policy from Cloud Space -> atomic snapshot + exact SHA-256
    const linkRes = (await linkTool.execute({
      projectId,
      id: 'iso-27001-policy',
      title: '信息安全管理制度 V3.2',
      vaultScope: 'shared_customer',
      vaultFileId: 'spf_iso27001',
      version: 'v3.2',
      authority: 'official_issued',
      excerpt: '第4.2条要求全量核心数据加密落盘并按季审计。',
    })) as {
      linked: boolean
      id: string
      citationUri: string
      vaultLinksPath: string
      localSnapshotPath: string
      sha256: string
      authority: string
      readOnly: boolean
      warnings: string[]
    }

    expect(linkRes.linked).toBe(true)
    expect(linkRes.citationUri).toBe('ref://vault/iso-27001-policy')
    expect(linkRes.localSnapshotPath).toBe('refs/iso-27001-policy.md')
    expect(linkRes.sha256).toBe(sha256(policyContent))
    expect(linkRes.authority).toBe('official_issued')
    expect(linkRes.readOnly).toBe(true)
    expect(linkRes.warnings).toHaveLength(0)

    // 3. Link a second entry with internal_draft -> emits clear forbidDraftCitation warning & preserves first entry
    const draftLinkRes = (await linkTool.execute({
      projectId,
      title: '预算草案',
      vaultScope: 'shared_customer',
      vaultFileId: 'spf_budget_draft',
      authority: 'internal_draft',
    })) as {
      linked: boolean
      id: string
      warnings: string[]
    }
    expect(draftLinkRes.linked).toBe(true)
    expect(draftLinkRes.id).toMatch(/^vault-[a-f0-9]{8}$/)
    expect(draftLinkRes.warnings.length).toBe(1)
    expect(draftLinkRes.warnings[0]).toContain('forbidDraftCitation')

    // 4. Link an existing local sandbox file via sourcePath without duplicating it
    const sandboxDir = getProjectSandboxDir(tmpWorkDir, projectId)
    await mkdir(path.join(sandboxDir, 'local-refs'), { recursive: true })
    const localRefContent = '# Local Hardware Spec\n\nGPU: 8x H200\n'
    await writeFile(path.join(sandboxDir, 'local-refs', 'hw-spec.md'), localRefContent, 'utf8')

    const localLinkRes = (await linkTool.execute({
      projectId,
      sourcePath: 'local-refs/hw-spec.md',
      authority: 'reference_only',
      fetchSnapshot: false,
    })) as {
      linked: boolean
      id: string
      localSnapshotPath: string
      sha256: string
    }
    expect(localLinkRes.linked).toBe(true)
    expect(localLinkRes.id).toBe('hw-spec')
    expect(localLinkRes.localSnapshotPath).toBe('local-refs/hw-spec.md')
    expect(localLinkRes.sha256).toBe(sha256(localRefContent))

    // Verify search now surfaces alreadyLinkedId
    const searchAfterLink = (await searchTool.execute({
      projectId,
      query: 'iso-27001',
    })) as {
      results: Array<{ fileId: string; alreadyLinkedId?: string }>
    }
    expect(searchAfterLink.results[0]!.alreadyLinkedId).toBe('iso-27001-policy')

    // 5. End-to-end round-trip with runSandboxDocAssemble + runSandboxDocCi (`vault_ref_integrity`)
    await mkdir(path.join(sandboxDir, 'chapters'), { recursive: true })
    await writeFile(
      path.join(sandboxDir, 'chapters', 'security.md'),
      [
        '## 安全合规设计',
        '',
        '本方案严格遵循 ref://vault/iso-27001-policy#4.2 的全量加密要求，并参考硬件基线 ref://vault/hw-spec。',
        '',
      ].join('\n'),
      'utf8',
    )
    await writeFile(
      path.join(sandboxDir, 'doc-project.json'),
      JSON.stringify(
        {
          version: 1,
          title: '智慧园区安全升级方案',
          outputPath: 'deliverables/security-plan.md',
          vaultLinksPath: 'vault-links.json',
          sources: [{ id: 'sec', title: '安全合规', path: 'chapters/security.md' }],
        },
        null,
        2,
      ),
      'utf8',
    )
    await writeFile(
      path.join(sandboxDir, '.docci.json'),
      JSON.stringify(
        {
          version: 1,
          vaultLinksPath: 'vault-links.json',
          targets: ['chapters/security.md', 'deliverables/security-plan.md'],
          rules: [
            {
              type: 'vault_ref_integrity',
              severity: 'error',
              options: {
                forbidDraftCitation: true,
                verifyLocalSnapshot: true,
              },
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    )

    const assembleRes = await runSandboxDocAssemble({
      sandboxDir,
      citationStyle: 'inline',
      failOnMissingVaultRef: true,
      failOnDraftVaultRef: true,
    })
    expect(assembleRes.ok).toBe(true)
    expect(assembleRes.errors).toEqual([])
    expect(assembleRes.manifest.vaultRefs.resolved).toHaveLength(2)
    expect(assembleRes.manifest.vaultRefs.missing).toHaveLength(0)

    const assembledMd = await readFile(
      path.join(sandboxDir, 'deliverables', 'security-plan.md'),
      'utf8',
    )
    expect(assembledMd).toContain('[参考: 信息安全管理制度 V3.2 (v3.2) §4.2]')

    const ciRes = await runSandboxDocCi({ sandboxDir })
    expect(ciRes.ok).toBe(true)
    expect(ciRes.summary.errors).toBe(0)

    // 6. Tampering with local snapshot is immediately caught by vault_ref_integrity
    await writeFile(path.join(sandboxDir, 'refs', 'iso-27001-policy.md'), 'TAMPERED', 'utf8')
    const tamperedCi = await runSandboxDocCi({ sandboxDir })
    expect(tamperedCi.ok).toBe(false)
    expect(tamperedCi.summary.errors).toBeGreaterThanOrEqual(1)
  })
})
