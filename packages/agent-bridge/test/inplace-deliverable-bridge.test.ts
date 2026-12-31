import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient } from '../src/client.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import { InMemoryContainerServer } from '../src/mock-server.ts'
import {
  sanitizeDeliverableFilename,
  sanitizeDeliverableRelativePath,
} from '../src/path-safety.ts'
import { createBridgeTools } from '../src/tools.ts'
import {
  BUILT_IN_CLOUD_SKILLS,
  renderCloudWorkspaceAgentsMd,
  renderCloudWorkspaceSkillMd,
} from '../src/watch.ts'

describe('PR #96 Bridge: Clean Versionless Deliverable Paths, Hostile Path Rejection & Ultra-Thin Mindset', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('sanitizeDeliverableRelativePath preserves clean subfolders and strictly rejects traversal, .ar-*, null bytes, control chars, and drive letters', () => {
    expect(sanitizeDeliverableRelativePath('正式送审正件/可行性研究报告.docx')).toEqual({
      remotePath: '正式送审正件/可行性研究报告.docx',
      filename: '可行性研究报告.docx',
    })
    expect(sanitizeDeliverableRelativePath('正式送审正件/', '报告.docx')).toEqual({
      remotePath: '正式送审正件/报告.docx',
      filename: '报告.docx',
    })
    expect(sanitizeDeliverableFilename('技术标方案.md')).toBe('技术标方案.md')

    for (const hostile of [
      '',
      '../escape.docx',
      'a/../b.docx',
      './report.docx',
      '.ar-sync-state.json',
      '正式送审正件/.ar-hidden.md',
      '正式送审正件/.AR-UPPER/doc.md',
      'C:\\Windows\\evil.docx',
      'C:evil.docx',
      '/etc/passwd',
      '\\unc\\share\\doc.docx',
      'bad\0null.docx',
      'line\nbreak.docx',
      `${'a'.repeat(260)}.docx`,
      'README.md',
      'readme.md',
      'deliverables/README.md',
      'DELIVERABLES/readme.md',
    ]) {
      expect(() => sanitizeDeliverableRelativePath(hostile), `should reject ${JSON.stringify(hostile)}`).toThrow()
    }

    for (const hostileName of ['', '..', '.', 'a/b.md', 'a\\b.md', '.ar-meta.json', 'C:x.md', 'x\0y.md', 'README.md', 'readme.md']) {
      expect(() => sanitizeDeliverableFilename(hostileName), `should reject filename ${JSON.stringify(hostileName)}`).toThrow()
    }
    // Non-root subfolder README remains permitted when explicitly requested
    expect(sanitizeDeliverableRelativePath('appendix/README.md')).toEqual({
      remotePath: 'appendix/README.md',
      filename: 'README.md',
    })
    expect(() => sanitizeDeliverableRelativePath('deliverables/', 'README.md')).toThrow()
    expect(() => sanitizeDeliverableRelativePath('deliverables', 'README.md')).toThrow()
  })

  it('sanitizeDeliverableRelativePath auto-joins bare directory paths with fallback filename while preserving explicit file paths and extensionless names', () => {
    expect(sanitizeDeliverableRelativePath('deliverables', '需求说明_V1.4.pptx')).toEqual({
      remotePath: 'deliverables/需求说明_V1.4.pptx',
      filename: '需求说明_V1.4.pptx',
    })
    expect(sanitizeDeliverableRelativePath('deliverables/', 'a.docx')).toEqual({
      remotePath: 'deliverables/a.docx',
      filename: 'a.docx',
    })
    expect(sanitizeDeliverableRelativePath('deliverables\\', 'b.pptx')).toEqual({
      remotePath: 'deliverables/b.pptx',
      filename: 'b.pptx',
    })
    expect(sanitizeDeliverableRelativePath('正式件', 'a.docx')).toEqual({
      remotePath: '正式件/a.docx',
      filename: 'a.docx',
    })
    expect(sanitizeDeliverableRelativePath('01.正式件', 'b.pptx')).toEqual({
      remotePath: '01.正式件/b.pptx',
      filename: 'b.pptx',
    })
    // Explicit full file path preserved untouched
    expect(sanitizeDeliverableRelativePath('deliverables/custom.docx', 'a.docx')).toEqual({
      remotePath: 'deliverables/custom.docx',
      filename: 'custom.docx',
    })
    // Extensionless intentional names preserved cleanly
    expect(sanitizeDeliverableRelativePath('LICENSE', 'LICENSE')).toEqual({
      remotePath: 'LICENSE',
      filename: 'LICENSE',
    })
    expect(sanitizeDeliverableRelativePath('docs/Makefile', 'Makefile')).toEqual({
      remotePath: 'docs/Makefile',
      filename: 'Makefile',
    })
    expect(sanitizeDeliverableRelativePath('docs/', 'Makefile')).toEqual({
      remotePath: 'docs/Makefile',
      filename: 'Makefile',
    })
  })

  it('container_publish_deliverables prevents fileId collision when relativePath is a bare directory across distinct files', async () => {
    const server = new InMemoryContainerServer({ bridgeToken: 'brg_dir_collision' })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-dir-collision-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const { project } = (await (
      await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'sub_dir_collision' },
        body: JSON.stringify({ title: 'Bare Dir Collision Guard' }),
      })
    ).json()) as { project: { id: string } }

    const client = new AgentBridgeClient({
      baseUrl,
      token: 'brg_dir_collision',
      agentId: 'agent-dir-collision',
    })
    const tools = createBridgeTools({
      client,
      heartbeats: new HeartbeatManager(client),
      workDir,
    })
    const publishTool = tools.find((t) => t.name === 'container_publish_deliverables')!

    const fileA = path.join(workDir, 'a.docx')
    const fileB = path.join(workDir, 'b.pptx')
    const fileLicense = path.join(workDir, 'LICENSE')
    await writeFile(fileA, 'DOCX-CONTENT-ALPHA', 'utf8')
    await writeFile(fileB, 'PPTX-CONTENT-BETA', 'utf8')
    await writeFile(fileLicense, 'MIT-LICENSE-TEXT', 'utf8')

    // Case 1: bare "deliverables" + "deliverables/" + "正式件" + explicit full path + extensionless name
    const res = (await publishTool.execute({
      projectId: project.id,
      version: 'v1.4',
      title: '正式件汇总 v1.4',
      summary: '防止目录路径覆盖',
      files: [
        { localPath: fileA, relativePath: 'deliverables' },
        { localPath: fileB, relativePath: 'deliverables' },
        { localPath: fileA, relativePath: 'deliverables/' },
        { localPath: fileB, relativePath: '正式件' },
        { localPath: fileA, relativePath: '正式件' },
        { localPath: fileA, relativePath: 'deliverables/custom.docx' },
        { localPath: fileLicense, relativePath: 'LICENSE' },
      ],
    })) as { deliverables: Array<{ fileId: string; filename: string; path: string }> }

    expect(res.deliverables.map((d) => d.path)).toEqual([
      'deliverables/a.docx',
      'deliverables/b.pptx',
      'deliverables/a.docx',
      '正式件/b.pptx',
      '正式件/a.docx',
      'deliverables/custom.docx',
      'LICENSE',
    ])
    // deliverables/a.docx & deliverables/b.pptx MUST have distinct fileIds (zero overwrite!)
    expect(res.deliverables[0]!.fileId).not.toBe(res.deliverables[1]!.fileId)
    // deliverables/ + a.docx resolves to same normalized path as deliverables + a.docx
    expect(res.deliverables[2]!.fileId).toBe(res.deliverables[0]!.fileId)
    // 正式件/b.pptx & 正式件/a.docx MUST have distinct fileIds
    expect(res.deliverables[3]!.fileId).not.toBe(res.deliverables[4]!.fileId)
    // explicit full path preserved untouched with its own fileId
    expect(res.deliverables[5]!.path).toBe('deliverables/custom.docx')
    expect(res.deliverables[5]!.fileId).not.toBe(res.deliverables[0]!.fileId)
    // extensionless LICENSE preserved cleanly
    expect(res.deliverables[6]!.path).toBe('LICENSE')
    expect(res.deliverables[6]!.filename).toBe('LICENSE')

    // Verify stored bytes of BOTH deliverables/a.docx and deliverables/b.pptx are intact (zero overwrite)
    const dlA = await client.downloadFile(project.id, res.deliverables[0]!.fileId)
    const dlB = await client.downloadFile(project.id, res.deliverables[1]!.fileId)
    expect(Buffer.from(dlA.bytes).toString('utf8')).toBe('DOCX-CONTENT-ALPHA')
    expect(Buffer.from(dlB.bytes).toString('utf8')).toBe('PPTX-CONTENT-BETA')

    // Direct non-bridge HTTP upload to mock-server with bare directory path also normalizes cleanly
    const rawUp1 = await fetch(`${baseUrl}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer brg_dir_collision',
        'X-Sandbox-Area': 'deliverables',
        'X-Sandbox-Path': 'raw-dir',
        'X-Sandbox-Filename': 'one.docx',
      },
      body: Buffer.from('RAW-ONE', 'utf8'),
    })
    const rawUp2 = await fetch(`${baseUrl}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer brg_dir_collision',
        'X-Sandbox-Area': 'deliverables',
        'X-Sandbox-Path': 'raw-dir',
        'X-Sandbox-Filename': 'two.pptx',
      },
      body: Buffer.from('RAW-TWO', 'utf8'),
    })
    expect(rawUp1.status).toBe(201)
    expect(rawUp2.status).toBe(201)
    const rawJson1 = (await rawUp1.json()) as { file: { id: string; path: string } }
    const rawJson2 = (await rawUp2.json()) as { file: { id: string; path: string } }
    expect(rawJson1.file.path).toBe('raw-dir/one.docx')
    expect(rawJson2.file.path).toBe('raw-dir/two.pptx')
    expect(rawJson1.file.id).not.toBe(rawJson2.file.id)
  })

  it('container_publish_deliverables publishes at clean versionless root/subfolder paths, iterates in place in mock-server, and preserves fileId backward compatibility', async () => {
    const server = new InMemoryContainerServer({ bridgeToken: 'brg_pr96_mock' })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-pr96-bridge-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const { project } = (await (
      await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'sub_pr96_bridge' },
        body: JSON.stringify({ title: 'Bridge Clean Paths Project' }),
      })
    ).json()) as { project: { id: string } }

    const client = new AgentBridgeClient({
      baseUrl,
      token: 'brg_pr96_mock',
      agentId: 'agent-pr96-bridge',
    })
    const tools = createBridgeTools({
      client,
      heartbeats: new HeartbeatManager(client),
      workDir,
    })
    const publishTool = tools.find((t) => t.name === 'container_publish_deliverables')!

    const localFile = path.join(workDir, '可行性研究报告.docx')
    await writeFile(localFile, 'DOCX-V1-BYTES', 'utf8')

    // v1.0 at clean root + v1.0 in explicit clean subfolder
    const p1 = (await publishTool.execute({
      projectId: project.id,
      version: 'v1.0',
      title: '初稿 v1.0',
      summary: '初稿',
      files: [
        { localPath: localFile },
        { localPath: localFile, relativePath: '正式送审正件/可行性研究报告.docx' },
      ],
    })) as { deliverables: Array<{ fileId: string; path: string }> }
    expect(p1.deliverables[0]!.path).toBe('可行性研究报告.docx')
    expect(p1.deliverables[1]!.path).toBe('正式送审正件/可行性研究报告.docx')

    // v3.1 updates SAME fileIds in place without creating v3.1/ folders
    await writeFile(localFile, 'DOCX-V31-UPDATED', 'utf8')
    const p2 = (await publishTool.execute({
      projectId: project.id,
      version: 'v3.1',
      title: '定稿 v3.1',
      summary: '修订',
      files: [
        { localPath: localFile },
        { fileId: p1.deliverables[1]!.fileId, role: 'formal' },
      ],
    })) as { deliverables: Array<{ fileId: string; path: string }> }
    expect(p2.deliverables[0]!.fileId).toBe(p1.deliverables[0]!.fileId)
    expect(p2.deliverables[0]!.path).toBe('可行性研究报告.docx')
    expect(p2.deliverables[1]!.fileId).toBe(p1.deliverables[1]!.fileId)

    // Verify sandbox manifest has ZERO v1.0/ or v3.1/ folders
    const sb = await client.getSandbox(project.id)
    expect(sb.files).toHaveLength(2)
    expect(sb.files.map((f) => f.path).sort()).toEqual([
      '可行性研究报告.docx',
      '正式送审正件/可行性研究报告.docx',
    ])
    const rootFile = sb.files.find((f) => f.path === '可行性研究报告.docx')!
    expect(rootFile.version).toBe('v3.1')
    expect(rootFile.versionNum).toBe(2)

    // Hostile relativePath & pinned README.md are rejected BEFORE uploading
    for (const badPath of ['../.ar-secret/evil.docx', 'README.md', 'deliverables/README.md']) {
      await expect(
        publishTool.execute({
          projectId: project.id,
          version: 'v4.0',
          title: 'Bad',
          summary: 'Bad',
          files: [{ localPath: localFile, relativePath: badPath }],
        }),
      ).rejects.toThrow(/traversal|Reserved|Unsafe|Pinned project brief/i)
    }

    // Mock server rejects overwriting existing README.md and rejects deliverables/README.md unconditionally
    const readmeInit = await fetch(`${baseUrl}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer brg_pr96_mock',
        'X-Sandbox-Area': 'deliverables',
        'X-Sandbox-Path': 'README.md',
        'X-Sandbox-Filename': 'README.md',
      },
      body: Buffer.from('# Initial Brief', 'utf8'),
    })
    expect(readmeInit.status).toBe(201)
    const readmeOverwrite = await fetch(`${baseUrl}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer brg_pr96_mock',
        'X-Sandbox-Area': 'deliverables',
        'X-Sandbox-Path': 'README.md',
        'X-Sandbox-Filename': 'README.md',
      },
      body: Buffer.from('# Hijacked', 'utf8'),
    })
    expect(readmeOverwrite.status).toBe(400)
    const readmePrefixed = await fetch(`${baseUrl}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer brg_pr96_mock',
        'X-Sandbox-Area': 'deliverables',
        'X-Sandbox-Path': 'deliverables/README.md',
        'X-Sandbox-Filename': 'README.md',
      },
      body: Buffer.from('# Prefixed Hijack', 'utf8'),
    })
    expect(readmePrefixed.status).toBe(400)
  })

  it('plumbs versionMode (draft | release) across uploadFile, container_space_write, container_space_patch, and container_publish_deliverables', async () => {
    const server = new InMemoryContainerServer({ bridgeToken: 'brg_ver_mode_mock' })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-ver-mode-bridge-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const { project } = (await (
      await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'sub_ver_mode' },
        body: JSON.stringify({ title: 'Draft vs Release Bridge Plumbing' }),
      })
    ).json()) as { project: { id: string } }

    const client = new AgentBridgeClient({
      baseUrl,
      token: 'brg_ver_mode_mock',
      agentId: 'agent-ver-mode',
    })
    const tools = createBridgeTools({
      client,
      heartbeats: new HeartbeatManager(client),
      workDir,
    })
    const writeTool = tools.find((t) => t.name === 'container_space_write')!
    const patchTool = tools.find((t) => t.name === 'container_space_patch')!
    const publishTool = tools.find((t) => t.name === 'container_publish_deliverables')!

    // MCP tool descriptions and JSON schemas expose versionMode clearly
    expect(writeTool.description).toContain('versionMode')
    expect(patchTool.description).toContain('versionMode')
    const writeProps = (writeTool.jsonSchema as { properties?: Record<string, unknown> }).properties ?? {}
    const patchProps = (patchTool.jsonSchema as { properties?: Record<string, unknown> }).properties ?? {}
    const publishProps = (publishTool.jsonSchema as { properties?: Record<string, unknown> }).properties ?? {}
    expect(writeProps.versionMode).toBeDefined()
    expect(patchProps.versionMode).toBeDefined()
    expect(publishProps.versionMode).toBeDefined()

    // Draft upload #1 -> v1-draft (process), draft upload #2 -> stays v1-draft (versionNum=1, 0 file_updated)
    const d1 = await client.uploadFile(project.id, {
      area: 'deliverables',
      path: '方案.docx',
      filename: '方案.docx',
      versionMode: 'draft',
      data: Buffer.from('DRAFT-1', 'utf8'),
    })
    expect(d1.file.version).toBe('v1-draft')
    expect(d1.file.versionNum).toBe(1)
    expect(d1.file.lifecycleBucket).toBe('process')

    const d2 = await client.uploadFile(project.id, {
      area: 'deliverables',
      path: '方案.docx',
      filename: '方案.docx',
      versionMode: 'draft',
      data: Buffer.from('DRAFT-2', 'utf8'),
    })
    expect(d2.file.id).toBe(d1.file.id)
    expect(d2.file.version).toBe('v1-draft')
    expect(d2.file.versionNum).toBe(1)

    const evtsBefore = await client.getEvents(project.id, { afterSeq: 0, limit: 50 })
    expect(evtsBefore.events.filter((e) => e.payload.kind === 'file_updated')).toHaveLength(0)

    // container_publish_deliverables defaults to versionMode: 'release' and promotes draft cleanly to v1.0
    const localDocx = path.join(workDir, '方案.docx')
    await writeFile(localDocx, 'OFFICIAL-V1', 'utf8')
    const pub = (await publishTool.execute({
      projectId: project.id,
      version: 'v1.0',
      title: '正式发布 v1.0',
      summary: '定稿交付',
      files: [{ localPath: localDocx }],
    })) as { deliverables: Array<{ fileId: string; versionNum?: number }> }
    expect(pub.deliverables[0]!.fileId).toBe(d1.file.id)
    expect(pub.deliverables[0]!.versionNum).toBe(1)

    const sb = await client.getSandbox(project.id)
    const released = sb.files.find((f) => f.id === d1.file.id)!
    expect(released.version).toBe('v1.0')
    expect(released.versionNum).toBe(1)
    expect(released.lifecycleBucket).toBe('output')
  })

  it('embeds concise in-place deliverable & formal-vs-prep separation mindset in AGENTS.md and design-before-drafting SKILL.md', async () => {
    const agentsMd = renderCloudWorkspaceAgentsMd({
      projectId: 'prj_pr96_mindset',
      projectTitle: 'Mindset Check',
    })
    expect(agentsMd).toContain('clean versionless paths')
    expect(agentsMd).toContain('never `v1/`/`v2/` folders')

    const designSkill = BUILT_IN_CLOUD_SKILLS.find((s) => s.name === 'design-before-drafting')!
    const renderedSkill = renderCloudWorkspaceSkillMd(designSkill)
    const lineCount = renderedSkill.trimEnd().split(/\r?\n/).length
    expect(lineCount).toBeGreaterThanOrEqual(25)
    expect(lineCount).toBeLessThanOrEqual(44)
    expect(renderedSkill).toContain('clean versionless paths')
    expect(renderedSkill).toContain('speaker scripts')
    expect(await readFile(path.resolve(import.meta.dirname, '..', 'src', 'tools.ts'), 'utf8')).not.toContain(
      'const remotePath = `${safeVersion}/${filename}`',
    )
  })
})
