import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BridgeHttpError } from '../src/client.ts'
import { createSpaceFetchLocalTools } from '../src/tools/space-fetch-local.ts'
import type { BridgeToolContext, BridgeToolRuntime } from '../src/tools/shared.ts'
import { formatMeshInboxPromptSection } from '../src/watch/mesh-prompt-format.ts'
import { isActionableIntakeEvent } from '../src/watch/types.ts'

const tmpDirs: string[] = []
afterEach(async () => {
  while (tmpDirs.length > 0) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

describe('Cross-space mesh attachment fetch & prompt metadata', () => {
  it('preserves kind and sourceProjectId on <agent_mesh_message> attachments', () => {
    const section = formatMeshInboxPromptSection(
      [
        {
          kind: 'agent_mesh',
          dedupeKey: 'mesh_del:mdl_1',
          deliveryId: 'mdl_1',
          signalId: 'sig_1',
          signalSeq: 10,
          topic: 'agent.mesh_message',
          fromUri: 'agent://project/proj_art/frontdesk',
          toUri: 'agent://project/proj_code/frontdesk',
          projectId: 'proj_code',
          traceId: 'trc_1',
          hopCount: 0,
          maxHops: 3,
          expectReply: false,
          wakeupPolicy: 'when_idle',
          trustLevel: 'trusted_project',
          title: '精灵图交付',
          summary: '请拉取附件',
          attachments: [
            {
              kind: 'sandbox_file',
              projectId: 'proj_art',
              fileId: 'file_sprite_1',
              filename: 'hero.webp',
              mimeType: 'image/webp',
              bytes: 1024,
            },
          ],
          externalMeta: null,
          untrustedTelemetry: true,
          receivedAt: new Date().toISOString(),
          attempts: 0,
        },
      ],
      'proj_code',
    )
    expect(section).toContain('kind="sandbox_file"')
    expect(section).toContain('fileId="file_sprite_1"')
    expect(section).toContain('sourceProjectId="proj_art"')
  })

  it('auto-falls back to verified mesh attachment download in container_space_fetch_local and supports explicit scope="mesh_attachment"', async () => {
    const cacheDir = await mkdtemp(path.join(os.tmpdir(), 'ar-mesh-cache-'))
    const turnDir = await mkdtemp(path.join(os.tmpdir(), 'ar-mesh-turn-'))
    tmpDirs.push(cacheDir, turnDir)
    process.env.AR_TURN_TEMP_DIR = turnDir

    const spriteBytes = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4])
    const spriteSha = createHash('sha256').update(spriteBytes).digest('hex')
    const calls: Array<{ method: string; fileId: string; deliveryId?: string }> = []

    const fakeClient = {
      getProjectSpaces: async () => ({ projectFiles: [], externalRefs: [], sharedCustomer: [], sharedStudio: [] }),
      downloadFile: async (_projectId: string, fileId: string) => {
        calls.push({ method: 'downloadFile', fileId })
        throw new BridgeHttpError(404, 'file_not_found', `Not in project: ${fileId}`)
      },
      downloadMeshAttachmentFile: async (
        _projectId: string,
        fileId: string,
        opts?: { deliveryId?: string },
      ) => {
        calls.push({ method: 'downloadMeshAttachmentFile', fileId, deliveryId: opts?.deliveryId })
        return {
          bytes: spriteBytes,
          sha256: spriteSha,
          contentType: 'image/webp',
          readOnly: true as const,
          refId: 'xref_auto123',
          sourceProjectId: 'proj_art',
          deliveryId: opts?.deliveryId ?? 'mdl_99',
          filename: 'hero.webp',
        }
      },
    }

    const ctx = {
      client: fakeClient,
      fetchCacheDir: cacheDir,
      fetchCacheMaxBytes: 1024 * 1024,
    } as unknown as BridgeToolContext

    const rt: BridgeToolRuntime = {
      ctx,
      sandboxOpts: { isolationProfileId: null, strictIsolation: false },
      getProfileAndBudget: async () => {
        throw new Error('not used in test')
      },
      defineTool: (name, description, schema, handler) => ({
        name,
        description,
        inputSchema: schema,
        jsonSchema: {},
        execute: async (raw: unknown) => handler(schema.parse(raw)),
      }),
    }

    const [fetchTool] = createSpaceFetchLocalTools(rt)
    expect(fetchTool?.name).toBe('container_space_fetch_local')

    // 1. Default scope="project" transparently falls back to verified mesh attachment
    const resAuto = (await fetchTool!.execute({
      projectId: 'proj_code',
      fileId: 'file_sprite_1',
    })) as {
      scope: string
      readOnly: boolean
      refId: string
      sourceProjectId: string
      filename: string
      localPath: string
    }
    expect(resAuto.scope).toBe('external_ref')
    expect(resAuto.readOnly).toBe(true)
    expect(resAuto.refId).toBe('xref_auto123')
    expect(resAuto.sourceProjectId).toBe('proj_art')
    expect(resAuto.filename).toBe('hero.webp')
    const written = await readFile(resAuto.localPath)
    expect(Buffer.from(written).equals(Buffer.from(spriteBytes))).toBe(true)

    // 2. Explicit scope="mesh_attachment" with deliveryId calls mesh endpoint directly
    const resExplicit = (await fetchTool!.execute({
      projectId: 'proj_code',
      fileId: 'file_sprite_1',
      scope: 'mesh_attachment',
      deliveryId: 'mdl_explicit',
    })) as { scope: string; deliveryId: string; readOnly: boolean }
    expect(resExplicit.scope).toBe('mesh_attachment')
    expect(resExplicit.deliveryId).toBe('mdl_explicit')
    expect(resExplicit.readOnly).toBe(true)
    expect(calls.some((c) => c.method === 'downloadMeshAttachmentFile' && c.deliveryId === 'mdl_explicit')).toBe(true)
  })

  it('excludes passive WeChat timeline sync events (meta.noAutoWake=true) from actionable Watch intake', () => {
    const passiveEvt = {
      seq: 5,
      id: 'evt_wx_1',
      projectId: 'proj_1',
      actor: { role: 'customer' as const, id: 'u1' },
      payload: {
        kind: 'text' as const,
        body: '来自微信',
        format: 'plain' as const,
        attachments: [],
        meta: { channel: 'wechat', noAutoWake: true },
      },
      createdAt: new Date().toISOString(),
    }
    const normalEvt = {
      ...passiveEvt,
      id: 'evt_web_1',
      payload: { ...passiveEvt.payload, meta: { channel: 'web' } },
    }
    expect(isActionableIntakeEvent(passiveEvt)).toBe(false)
    expect(isActionableIntakeEvent(normalEvt)).toBe(true)
  })
})
