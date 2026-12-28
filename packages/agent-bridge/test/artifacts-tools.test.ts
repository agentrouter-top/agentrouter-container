import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient } from '../src/client.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import { InMemoryContainerServer } from '../src/mock-server.ts'
import { BRIDGE_MCP_TOOL_COUNT, createBridgeTools } from '../src/tools.ts'
import { renderCloudWorkspaceAgentsMd } from '../src/watch/workspace-agents-md.ts'
import { BUILT_IN_CLOUD_SKILLS } from '../src/watch/workspace-skills.ts'

describe('Agent Bridge Artifact Substrate MCP Tools (31 tools)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn().catch(() => {})
    }
  })

  async function setupHarness() {
    const server = new InMemoryContainerServer()
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-art-tools-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_art_test' },
      body: JSON.stringify({ title: '智慧政务云一期交付' }),
    })
    expect(createRes.status).toBe(201)
    const { project } = (await createRes.json()) as { project: { id: string } }

    const client = new AgentBridgeClient({
      baseUrl,
      token: server.bridgeToken,
      agentId: 'agent_art_1',
    })
    const heartbeats = new HeartbeatManager(client)
    cleanups.push(async () => heartbeats.stopAll())

    const tools = createBridgeTools({ client, heartbeats, workDir })
    const toolMap = new Map(tools.map((t) => [t.name, t]))

    return { server, baseUrl, workDir, projectId: project.id, client, tools, toolMap }
  }

  it('registers exactly 31 MCP tools including container_artifact_upsert/list/archive', async () => {
    const { tools, toolMap } = await setupHarness()
    expect(BRIDGE_MCP_TOOL_COUNT).toBeGreaterThanOrEqual(59)
    expect(tools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)
    expect(toolMap.has('container_artifact_upsert')).toBe(true)
    expect(toolMap.has('container_artifact_list')).toBe(true)
    expect(toolMap.has('container_artifact_archive')).toBe(true)
  })

  it('uploads HTML design draft via localPath in place, preserves stable artifact_id across v1->v2, lists and archives without deleting physical file', async () => {
    const { workDir, projectId, client, toolMap } = await setupHarness()

    // 1. Write local HTML design draft v1 and upsert via localPath
    const draftLocal = path.join(workDir, 'layout.html')
    await writeFile(
      draftLocal,
      '<!doctype html><html><body><h1>方案 A vs B v1</h1><button onclick="window.XuZhangArtifact?.selectChoice({optionId:\'A\',label:\'方案 A\'})">选 A</button></body></html>',
      'utf8',
    )

    const upsertTool = toolMap.get('container_artifact_upsert')!
    const listTool = toolMap.get('container_artifact_list')!
    const archiveTool = toolMap.get('container_artifact_archive')!

    const resV1 = (await upsertTool.execute({
      projectId,
      localPath: draftLocal,
      relativePath: '设计稿/PPT排版设计稿.html',
      kind: 'design_draft',
      title: 'PPT 排版设计稿',
      summary: '首版 3 套板式交互方案对比',
      version: 'v1',
    })) as {
      created: boolean
      artifact: {
        id: string
        fileId: string
        kind: string
        previewKind: string
        includeInPack: boolean
        effectiveVersionNum: number
        versionLabel: string
      }
      file: { id: string; mimeType: string; path: string }
    }

    expect(resV1.created).toBe(true)
    expect(resV1.artifact.id).toMatch(/^art_/)
    expect(resV1.artifact.kind).toBe('design_draft')
    expect(resV1.artifact.previewKind).toBe('html_draft')
    expect(resV1.artifact.includeInPack).toBe(false)
    expect(resV1.artifact.effectiveVersionNum).toBe(1)
    expect(resV1.file.mimeType).toBe('text/html; charset=utf-8')
    expect(resV1.file.path).toBe('设计稿/PPT排版设计稿.html')

    // 2. Update HTML draft locally and re-upsert at identical relativePath -> same fileId AND same artifact.id!
    await writeFile(
      draftLocal,
      '<!doctype html><html><body><h1>方案 A vs B v2 (更新配色)</h1></body></html>',
      'utf8',
    )

    const resV2 = (await upsertTool.execute({
      projectId,
      localPath: draftLocal,
      relativePath: '设计稿/PPT排版设计稿.html',
      summary: '第二版调整视觉层次与标题层级',
      version: 'v2',
    })) as {
      created: boolean
      artifact: {
        id: string
        fileId: string
        effectiveVersionNum: number
        versionLabel: string
        summary: string
      }
      file: { id: string }
    }

    expect(resV2.created).toBe(false)
    expect(resV2.file.id).toBe(resV1.file.id)
    expect(resV2.artifact.id).toBe(resV1.artifact.id)
    expect(resV2.artifact.effectiveVersionNum).toBe(2)
    expect(resV2.artifact.versionLabel).toBe('v2')
    expect(resV2.artifact.summary).toBe('第二版调整视觉层次与标题层级')

    // 3. List active artifacts and verify counts
    const listed = (await listTool.execute({ projectId })) as {
      artifacts: Array<{ id: string; kind: string }>
      counts: { all: number; byKind: Record<string, number>; shared: number }
    }
    expect(listed.artifacts).toHaveLength(1)
    expect(listed.counts.all).toBe(1)
    expect(listed.counts.byKind.design_draft).toBe(1)

    // 4. Archive logical artifact -> disappears from active list, physical file remains intact in sandbox!
    const archived = (await archiveTool.execute({
      projectId,
      artifactId: resV1.artifact.id,
      status: 'superseded',
      reason: '已定稿进入正式成稿阶段',
    })) as {
      archived: true
      artifact: { id: string; status: string; metadata: Record<string, unknown> }
    }
    expect(archived.archived).toBe(true)
    expect(archived.artifact.status).toBe('superseded')
    expect(archived.artifact.metadata.archiveReason).toBe('已定稿进入正式成稿阶段')

    const listedAfter = (await listTool.execute({ projectId, status: 'active' })) as {
      artifacts: unknown[]
      counts: { all: number }
    }
    expect(listedAfter.artifacts).toHaveLength(0)
    expect(listedAfter.counts.all).toBe(0)

    const sandbox = await client.getSandbox(projectId)
    expect(sandbox.files.some((f) => f.id === resV1.file.id)).toBe(true)
  })

  it('auto-upserts official & companion artifacts via container_publish_deliverables with optional hints', async () => {
    const { workDir, projectId, toolMap } = await setupHarness()

    const reportPath = path.join(workDir, '智慧政务云可研报告.md')
    const notesPath = path.join(workDir, '答辩演讲稿.md')
    await writeFile(reportPath, '# 智慧政务云可研报告\n正文内容', 'utf8')
    await writeFile(notesPath, '# 答辩演讲稿\n内部提示词', 'utf8')

    const publishTool = toolMap.get('container_publish_deliverables')!
    const published = (await publishTool.execute({
      projectId,
      version: 'v1',
      title: '首版交付成果',
      summary: '交付可研报告正式正件与内部演讲辅助稿',
      files: [
        {
          localPath: reportPath,
          artifactKind: 'official',
          artifactSummary: '完整可研报告正文',
          includeInPack: true,
        },
        {
          localPath: notesPath,
          role: 'speaker_notes',
          artifactKind: 'companion',
          includeInPack: false,
        },
      ],
    })) as {
      artifacts?: Array<{ id: string; kind: string; includeInPack: boolean; title: string }>
    }

    expect(published.artifacts).toHaveLength(2)
    expect(published.artifacts![0]!.kind).toBe('official')
    expect(published.artifacts![0]!.includeInPack).toBe(true)
    expect(published.artifacts![1]!.kind).toBe('companion')
    expect(published.artifacts![1]!.includeInPack).toBe(false)
  })

  it('enforces HTML draft guidance in design-before-drafting skill and Zero-Jargon terms in AGENTS.md', () => {
    const designSkill = BUILT_IN_CLOUD_SKILLS.find((s) => s.name === 'design-before-drafting')
    expect(designSkill).toBeDefined()
    expect(designSkill!.body).toContain('XuZhangArtifact?.selectChoice')
    expect(designSkill!.body).toContain('container_artifact_upsert')
    expect(designSkill!.body).toContain('includeInPack: true')
    expect(designSkill!.body).toContain('includeInPack: false')

    const agentsMd = renderCloudWorkspaceAgentsMd({
      projectId: 'prj_demo',
      projectTitle: '测试项目',
    })
    for (const forbiddenTerm of [
      'container_*',
      'art_...',
      'shr_...',
      'project_artifacts',
      'artifact_share_links',
      'locked_snapshot',
      'live_head',
    ]) {
      expect(agentsMd).toContain(forbiddenTerm)
    }
    expect(agentsMd).toContain('只读分享链接')
  })

  it('container_space_list reports fresh updatedAt (not createdAt) on both /spaces and 404-fallback /sandbox paths (sig_b632fac8ad11)', async () => {
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-space-list-upd-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))
    const projectId = 'prj_upd_list'
    const createdAt = '2026-12-20T08:00:00.000Z'
    const updatedAt = '2026-12-28T10:38:00.000Z'
    const sampleFile = {
      id: 'fil_deliverable_1',
      projectId,
      subject: 'cust_1',
      area: 'deliverables',
      path: '方案终稿.md',
      filename: '方案终稿.md',
      mimeType: 'text/markdown',
      bytes: 128,
      sha256: 'a'.repeat(64),
      version: 'v2.0',
      versionNum: 2,
      uploadedBy: 'agent',
      createdAt,
      updatedAt,
    }

    let forceSpaces404 = false
    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const { pathname } = new URL(url)
      if (pathname === `/api/bridge/v1/projects/${projectId}/spaces`) {
        if (forceSpaces404) {
          return new Response(JSON.stringify({ error: 'not_found', message: 'not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return new Response(
          JSON.stringify({
            projectId,
            ownerSubject: 'cust_1',
            sharedStudio: [],
            sharedCustomer: [],
            projectFiles: [sampleFile],
            externalRefs: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (pathname === `/api/bridge/v1/projects/${projectId}/sandbox`) {
        return new Response(
          JSON.stringify({
            project: {
              id: projectId,
              containerId: 'bid-delivery-v1',
              subject: 'cust_1',
              title: '测试工程',
              status: 'in_progress',
              workflowMode: 'direct',
              paymentStatus: 'unpaid',
              uploadUnlocked: true,
              currentStageId: null,
              intakeData: {},
              mountedVaultProfileId: null,
              claimedBy: null,
              leaseExpiresAt: null,
              activeHoldId: null,
              lastEventSeq: 0,
              createdAt,
              updatedAt,
            },
            files: [{ ...sampleFile, downloadPath: `/api/bridge/v1/projects/${projectId}/sandbox/files/${sampleFile.id}/content` }],
            vault: null,
            externalRefs: [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ error: 'not_found', message: pathname }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    const client = new AgentBridgeClient({
      baseUrl: 'http://bridge.local',
      token: 'brg_test',
      agentId: 'agent-test',
      fetchImpl: fakeFetch,
    })
    const tools = createBridgeTools({ client, heartbeats: new HeartbeatManager(client), workDir })
    const spaceList = tools.find((t) => t.name === 'container_space_list')!

    const resSpaces = (await spaceList.execute({ projectId, scope: 'project' })) as {
      projectFiles: Array<{ fileId: string; updatedAt: string }>
    }
    expect(resSpaces.projectFiles[0]).toMatchObject({ fileId: sampleFile.id, updatedAt })

    forceSpaces404 = true
    const resSandbox = (await spaceList.execute({ projectId, scope: 'project' })) as {
      projectFiles: Array<{ fileId: string; updatedAt: string }>
    }
    expect(resSandbox.projectFiles[0]).toMatchObject({ fileId: sampleFile.id, updatedAt })
  })
})
