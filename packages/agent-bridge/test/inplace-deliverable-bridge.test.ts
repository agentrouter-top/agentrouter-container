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

  it('embeds concise in-place deliverable & formal-vs-prep separation mindset in AGENTS.md and design-before-drafting SKILL.md', async () => {
    const agentsMd = renderCloudWorkspaceAgentsMd({
      projectId: 'prj_pr96_mindset',
      projectTitle: 'Mindset Check',
    })
    expect(agentsMd).toContain('In-Place Versionless Deliverables')
    expect(agentsMd).toContain('never create `v1/`/`v2/`/`v3.x/` folders')
    expect(agentsMd).toContain('speaker scripts')

    const designSkill = BUILT_IN_CLOUD_SKILLS.find((s) => s.name === 'design-before-drafting')!
    const renderedSkill = renderCloudWorkspaceSkillMd(designSkill)
    const lineCount = renderedSkill.trimEnd().split(/\r?\n/).length
    expect(lineCount).toBeGreaterThanOrEqual(25)
    expect(lineCount).toBeLessThanOrEqual(44)
    expect(renderedSkill).toContain('clean versionless paths')
    expect(renderedSkill).toContain('speaker notes')
    expect(await readFile(path.resolve(import.meta.dirname, '..', 'src', 'tools.ts'), 'utf8')).not.toContain(
      'const remotePath = `${safeVersion}/${filename}`',
    )
  })
})
