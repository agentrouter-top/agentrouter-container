import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient } from '../src/client.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import { McpStdioServer } from '../src/mcp-server.ts'
import { InMemoryContainerServer } from '../src/mock-server.ts'
import { BRIDGE_MCP_TOOL_COUNT, createBridgeTools } from '../src/tools.ts'
import { renderCloudWorkspaceAgentsMd } from '../src/watch/workspace-agents-md.ts'

function createMcpHarness(tools: ReturnType<typeof createBridgeTools>) {
  const input = new PassThrough()
  const output = new PassThrough()
  const server = new McpStdioServer({ tools, input, output })
  let nextId = 1
  const pending = new Map<number, (msg: Record<string, unknown>) => void>()
  let buf = ''

  output.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    const lines = buf.split('\n')
    buf = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      const msg = JSON.parse(line) as Record<string, unknown>
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        pending.get(msg.id)!(msg)
        pending.delete(msg.id)
      }
    }
  })

  const runPromise = server.start()
  const request = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = nextId++
      pending.set(id, resolve)
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })

  const callToolRaw = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await request('tools/call', { name, arguments: args })
    if (res.error) throw new Error(`RPC error: ${JSON.stringify(res.error)}`)
    const result = res.result as {
      isError?: boolean
      structuredContent?: Record<string, unknown>
      content?: Array<{ text: string }>
    }
    return {
      isError: result.isError,
      structuredContent: result.structuredContent,
      text: result.content?.[0]?.text ?? '',
    }
  }

  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const raw = await callToolRaw(name, args)
    if (raw.isError) throw new Error(`Tool ${name} failed: ${raw.text}`)
    return raw.structuredContent ?? (JSON.parse(raw.text || '{}') as Record<string, unknown>)
  }

  return {
    request,
    callTool,
    callToolRaw,
    close: async () => {
      input.end()
      await runPromise
    },
  }
}

