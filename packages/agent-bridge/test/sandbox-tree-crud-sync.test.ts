import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BID_DELIVERY_RECIPE_V1,
  type BridgeExternalRefFileDescriptor,
  type BridgeProjectSpacesResponse,
  type Project,
  type SandboxFileDescriptor,
  type SandboxManifestResponse,
} from '@agentrouter-top/container-protocol'
import { AgentBridgeClient, BridgeHttpError } from '../src/client.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import { McpStdioServer } from '../src/mcp-server.ts'
import { syncProjectSandbox } from '../src/sandbox.ts'
import { createBridgeTools } from '../src/tools.ts'
import { AgentWatchDaemon, appendWorkspaceSpaceMapSection, type WatchConfig } from '../src/watch.ts'

const NOW = '2026-12-26T14:00:00.000Z'
const sha256Hex = (data: Buffer | Uint8Array | string): string =>
  createHash('sha256').update(data).digest('hex')

function makeProject(id: string, title = 'Tree CRUD Sync Test'): Project {
  return {
    id,
    containerId: 'bid-delivery-v1',
    subject: 'sub_tree_sync_1',
    title,
    kind: 'space',
    status: 'in_progress',
    workflowMode: 'direct',
    paymentStatus: 'waived',
    uploadUnlocked: true,
    studioStatus: null,
    usageSummary: null,
    currentStageId: null,
    intakeData: {},
    mountedVaultProfileId: null,
    claimedBy: 'agent-tree-sync',
    leaseExpiresAt: null,
    activeHoldId: null,
    lastEventSeq: 1,
    createdAt: NOW,
    updatedAt: NOW,
  }
}

function makeFile(
  projectId: string,
  id: string,
  area: 'inputs' | 'working' | 'deliverables',
  relPath: string,
  content: Buffer,
  extra?: { lifecycleBucket?: 'input' | 'process' | 'output' | 'final' | null; versionNum?: number },
): SandboxFileDescriptor {
  const filename = path.posix.basename(relPath)
  return {
    id,
    projectId,
    subject: 'sub_tree_sync_1',
    area,
    lifecycleBucket: extra?.lifecycleBucket,
    path: relPath,
    filename,
    mimeType: 'text/markdown; charset=utf-8',
    bytes: content.byteLength,
    sha256: sha256Hex(content),
    version: extra?.versionNum ? `v${extra.versionNum}` : undefined,
    versionNum: extra?.versionNum,
    uploadedBy: 'customer',
    createdAt: NOW,
    downloadPath: `/api/bridge/v1/projects/${projectId}/sandbox/files/${id}/content`,
  }
}

