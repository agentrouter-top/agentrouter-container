import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BID_DELIVERY_RECIPE_V1 } from '@agentrouter-top/container-protocol'
import { AgentBridgeClient } from '../src/client.ts'
import { InMemoryContainerServer } from '../src/mock-server.ts'
import { syncProjectSandbox } from '../src/sandbox.ts'
import {
  buildFrontdeskPrompt,
  buildWorkerPrompt,
  hasNonVoiceInputFiles,
} from '../src/watch.ts'

describe('agent-bridge Dual-Layer Spaces Sync, Pruning & Prompt Space Map', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('syncs shared/studio/ + shared/customer/ + inputs/, skips unchanged SHA-256 on 2nd sync, prunes deleted shared files, ignores shared/* in hasNonVoiceInputFiles, and injects Workspace Space Map into prompts', async () => {
    const server = new InMemoryContainerServer({
      container: BID_DELIVERY_RECIPE_V1,
      bridgeToken: 'ar_brg_spaces_test',
    })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-bridge-spaces-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const subject = 'sub_dual_space_cust'
    const otherSubject = 'sub_other_cust'

    // Seed studio shared file, customer shared files, and another customer's private shared file
    const studioText = '# 工作室模板规范\n\n必须包含合规评分对照表。'
    const custQualText = '# 客户历史资质\n\nISO 9001 + CMMI 5 认证。'
    const custTempText = '临时素材（稍后删除）'

    const studioMeta = server.addSpaceFile({
      scope: 'shared_studio',
      ownerSubject: null,
      path: 'templates/写作规范.md',
      mimeType: 'text/markdown; charset=utf-8',
      description: '通用写作标准',
      bytes: Buffer.from(studioText, 'utf8'),
    })
    const custMeta1 = server.addSpaceFile({
      scope: 'shared_customer',
      ownerSubject: subject,
      path: 'company/企业资质.md',
      mimeType: 'text/markdown; charset=utf-8',
      description: '跨项目资质文件',
      bytes: Buffer.from(custQualText, 'utf8'),
    })
    const custMeta2 = server.addSpaceFile({
      scope: 'shared_customer',
      ownerSubject: subject,
      path: 'drafts/临时说明.txt',
      mimeType: 'text/plain; charset=utf-8',
      bytes: Buffer.from(custTempText, 'utf8'),
    })
    server.addSpaceFile({
      scope: 'shared_customer',
      ownerSubject: otherSubject,
      path: 'secret/其他客户机密.txt',
      mimeType: 'text/plain; charset=utf-8',
      bytes: Buffer.from('DO NOT LEAK', 'utf8'),
    })

    // Create a consult project with ZERO project input files yet
    const prjRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '咨询模式双空间验证', workflowMode: 'consult' }),
    })
    expect(prjRes.status).toBe(201)
    const { project } = (await prjRes.json()) as { project: { id: string } }

    const client = new AgentBridgeClient({
      baseUrl,
      token: 'ar_brg_spaces_test',
      agentId: 'agent-spaces-01',
    })

    // 1. First sync: downloads shared/studio/ and shared/customer/ (excluding otherSubject!), 0 project inputs
    const sync1 = await syncProjectSandbox(client, project.id, workDir)
    expect(sync1.downloaded).toHaveLength(0)
    expect(sync1.sharedStudioCount).toBe(1)
    expect(sync1.sharedCustomerCount).toBe(2)
    expect(sync1.sharedDownloaded).toHaveLength(3)
    expect(sync1.sharedSkipped).toHaveLength(0)

    // CRITICAL: hasNonVoiceInputFiles MUST return false when only shared/* files exist!
    expect(hasNonVoiceInputFiles(sync1)).toBe(false)

    const studioLocal = path.join(sync1.sandboxDir, 'shared', 'studio', 'templates', '写作规范.md')
    const cust1Local = path.join(sync1.sandboxDir, 'shared', 'customer', 'company', '企业资质.md')
    const cust2Local = path.join(sync1.sandboxDir, 'shared', 'customer', 'drafts', '临时说明.txt')
    expect(await readFile(studioLocal, 'utf8')).toBe(studioText)
    expect(await readFile(cust1Local, 'utf8')).toBe(custQualText)
    expect(await readFile(cust2Local, 'utf8')).toBe(custTempText)

    // Other customer's file must NOT be synced
    await expect(
      stat(path.join(sync1.sandboxDir, 'shared', 'customer', 'secret', '其他客户机密.txt')),
    ).rejects.toThrow()

    // 2. Verify Frontdesk & Worker prompts include the crisp Workspace Space Map
    const spacesResp = await client.getProjectSpaces(project.id)
    expect(spacesResp.sharedStudio.map((f) => f.id)).toEqual([studioMeta.id])
    expect(spacesResp.sharedCustomer.map((f) => f.id).sort()).toEqual(
      [custMeta1.id, custMeta2.id].sort(),
    )

    const fullProject = (await client.getSandbox(project.id)).project
    const frontdeskPrompt = buildFrontdeskPrompt({
      container: BID_DELIVERY_RECIPE_V1,
      project: fullProject,
      sandboxDir: sync1.sandboxDir,
      syncResult: sync1,
      reason: 'new_project',
      newCustomerEvents: [],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus: {
        state: 'idle',
        currentTaskType: null,
        currentTaskSummary: null,
        startedAt: null,
        lastCompletedSummary: null,
        lastCompletedAt: null,
        lastStatus: null,
        lastError: null,
        workerTurnCount: 0,
        queuedDispatch: false,
        updatedAt: new Date().toISOString(),
      },
      workerRunningNow: false,
      customInstructions: null,
    })
    expect(frontdeskPrompt).toContain('Workspace Space Map')
    expect(frontdeskPrompt).toContain('shared/studio/templates/写作规范.md')
    expect(frontdeskPrompt).toContain('shared/customer/company/企业资质.md')
    expect(frontdeskPrompt).toContain('客户跨项目共享空间')

    const workerPrompt = buildWorkerPrompt({
      container: BID_DELIVERY_RECIPE_V1,
      project: fullProject,
      sandboxDir: sync1.sandboxDir,
      syncResult: sync1,
      dispatch: {
        taskType: 'analyze',
        summary: 'Analyze tender with customer shared quals',
        requestedAt: new Date().toISOString(),
      },
      studioNotes: '',
      conversationId: null,
      customInstructions: null,
    })
    expect(workerPrompt).toContain('Workspace Space Map')
    expect(workerPrompt).toContain('shared/customer/company/企业资质.md')

    // 3. Second sync with no changes skips all 3 shared files via SHA-256
    const sync2 = await syncProjectSandbox(client, project.id, workDir)
    expect(sync2.sharedDownloaded).toHaveLength(0)
    expect(sync2.sharedSkipped).toHaveLength(3)
    expect(sync2.prunedSharedFiles).toHaveLength(0)

    // 4. Delete custMeta2 remotely + upload a project input file -> 3rd sync prunes cust2Local & downloads input!
    server.deleteSpaceFile(custMeta2.id)
    const upInputRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/files`, {
      method: 'POST',
      headers: {
        'X-Subject': subject,
        'Content-Type': 'application/octet-stream',
        'X-Sandbox-Path': encodeURIComponent('招标需求书.md'),
        'X-Sandbox-Filename': encodeURIComponent('招标需求书.md'),
        'X-Sandbox-Mime-Type': 'text/markdown; charset=utf-8',
      },
      body: Buffer.from('# 招标文件\n\n要求提供 ISO9001 资质。', 'utf8'),
    })
    expect(upInputRes.status).toBe(201)

    const sync3 = await syncProjectSandbox(client, project.id, workDir)
    expect(sync3.downloaded).toHaveLength(1)
    expect(sync3.sharedCustomerCount).toBe(1)
    expect(sync3.sharedSkipped).toHaveLength(2)
    expect(sync3.prunedSharedFiles).toHaveLength(1)
    expect(sync3.prunedSharedFiles[0]?.fileId).toBe(custMeta2.id)
    await expect(stat(cust2Local)).rejects.toThrow()
    expect(hasNonVoiceInputFiles(sync3)).toBe(true)
  })
})