describe('Agent Bridge MCP — container_space_organize & Direct Download Links', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('organizes messy project uploads non-destructively via container_space_organize and posts crisp direct download links in messages & cards', async () => {
    const server = new InMemoryContainerServer({ bridgeToken: 'ar_brg_space_org_test' })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-space-org-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const subject = 'sub_org_user'
    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': subject, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '南网寻源整理测试' }),
    })
    expect(createRes.status).toBe(201)
    const { project } = (await createRes.json()) as { project: { id: string } }

    const upload = async (relPath: string, filename: string, content: string) => {
      const res = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          'X-Subject': subject,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent(relPath),
          'X-Sandbox-Filename': encodeURIComponent(filename),
        },
        body: Buffer.from(content, 'utf8'),
      })
      expect(res.status).toBe(201)
      return ((await res.json()) as { file: { id: string; sha256: string } }).file
    }

    const messy1 = await upload('未分类/规范标准2026.pdf', '规范标准2026.pdf', 'PDF-SPEC-BYTES')
    const messy2 = await upload('架构草图v1.docx', '架构草图v1.docx', 'DOCX-DESIGN-BYTES')
    const messy3 = await upload('旧版备份_dup.zip', '旧版备份_dup.zip', 'ZIP-ARCHIVE-BYTES')

    const sharedMeta = server.addSpaceFile({
      scope: 'shared_customer',
      ownerSubject: subject,
      path: 'templates/资质通用模板.md',
      mimeType: 'text/markdown; charset=utf-8',
      bytes: Buffer.from('# 资质模板', 'utf8'),
    })

    const client = new AgentBridgeClient({
      baseUrl,
      token: 'ar_brg_space_org_test',
      agentId: 'organizer-agent-01',
    })
    const tools = createBridgeTools({
      client,
      heartbeats: new HeartbeatManager(client),
      workDir,
    })
    expect(tools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)
    expect(BRIDGE_MCP_TOOL_COUNT).toBe(23)

    const mcp = createMcpHarness(tools)
    cleanups.push(() => mcp.close())

    // 1. tools/list exposes container_space_organize with full JSON schema
    const listRes = await mcp.request('tools/list')
    const listedTools = (listRes.result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }).tools
    const orgSchema = listedTools.find((t) => t.name === 'container_space_organize')
    expect(orgSchema).toBeTruthy()
    expect(Object.keys((orgSchema!.inputSchema.properties ?? {}) as Record<string, unknown>)).toEqual(
      expect.arrayContaining(['projectId', 'operations', 'summary']),
    )

    // 2. Execute batch non-destructive organization
    const orgResult = await mcp.callTool('container_space_organize', {
      projectId: project.id,
      operations: [
        { fileId: messy1.id, targetFolder: '01-规范指引/' },
        { fileId: messy2.id, targetFolder: '02-核心设计/', targetFilename: '系统架构设计方案.docx' },
        { fileId: messy3.id, targetFolder: '99-重复与归档/' },
      ],
      summary: '已整理 3 份原始材料进入规范、设计与归档目录',
    })
    expect(orgResult.movedCount).toBe(3)
    expect(orgResult.unchangedCount).toBe(0)

    const results = orgResult.results as Array<{
      fileId: string
      newPath: string
      originalRelativePath: string | null
    }>
    expect(results.find((r) => r.fileId === messy1.id)).toMatchObject({
      newPath: '01-规范指引/规范标准2026.pdf',
      originalRelativePath: '未分类/规范标准2026.pdf',
    })
    expect(results.find((r) => r.fileId === messy2.id)).toMatchObject({
      newPath: '02-核心设计/系统架构设计方案.docx',
      originalRelativePath: '架构草图v1.docx',
    })

    // 3. Re-organizing again preserves first originalRelativePath & untouched bytes
    const orgSecond = await mcp.callTool('container_space_organize', {
      projectId: project.id,
      operations: [{ fileId: messy1.id, targetFolder: '01-规范指引/国网标准' }],
    })
    expect((orgSecond.results as Array<{ originalRelativePath: string }>)[0]!.originalRelativePath).toBe(
      '未分类/规范标准2026.pdf',
    )

    const downloaded = await client.downloadFile(project.id, messy1.id, messy1.sha256)
    expect(Buffer.from(downloaded.bytes).toString('utf8')).toBe('PDF-SPEC-BYTES')

    // 4. Rejects path traversal & collisions cleanly
    const traversalErr = await mcp.callToolRaw('container_space_organize', {
      projectId: project.id,
      operations: [{ fileId: messy1.id, targetFolder: '../../etc' }],
    })
    expect(traversalErr.isError).toBe(true)

    const collisionErr = await mcp.callToolRaw('container_space_organize', {
      projectId: project.id,
      operations: [
        { fileId: messy3.id, targetFolder: '02-核心设计', targetFilename: '系统架构设计方案.docx' },
      ],
    })
    expect(collisionErr.isError).toBe(true)

    // 5. container_post_message attaches crisp direct download links for both project & shared files
    const msgRes = await mcp.callTool('container_post_message', {
      projectId: project.id,
      body: '已为您准备好架构方案与通用资质模板，点击即可直接下载：',
      downloadLinks: [
        { fileId: messy2.id },
        { fileId: sharedMeta.id, scope: 'shared_customer', label: '下载：企业资质通用模板' },
      ],
    })
    const postedEvt = msgRes.event as {
      payload: {
        body: string
        attachments: Array<{ fileId: string; filename: string }>
        meta?: { downloadLinks?: Array<{ fileId: string; url: string; label: string }> }
      }
    }
    expect(postedEvt.payload.attachments).toHaveLength(1)
    expect(postedEvt.payload.attachments[0]).toMatchObject({
      fileId: messy2.id,
      filename: '系统架构设计方案.docx',
    })
    expect(postedEvt.payload.body).toContain(
      `/api/container/v1/projects/${project.id}/files/${messy2.id}/download`,
    )
    expect(postedEvt.payload.body).toContain(
      `/api/container/v1/spaces/shared/files/${sharedMeta.id}/content`,
    )
    expect(postedEvt.payload.meta?.downloadLinks).toHaveLength(2)

    // 6. container_post_card supports direct downloadLinks on analysis_report cards
    const cardRes = await mcp.callTool('container_post_card', {
      projectId: project.id,
      card: {
        type: 'analysis_report',
        title: '目录整理报告',
        summary: '3 份材料已归类完成',
        sections: [{ id: 'overview', heading: '目录概览', bullets: ['01-规范指引：1 份'] }],
      },
      downloadLinks: [{ fileId: messy1.id }],
    })
    const dlLinks = cardRes.downloadLinks as Array<{ fileId: string; url: string }>
    expect(dlLinks).toHaveLength(1)
    expect(dlLinks[0]!.url).toBe(
      `/api/container/v1/projects/${project.id}/files/${messy1.id}/download`,
    )
  })

  it('includes proactive non-destructive file-space organization and direct download-link duty in managed AGENTS.md', () => {
    const rendered = renderCloudWorkspaceAgentsMd({
      projectId: 'prj_org_guide_1',
      projectTitle: '南网寻源项目',
    })
    expect(rendered).toContain('container_space_organize')
    expect(rendered).toContain('downloadLinks')
    expect(rendered).toContain('without ever deleting originals')
  })
})