function makeRef(
  projectId: string,
  refId: string,
  sourceKind: 'personal_space' | 'project',
  sourceFileId: string,
  mountName: string,
  mountRelPath: string,
  mimeType: string,
  content: Buffer,
  sourceProjectId: string | null = null,
): BridgeExternalRefFileDescriptor {
  return {
    refId,
    sourceKind,
    sourceProjectId,
    sourceFileId,
    mountName,
    mountRelPath,
    filename: path.posix.basename(mountRelPath),
    mimeType,
    bytes: content.byteLength,
    sha256: sha256Hex(content),
    readOnly: true,
    downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/external-refs/${encodeURIComponent(refId)}/files/${encodeURIComponent(sourceFileId)}/content`,
  }
}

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
    callTool,
    callToolRaw,
    close: async () => {
      input.end()
      await runPromise
    },
  }
}

describe('Worker B: legacy_sync Tree CRUD Sync + cloud_mcp External-Ref Read-Only Support', () => {
  const cleanups: Array<() => Promise<void>> = []
  const savedEnv = new Map<string, string | undefined>()

  const makeTempDir = async (prefix: string) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    return dir
  }

  const setTempEnv = (key: string, value: string | undefined) => {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }

  afterEach(async () => {
    for (const [key, prev] of savedEnv.entries()) {
      if (prev === undefined) delete process.env[key]
      else process.env[key] = prev
    }
    savedEnv.clear()
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  it('legacy_sync: prunes soft-deleted files + empty parent dirs, guards containment, and avoids clobbering re-uploaded same-path files', async () => {
    const projectId = 'prj_prune_01'
    const workDir = await makeTempDir('ar-tree-prune-')
    const outsideSentinel = path.join(workDir, 'do-not-delete.txt')
    await writeFile(outsideSentinel, 'KEEP-OUTSIDE', 'utf8')

    const cOld = Buffer.from('# Old Spec\nTo be soft-deleted', 'utf8')
    const cKeepV1 = Buffer.from('# Keep V1', 'utf8')
    const cKeepNew = Buffer.from('# Brand New File At Same Path', 'utf8')
    const cDeliv = Buffer.from('# Stale Deliverable', 'utf8')

    let currentFiles: SandboxFileDescriptor[] = [
      makeFile(projectId, 'sf_old_spec', 'inputs', 'rfp/nested/deep/old-spec.md', cOld),
      makeFile(projectId, 'sf_keep_1', 'inputs', 'rfp/keep.md', cKeepV1),
      makeFile(projectId, 'sf_deliv_1', 'deliverables', 'v1/stale-draft.md', cDeliv),
    ]
    const blobs = new Map<string, Buffer>([
      ['sf_old_spec', cOld],
      ['sf_keep_1', cKeepV1],
      ['sf_keep_new', cKeepNew],
      ['sf_deliv_1', cDeliv],
    ])

    const mockClient = {
      getSandbox: async (): Promise<SandboxManifestResponse> => ({
        project: makeProject(projectId),
        files: currentFiles,
        vault: null,
        externalRefs: [],
      }),
      getProjectSpaces: async (): Promise<BridgeProjectSpacesResponse> => ({
        projectId,
        ownerSubject: 'sub_tree_sync_1',
        sharedStudio: [],
        sharedCustomer: [],
        projectFiles: currentFiles,
        externalRefs: [],
      }),
      downloadFile: async (_pid: string, fileId: string) => {
        const buf = blobs.get(fileId)!
        return { bytes: new Uint8Array(buf), sha256: sha256Hex(buf), contentType: 'text/markdown' }
      },
    } as unknown as AgentBridgeClient

    const sync1 = await syncProjectSandbox(mockClient, projectId, workDir)
    expect(sync1.downloaded).toHaveLength(3)
    expect(sync1.prunedFiles).toEqual([])

    const oldSpecLocal = path.join(sync1.sandboxDir, 'inputs', 'rfp', 'nested', 'deep', 'old-spec.md')
    const keepLocal = path.join(sync1.sandboxDir, 'inputs', 'rfp', 'keep.md')
    const delivLocal = path.join(sync1.sandboxDir, 'deliverables', 'v1', 'stale-draft.md')
    expect(await readFile(oldSpecLocal, 'utf8')).toBe(cOld.toString('utf8'))

    // Inject out-of-sandbox tampered path into `.ar-sync-state.json` to verify containment guard
    const statePath = path.join(sync1.sandboxDir, '.ar-sync-state.json')
    const rawState = JSON.parse(await readFile(statePath, 'utf8')) as { files: Record<string, unknown> }
    rawState.files.sf_tampered_escape = {
      fileId: 'sf_tampered_escape',
      area: 'inputs',
      remotePath: 'escape.txt',
      localPath: outsideSentinel,
      sha256: sha256Hex('x'),
      bytes: 1,
    }
    await writeFile(statePath, JSON.stringify(rawState, null, 2), 'utf8')

    // Soft-delete sf_old_spec & sf_deliv_1, and replace sf_keep_1 with new fileId at identical path
    currentFiles = [makeFile(projectId, 'sf_keep_new', 'inputs', 'rfp/keep.md', cKeepNew)]

    const sync2 = await syncProjectSandbox(mockClient, projectId, workDir)
    expect(sync2.downloaded.map((f) => f.fileId)).toEqual(['sf_keep_new'])
    expect(sync2.prunedFiles?.map((f) => f.fileId).sort()).toEqual([
      'sf_deliv_1',
      'sf_keep_1',
      'sf_old_spec',
      'sf_tampered_escape',
    ])

    await expect(stat(oldSpecLocal)).rejects.toThrow()
    await expect(stat(path.join(sync1.sandboxDir, 'inputs', 'rfp', 'nested'))).rejects.toThrow()
    await expect(stat(delivLocal)).rejects.toThrow()
    await expect(stat(path.join(sync1.sandboxDir, 'deliverables', 'v1'))).rejects.toThrow()
    expect((await stat(path.join(sync1.sandboxDir, 'inputs'))).isDirectory()).toBe(true)
    expect((await stat(path.join(sync1.sandboxDir, 'deliverables'))).isDirectory()).toBe(true)
    expect(await readFile(keepLocal, 'utf8')).toBe(cKeepNew.toString('utf8'))
    expect(await readFile(outsideSentinel, 'utf8')).toBe('KEEP-OUTSIDE')

    const persisted = JSON.parse(await readFile(statePath, 'utf8')) as { files: Record<string, unknown> }
    expect(Object.keys(persisted.files)).toEqual(['sf_keep_new'])
  })

  it('legacy_sync: executes zero-download local rename/move (cross-area + swap safety), missing-local fallback, and atomic in-place replace', async () => {
    const projectId = 'prj_move_replace_01'
    const workDir = await makeTempDir('ar-tree-move-')

    const cSpec = Buffer.from('# Master Spec\nUnchanged content bytes', 'utf8')
    const cSpecV2 = Buffer.from('# Master Spec v2\nAtomically replaced bytes!', 'utf8')
    const cAlpha = Buffer.from('ALPHA-CONTENT-111', 'utf8')
    const cBeta = Buffer.from('BETA-CONTENT-222', 'utf8')

    let currentFiles: SandboxFileDescriptor[] = [
      makeFile(projectId, 'sf_spec', 'inputs', 'raw/legacy/spec.md', cSpec, { lifecycleBucket: 'input', versionNum: 1 }),
      makeFile(projectId, 'sf_alpha', 'inputs', 'swap/a.txt', cAlpha),
      makeFile(projectId, 'sf_beta', 'inputs', 'swap/b.txt', cBeta),
    ]
    const blobs = new Map<string, Buffer>([
      ['sf_spec', cSpec],
      ['sf_alpha', cAlpha],
      ['sf_beta', cBeta],
    ])

    let downloadCalls = 0
    const mockClient = {
      getSandbox: async (): Promise<SandboxManifestResponse> => ({
        project: makeProject(projectId),
        files: currentFiles,
        vault: null,
        externalRefs: [],
      }),
      getProjectSpaces: async (): Promise<BridgeProjectSpacesResponse> => ({
        projectId,
        ownerSubject: 'sub_tree_sync_1',
        sharedStudio: [],
        sharedCustomer: [],
        projectFiles: currentFiles,
        externalRefs: [],
      }),
      downloadFile: async (_pid: string, fileId: string) => {
        downloadCalls += 1
        const buf = blobs.get(fileId)!
        return { bytes: new Uint8Array(buf), sha256: sha256Hex(buf), contentType: 'text/markdown' }
      },
    } as unknown as AgentBridgeClient

    const sync1 = await syncProjectSandbox(mockClient, projectId, workDir)
    expect(downloadCalls).toBe(3)

    // Cross-area move + swap a.txt <-> b.txt with identical SHA-256 -> 0 downloadFile calls
    currentFiles = [
      makeFile(projectId, 'sf_spec', 'deliverables', 'final/spec-final.md', cSpec, { lifecycleBucket: 'final', versionNum: 1 }),
      makeFile(projectId, 'sf_alpha', 'inputs', 'swap/b.txt', cAlpha),
      makeFile(projectId, 'sf_beta', 'inputs', 'swap/a.txt', cBeta),
    ]
    downloadCalls = 0
    const sync2 = await syncProjectSandbox(mockClient, projectId, workDir)
    expect(downloadCalls).toBe(0)
    expect(sync2.downloaded).toHaveLength(0)
    expect(sync2.moved?.map((f) => f.fileId).sort()).toEqual(['sf_alpha', 'sf_beta', 'sf_spec'])
    expect(sync2.skipped).toHaveLength(3)

    const newSpecPath = path.join(sync1.sandboxDir, 'deliverables', 'final', 'spec-final.md')
    await expect(stat(path.join(sync1.sandboxDir, 'inputs', 'raw', 'legacy', 'spec.md'))).rejects.toThrow()
    await expect(stat(path.join(sync1.sandboxDir, 'inputs', 'raw'))).rejects.toThrow()
    expect(await readFile(newSpecPath, 'utf8')).toBe(cSpec.toString('utf8'))
    expect(await readFile(path.join(sync1.sandboxDir, 'inputs', 'swap', 'b.txt'), 'utf8')).toBe('ALPHA-CONTENT-111')
    expect(await readFile(path.join(sync1.sandboxDir, 'inputs', 'swap', 'a.txt'), 'utf8')).toBe('BETA-CONTENT-222')

    // Missing local copy during move falls back to atomic download cleanly
    await rm(path.join(sync1.sandboxDir, 'inputs', 'swap', 'a.txt'))
    currentFiles = [
      currentFiles[0]!,
      currentFiles[1]!,
      makeFile(projectId, 'sf_beta', 'inputs', 'swap/a-restored.txt', cBeta),
    ]
    downloadCalls = 0
    const sync2b = await syncProjectSandbox(mockClient, projectId, workDir)
    expect(downloadCalls).toBe(1)
    expect(sync2b.downloaded.map((f) => f.fileId)).toEqual(['sf_beta'])
    expect(await readFile(path.join(sync1.sandboxDir, 'inputs', 'swap', 'a-restored.txt'), 'utf8')).toBe('BETA-CONTENT-222')

    // Atomic in-place replace (same fileId, new sha256, versionNum 1 -> 2)
    blobs.set('sf_spec', cSpecV2)
    currentFiles = [
      makeFile(projectId, 'sf_spec', 'deliverables', 'final/spec-final.md', cSpecV2, { lifecycleBucket: 'final', versionNum: 2 }),
      currentFiles[1]!,
      currentFiles[2]!,
    ]
    downloadCalls = 0
    const sync3 = await syncProjectSandbox(mockClient, projectId, workDir)
    expect(downloadCalls).toBe(1)
    expect(sync3.downloaded.map((f) => f.fileId)).toEqual(['sf_spec'])
    expect(sync3.downloaded[0]?.versionNum).toBe(2)
    expect(await readFile(newSpecPath, 'utf8')).toBe(cSpecV2.toString('utf8'))

    const persisted = JSON.parse(
      await readFile(path.join(sync1.sandboxDir, '.ar-sync-state.json'), 'utf8'),
    ) as { files: Record<string, { sha256: string; versionNum?: number }> }
    expect(persisted.files.sf_spec?.sha256).toBe(sha256Hex(cSpecV2))
    expect(persisted.files.sf_spec?.versionNum).toBe(2)
  })

  it('legacy_sync: mirrors read-only externalRefs into external/<safeRefId>/<mountRelPath>, skips unchanged SHA-256, local-moves, overwrites updates, and prunes cleanly on unmount', async () => {
    const projectId = 'prj_ext_mirror_01'
    const workDir = await makeTempDir('ar-tree-ext-')
    const certV1 = Buffer.from('ISO27001-CERT-V1-BYTES', 'utf8')
    const certV2 = Buffer.from('ISO27001-CERT-V2-UPDATED-BYTES', 'utf8')
    const archDoc = Buffer.from('# Reference Architecture Baseline', 'utf8')

    let currentRefs: BridgeExternalRefFileDescriptor[] = [
      makeRef(projectId, 'xref_pers_01', 'personal_space', 'spf_cert_1', 'ISO27001.pdf', 'ISO27001.pdf', 'application/pdf', certV1),
      makeRef(projectId, 'xref_proj_02', 'project', 'sf_arch_1', '标杆架构基线', 'nested/arch/baseline.md', 'text/markdown; charset=utf-8', archDoc, 'prj_sibling_99'),
    ]
    const extBlobs = new Map<string, Buffer>([
      ['xref_pers_01:spf_cert_1', certV1],
      ['xref_proj_02:sf_arch_1', archDoc],
    ])

    let extDownloadCalls = 0
    const mockClient = {
      getSandbox: async (): Promise<SandboxManifestResponse> => ({
        project: makeProject(projectId),
        files: [],
        vault: null,
        externalRefs: currentRefs,
      }),
      getProjectSpaces: async (): Promise<BridgeProjectSpacesResponse> => ({
        projectId,
        ownerSubject: 'sub_tree_sync_1',
        sharedStudio: [],
        sharedCustomer: [],
        projectFiles: [],
        externalRefs: currentRefs,
      }),
      downloadExternalRefFile: async (_pid: string, refId: string, fileId: string) => {
        extDownloadCalls += 1
        const buf = extBlobs.get(`${refId}:${fileId}`)!
        return { bytes: new Uint8Array(buf), sha256: sha256Hex(buf), contentType: 'application/octet-stream', readOnly: true as const }
      },
    } as unknown as AgentBridgeClient

    const sync1 = await syncProjectSandbox(mockClient, projectId, workDir)
    expect(extDownloadCalls).toBe(2)
    expect(sync1.externalDownloaded).toHaveLength(2)

    const certLocal = path.join(sync1.sandboxDir, 'external', 'xref_pers_01', 'ISO27001.pdf')
    const archLocal = path.join(sync1.sandboxDir, 'external', 'xref_proj_02', 'nested', 'arch', 'baseline.md')
    expect(await readFile(certLocal)).toEqual(certV1)
    expect(await readFile(archLocal)).toEqual(archDoc)
    if (process.platform !== 'win32') {
      expect((await stat(certLocal)).mode & 0o222).toBe(0)
      expect((await stat(archLocal)).mode & 0o222).toBe(0)
    }

    // Resync with unchanged SHA-256 -> 0 external downloads
    extDownloadCalls = 0
    const sync2 = await syncProjectSandbox(mockClient, projectId, workDir)
    expect(extDownloadCalls).toBe(0)
    expect(sync2.externalSkipped).toHaveLength(2)

    // Update cert bytes (overwrite read-only safely) + move arch mountRelPath (0 download!)
    extBlobs.set('xref_pers_01:spf_cert_1', certV2)
    currentRefs = [
      makeRef(projectId, 'xref_pers_01', 'personal_space', 'spf_cert_1', 'ISO27001.pdf', 'ISO27001.pdf', 'application/pdf', certV2),
      makeRef(projectId, 'xref_proj_02', 'project', 'sf_arch_1', '标杆架构基线', 'v2/baseline-moved.md', 'text/markdown; charset=utf-8', archDoc, 'prj_sibling_99'),
    ]
    extDownloadCalls = 0
    const sync3 = await syncProjectSandbox(mockClient, projectId, workDir)
    expect(extDownloadCalls).toBe(1)
    expect(sync3.externalDownloaded?.map((e) => e.sourceFileId)).toEqual(['spf_cert_1'])
    expect(sync3.externalMoved?.map((e) => e.sourceFileId)).toEqual(['sf_arch_1'])
    expect(await readFile(certLocal)).toEqual(certV2)
    const archMovedLocal = path.join(sync1.sandboxDir, 'external', 'xref_proj_02', 'v2', 'baseline-moved.md')
    expect(await readFile(archMovedLocal)).toEqual(archDoc)
    await expect(stat(archLocal)).rejects.toThrow()
    await expect(stat(path.join(sync1.sandboxDir, 'external', 'xref_proj_02', 'nested'))).rejects.toThrow()

    // Unmount all -> prunes files, empty subdirs, external/ dir, and state.externalFiles
    currentRefs = []
    const sync4 = await syncProjectSandbox(mockClient, projectId, workDir)
    expect(sync4.prunedExternalFiles).toHaveLength(2)
    expect(sync4.externalFiles).toHaveLength(0)
    await expect(stat(certLocal)).rejects.toThrow()
    await expect(stat(archMovedLocal)).rejects.toThrow()
    await expect(stat(path.join(sync1.sandboxDir, 'external'))).rejects.toThrow()
    const stateAfter = JSON.parse(await readFile(path.join(sync1.sandboxDir, '.ar-sync-state.json'), 'utf8')) as {
      externalFiles?: Record<string, unknown>
    }
    expect(stateAfter.externalFiles).toEqual({})
  })

  it('cloud_mcp: supports downloadExternalRefFile, container_space_list(external_ref), container_space_read, cross-project SHA-256 fetch_local dedup, and 403 readonly_external_ref errors', async () => {
    const workDir = await makeTempDir('ar-cloud-ext-work-')
    const cacheDir = await makeTempDir('ar-cloud-ext-cache-')
    const turnDir = await makeTempDir('ar-cloud-ext-turn-')
    setTempEnv('AR_TURN_TEMP_DIR', turnDir)

    const pdfBytes = Buffer.from('%PDF-1.4 SHARED-CERT-BINARY-DEDUP-2026', 'utf8')
    const mdText = '# 个人空间合规基线\n\n第1条：严禁修改外部引用源文件。'
    const mdBytes = Buffer.from(mdText, 'utf8')
    const projDoc = Buffer.from('# Current Project Draft', 'utf8')

    let extContentHttpHits = 0
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname

      const spacesMatch = pathname.match(/^\/api\/bridge\/v1\/projects\/([^/]+)\/spaces$/)
      if (req.method === 'GET' && spacesMatch) {
        const pid = decodeURIComponent(spacesMatch[1]!)
        const payload: BridgeProjectSpacesResponse = {
          projectId: pid,
          ownerSubject: 'sub_tree_sync_1',
          sharedStudio: [],
          sharedCustomer: [],
          projectFiles: [makeFile(pid, `sf_local_${pid}`, 'inputs', 'brief.md', projDoc)],
          externalRefs: [
            makeRef(pid, `xref_pdf_${pid}`, 'personal_space', 'spf_shared_pdf', '资质与合规库', 'certs/iso27001.pdf', 'application/pdf', pdfBytes),
            makeRef(pid, `xref_md_${pid}`, 'project', 'sf_ext_md', '标杆模板库', 'rules/compliance.md', 'text/markdown; charset=utf-8', mdBytes, 'prj_source_ref'),
          ],
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(payload))
        return
      }

      const extDlMatch = pathname.match(/^\/api\/bridge\/v1\/projects\/([^/]+)\/external-refs\/([^/]+)\/files\/([^/]+)\/content$/)
      if (req.method === 'GET' && extDlMatch) {
        extContentHttpHits += 1
        const fileId = decodeURIComponent(extDlMatch[3]!)
        const body = fileId === 'spf_shared_pdf' ? pdfBytes : mdBytes
        res.writeHead(200, {
          'Content-Type': fileId === 'spf_shared_pdf' ? 'application/pdf' : 'text/markdown; charset=utf-8',
          'X-Content-Sha256': sha256Hex(body),
          'X-External-Ref-ReadOnly': '1',
        })
        res.end(body)
        return
      }

      const readTextMatch = pathname.match(/^\/api\/bridge\/v1\/projects\/([^/]+)\/space\/files\/([^/]+)\/text$/)
      if (req.method === 'GET' && readTextMatch && decodeURIComponent(readTextMatch[2]!) === 'sf_ext_md') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          fileId: 'sf_ext_md',
          scope: 'external_ref',
          readOnly: true,
          area: null,
          path: 'external/标杆模板库/rules/compliance.md',
          filename: 'compliance.md',
          mimeType: 'text/markdown; charset=utf-8',
          bytes: mdBytes.byteLength,
          sha256: sha256Hex(mdBytes),
          totalLines: 3,
          startLine: 1,
          endLine: 3,
          truncated: false,
          content: mdText,
        }))
        return
      }

      if (
        (req.method === 'PATCH' && /^\/api\/bridge\/v1\/projects\/[^/]+\/space\/files\/sf_ext_md$/.test(pathname)) ||
        (req.method === 'PUT' && /^\/api\/bridge\/v1\/projects\/[^/]+\/space\/files$/.test(pathname)) ||
        (req.method === 'POST' && /^\/api\/bridge\/v1\/projects\/[^/]+\/space\/organize$/.test(pathname))
      ) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          error: { code: 'readonly_external_ref', message: '外部引用文件为只读挂载，禁止修改源文件' },
        }))
        return
      }

      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 'not_found', message: pathname } }))
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`

    const client = new AgentBridgeClient({ baseUrl, token: 'ar_brg_ext_test', agentId: 'agent-ext-mcp-1' })

    // 1. Direct client.downloadExternalRefFile + SHA-256 verification
    const directDl = await client.downloadExternalRefFile('prj_direct', 'xref_pdf_prj_direct', 'spf_shared_pdf', sha256Hex(pdfBytes))
    expect(directDl.readOnly).toBe(true)
    expect(Buffer.from(directDl.bytes)).toEqual(pdfBytes)
    await expect(
      client.downloadExternalRefFile('prj_direct', 'xref_pdf_prj_direct', 'spf_shared_pdf', '0'.repeat(64)),
    ).rejects.toThrow(/SHA-256 mismatch/)

    extContentHttpHits = 0
    const tools = createBridgeTools({
      client,
      heartbeats: new HeartbeatManager(client),
      workDir,
      fetchCacheDir: cacheDir,
      fetchCacheMaxBytes: 10 * 1024 * 1024,
    })
    const mcp = createMcpHarness(tools)
    cleanups.push(() => mcp.close())

    // 2. container_space_list (all, external_ref, summaryOnly)
    const listedAll = await mcp.callTool('container_space_list', { projectId: 'prj_a', scope: 'all' })
    expect((listedAll.projectFiles as unknown[]).length).toBe(1)
    expect((listedAll.externalRefs as Array<Record<string, unknown>>)[0]).toMatchObject({
      fileId: 'spf_shared_pdf',
      scope: 'external_ref',
      readOnly: true,
      refId: 'xref_pdf_prj_a',
      mountName: '资质与合规库',
      path: 'external/资质与合规库/certs/iso27001.pdf',
    })

    const listedOnlyExt = await mcp.callTool('container_space_list', { projectId: 'prj_a', scope: 'external_ref' })
    expect((listedOnlyExt.projectFiles as unknown[]).length).toBe(0)
    expect((listedOnlyExt.externalRefs as unknown[]).length).toBe(2)

    const summary = await mcp.callTool('container_space_list', { projectId: 'prj_a', summaryOnly: true })
    expect((summary.byArea as Record<string, { count: number }>).external_ref?.count).toBe(2)

    // 3. container_space_read reads external_ref text with readOnly: true
    expect(await mcp.callTool('container_space_read', { projectId: 'prj_a', fileId: 'sf_ext_md' })).toMatchObject({
      fileId: 'sf_ext_md',
      scope: 'external_ref',
      readOnly: true,
      content: mdText,
    })

    // 4. container_space_fetch_local deduplicates across 3 projects via SHA-256 FetchDiskCache
    const fetchA = await mcp.callTool('container_space_fetch_local', { projectId: 'prj_a', fileId: 'spf_shared_pdf', scope: 'external_ref' })
    expect(fetchA).toMatchObject({ fileId: 'spf_shared_pdf', scope: 'external_ref', readOnly: true, refId: 'xref_pdf_prj_a', cacheHit: false })
    expect(extContentHttpHits).toBe(1)
    expect(await readFile(fetchA.localPath as string)).toEqual(pdfBytes)

    const fetchB = await mcp.callTool('container_space_fetch_local', { projectId: 'prj_b', fileId: 'spf_shared_pdf' })
    expect(fetchB).toMatchObject({ fileId: 'spf_shared_pdf', scope: 'external_ref', readOnly: true, refId: 'xref_pdf_prj_b', cacheHit: true })
    expect(extContentHttpHits).toBe(1)

    const fetchC = await mcp.callTool('container_space_fetch_local', { projectId: 'prj_c', fileId: 'spf_shared_pdf', scope: 'external_ref' })
    expect(fetchC.cacheHit).toBe(true)
    expect(extContentHttpHits).toBe(1)

    // 5. 403 readonly_external_ref surfaced clearly on patch, write, and organize
    for (const [toolName, args] of [
      ['container_space_patch', { projectId: 'prj_a', fileId: 'sf_ext_md', edits: [{ target: '严禁修改', replacement: '允许' }] }],
      ['container_space_write', { projectId: 'prj_a', area: 'working', path: 'external/compliance.md', content: 'overwrite' }],
      ['container_space_organize', { projectId: 'prj_a', operations: [{ fileId: 'sf_ext_md', targetFolder: 'moved' }] }],
    ] as const) {
      const errRes = await mcp.callToolRaw(toolName, args as Record<string, unknown>)
      expect(errRes.isError).toBe(true)
      expect(errRes.text).toContain('readonly_external_ref')
      expect(errRes.text).toContain('只读挂载')
      expect(errRes.text).toContain('Read-only external reference')
    }

    const patchTool = tools.find((t) => t.name === 'container_space_patch')!
    await expect(
      patchTool.execute({ projectId: 'prj_a', fileId: 'sf_ext_md', edits: [{ target: 'a', replacement: 'b' }] }),
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof BridgeHttpError && e.status === 403 && e.code === 'readonly_external_ref',
    )
  })

  it('prompt visibility: appendWorkspaceSpaceMapSection adds 0 bytes when externalRefs is empty and renders concise read-only section via watch cloud_mcp', async () => {
    const baseInput = {
      downloaded: [],
      skipped: [{
        fileId: 'sf_in_1',
        area: 'inputs',
        remotePath: 'rfp.pdf',
        localPath: 'cloud://prj_1/inputs/rfp.pdf',
        sha256: sha256Hex('rfp'),
        bytes: 512,
      }],
      sharedStudioCount: 0,
      sharedCustomerCount: 0,
      sharedFiles: [],
      cloudMode: true,
    }

    const linesWithout: string[] = []
    appendWorkspaceSpaceMapSection(linesWithout, baseInput)
    const linesWithEmpty: string[] = []
    appendWorkspaceSpaceMapSection(linesWithEmpty, { ...baseInput, externalRefs: [], externalFiles: [] })
    expect(linesWithEmpty).toEqual(linesWithout)
    expect(linesWithEmpty.join('\n')).not.toContain('External Read-Only References')

    const linesWithRefs: string[] = []
    appendWorkspaceSpaceMapSection(linesWithRefs, {
      ...baseInput,
      externalRefs: [
        makeRef('prj_1', 'xref_1', 'personal_space', 'spf_iso_1', '企业资质库', 'iso9001.pdf', 'application/pdf', Buffer.from('PDF-1')),
        makeRef('prj_1', 'xref_2', 'project', 'sf_other_1', '历史中标方案', 'ch1/overview.md', 'text/markdown', Buffer.from('MD-1'), 'prj_other'),
      ],
    })
    const rendered = linesWithRefs.join('\n')
    expect(rendered).toContain('### External Read-Only References (外部引用 · 只读，禁止修改源文件)')
    expect(rendered).toContain('来源：个人空间，只读挂载，共 1 个文件')
    expect(rendered).toContain('fileId=`spf_iso_1`')
    expect(rendered).toContain('来源：其他工程，只读挂载，共 1 个文件')
    expect(rendered).toContain('fileId=`sf_other_1`')
    expect(rendered).toContain('readOnly=true')

    // End-to-end watch.ts prepareTurnWorkspace (`cloud_mcp`) forwards spaces.externalRefs into prompt
    const workDir = await makeTempDir('ar-watch-ext-prompt-')
    const project = makeProject('prj_watch_ext', 'Watch External Ref Prompt Test')
    const mockWatchClient = {
      getCatalog: async () => ({ protocolVersion: 'abp/1.0', catalog: { primitives: [] }, container: BID_DELIVERY_RECIPE_V1 }),
      getAgentProfile: async () => null,
      listProjects: async () => ({ projects: [project] }),
      claimProject: async () => ({ project, leaseTtlSeconds: 180, leaseExpiresAt: new Date(Date.now() + 180_000).toISOString() }),
      getEvents: async () => ({ projectId: project.id, events: [], lastSeq: 0, hasMore: false }),
      getHandoffContext: async () => null,
      getProjectSpaces: async (): Promise<BridgeProjectSpacesResponse> => ({
        projectId: project.id,
        ownerSubject: project.subject,
        sharedStudio: [],
        sharedCustomer: [],
        projectFiles: [],
        externalRefs: [
          makeRef(project.id, 'xref_watch_1', 'personal_space', 'spf_watch_cert', '公司资质合集', 'cert.pdf', 'application/pdf', Buffer.from('CERT')),
        ],
      }),
      listProjectPlatformThreads: async () => ({ threads: [] }),
      updateStudioStatus: async () => ({ project, studioStatus: { state: 'idle' } }),
      sendExecutorHeartbeat: async () => null,
      getTrafficStats: () => ({ bytesIn: 0, bytesOut: 0, byProject: {} }),
    } as unknown as AgentBridgeClient

    let capturedPrompt = ''
    const config: WatchConfig = {
      url: 'http://127.0.0.1:1',
      token: 'ar_brg_watch_ext',
      agentId: 'agent-watch-ext',
      workDir,
      runner: 'custom',
      mode: 'single',
      workspaceMode: 'cloud_mcp',
      pollIntervalMs: 1000,
      leaseTtlSeconds: 180,
      once: true,
      maxConcurrentRuns: 1,
      runTimeoutMs: 30_000,
      agySkipPermissions: true,
      agyNoServer: true,
      smartStartupSeed: false,
      logFile: '',
    }
    const daemon = new AgentWatchDaemon({
      config,
      client: mockWatchClient,
      logToStdout: false,
      runnerExecutor: async (req) => {
        capturedPrompt = req.promptText
        return { exitCode: 0, conversationId: 'conv-watch-ext-1', durationMs: 10 }
      },
    })
    cleanups.push(() => daemon.stop())

    const poll = await daemon.pollOnce({ waitForRuns: true })
    expect(poll.triggered).toEqual([project.id])
    expect(capturedPrompt).toContain('### External Read-Only References (外部引用 · 只读，禁止修改源文件)')
    expect(capturedPrompt).toContain('external/公司资质合集/cert.pdf')
    expect(capturedPrompt).toContain('fileId=`spf_watch_cert`')
  })

  it('security: refuses symlink / Windows junction escape on BOTH prune and atomic write inside syncProjectSandbox', async () => {
    const tmpBase = await mkdtemp(path.join(os.tmpdir(), 'ar-tree-symlink-sec-'))
    const workDir = path.join(tmpBase, 'work')
    const outsideDir = path.join(tmpBase, 'outside')
    await mkdir(workDir, { recursive: true })
    await mkdir(outsideDir, { recursive: true })
    cleanups.push(() => rm(tmpBase, { recursive: true, force: true }))

    const victimPath = path.join(outsideDir, 'victim.txt')
    await writeFile(victimPath, 'MUST_SURVIVE', 'utf8')

    const project = makeProject('prj_symlink_sec')
    const projectDir = path.join(workDir, project.id)
    const inputsDir = path.join(projectDir, 'inputs')
    await mkdir(inputsDir, { recursive: true })

    const evilLink = path.join(inputsDir, 'evil-link')
    await symlink(outsideDir, evilLink, process.platform === 'win32' ? 'junction' : 'dir')

    // 1) Poisoned .ar-sync-state.json entry pointing through evil-link -> prune MUST NOT delete outside victim
    await writeFile(
      path.join(projectDir, '.ar-sync-state.json'),
      JSON.stringify({
        projectId: project.id,
        lastEventSeq: 1,
        lastSyncedAt: NOW,
        files: {
          fil_poison: {
            fileId: 'fil_poison',
            area: 'inputs',
            remotePath: 'evil-link/victim.txt',
            localPath: path.join(evilLink, 'victim.txt'),
            sha256: sha256Hex('MUST_SURVIVE'),
            bytes: 12,
          },
        },
        sharedFiles: {},
        externalFiles: {},
      }),
      'utf8',
    )

    let remoteFiles: SandboxFileDescriptor[] = []
    const payload = Buffer.from('PWNED_CONTENT', 'utf8')
    const mockClient = {
      getSandbox: async (): Promise<SandboxManifestResponse> => ({
        project,
        files: remoteFiles,
        vault: null,
        externalRefs: [],
      }),
      getProjectSpaces: async (): Promise<BridgeProjectSpacesResponse> => ({
        projectId: project.id,
        ownerSubject: project.subject,
        sharedStudio: [],
        sharedCustomer: [],
        projectFiles: remoteFiles,
        externalRefs: [],
      }),
      downloadFile: async () => ({ bytes: payload, sha256: sha256Hex(payload) }),
    } as unknown as AgentBridgeClient

    await syncProjectSandbox(mockClient, project.id, workDir)
    expect(await readFile(victimPath, 'utf8')).toBe('MUST_SURVIVE')

    // 2) Remote file targeting evil-link/pwned.txt MUST throw and NEVER write outside sandbox
    remoteFiles = [
      makeFile(project.id, 'fil_escape', 'inputs', 'evil-link/pwned.txt', payload),
    ]
    await expect(syncProjectSandbox(mockClient, project.id, workDir)).rejects.toThrow(/symlink|junction|out-of-sandbox/i)
    await expect(stat(path.join(outsideDir, 'pwned.txt'))).rejects.toThrow()
  })
})
