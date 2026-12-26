import { describe, expect, it } from 'vitest'
import {
  BridgeExternalRefFileDescriptorSchema,
  BridgeProjectSpacesResponseSchema,
  BridgeSpaceReadTextResponseSchema,
  EventPayloadSchema,
  FILE_UPDATED_OPERATIONS,
  FileUpdatedEventBodySchema,
  FileUpdatedOperationSchema,
  LIFECYCLE_BUCKETS,
  LifecycleBucketSchema,
  ProjectExternalRefSchema,
  ProjectFolderSchema,
  SandboxFileSchema,
  SandboxFileVersionSchema,
  SandboxManifestResponseSchema,
} from '../src/index.ts'

const NOW = '2026-12-26T12:00:00.000Z'
const SHA64 = 'a'.repeat(64)

describe('container-protocol File-Tree CRUD & External Ref Additive Schemas', () => {
  it('exposes LIFECYCLE_BUCKETS and LifecycleBucketSchema with strict 4-bucket enum', () => {
    expect(LIFECYCLE_BUCKETS).toEqual(['input', 'process', 'output', 'final'])
    for (const bucket of LIFECYCLE_BUCKETS) {
      expect(LifecycleBucketSchema.parse(bucket)).toBe(bucket)
    }
    expect(LifecycleBucketSchema.safeParse('archive').success).toBe(false)
    expect(LifecycleBucketSchema.safeParse('inputs').success).toBe(false)
  })

  it('extends SandboxFileSchema backward-compatibly with optional lifecycleBucket, versionNum, versionCount, updatedAt', () => {
    const legacy = SandboxFileSchema.parse({
      id: 'sf_legacy_1',
      projectId: 'prj_1',
      subject: 'sub_1',
      area: 'inputs',
      path: 'rfp/spec.pdf',
      filename: 'spec.pdf',
      mimeType: 'application/pdf',
      bytes: 1024,
      sha256: SHA64,
      uploadedBy: 'customer',
      createdAt: NOW,
    })
    expect(legacy.lifecycleBucket).toBeUndefined()
    expect(legacy.versionNum).toBeUndefined()
    expect(legacy.versionCount).toBeUndefined()

    const extended = SandboxFileSchema.parse({
      ...legacy,
      lifecycleBucket: 'final',
      version: 'v3',
      versionNum: 3,
      versionCount: 3,
      updatedAt: NOW,
    })
    expect(extended.lifecycleBucket).toBe('final')
    expect(extended.versionNum).toBe(3)
    expect(extended.versionCount).toBe(3)
    expect(extended.updatedAt).toBe(NOW)

    const nullableBucket = SandboxFileSchema.parse({
      ...legacy,
      lifecycleBucket: null,
    })
    expect(nullableBucket.lifecycleBucket).toBeNull()

    expect(SandboxFileSchema.safeParse({ ...legacy, versionNum: 0 }).success).toBe(false)
    expect(SandboxFileSchema.safeParse({ ...legacy, versionCount: -1 }).success).toBe(false)
  })

  it('validates ProjectFolderSchema, SandboxFileVersionSchema, and ProjectExternalRefSchema', () => {
    const folder = ProjectFolderSchema.parse({
      id: 'fld_1',
      projectId: 'prj_1',
      area: 'inputs',
      lifecycleBucket: 'input',
      path: '招标与技术规范/补充澄清',
      createdAt: NOW,
      updatedAt: NOW,
    })
    expect(folder.lifecycleBucket).toBe('input')

    const ver = SandboxFileVersionSchema.parse({
      id: 'sfv_1',
      fileId: 'sf_1',
      projectId: 'prj_1',
      versionNum: 2,
      versionLabel: 'v2',
      filename: 'spec.pdf',
      path: 'rfp/spec.pdf',
      mimeType: 'application/pdf',
      bytes: 2048,
      sha256: SHA64,
      createdBy: 'customer',
      createdAt: NOW,
      isCurrent: true,
    })
    expect(ver.note).toBeNull()
    expect(ver.isCurrent).toBe(true)

    const extRef = ProjectExternalRefSchema.parse({
      id: 'xref_1',
      projectId: 'prj_1',
      sourceKind: 'personal_space',
      sourceFileId: 'spf_1',
      targetType: 'file',
      displayName: 'ISO27001.pdf',
      sourcePath: '资质库/ISO27001.pdf',
      mimeType: 'application/pdf',
      bytes: 4096,
      fileCount: 1,
      createdAt: NOW,
    })
    expect(extRef.sourceProjectId).toBeNull()
    expect(extRef.stale).toBe(false)
  })

  it('validates BridgeExternalRefFileDescriptorSchema and additive externalRefs on sandbox & spaces responses', () => {
    const desc = BridgeExternalRefFileDescriptorSchema.parse({
      refId: 'xref_1',
      sourceKind: 'project',
      sourceProjectId: 'prj_other',
      sourceFileId: 'sf_remote_1',
      mountName: '资质与合规基线',
      mountRelPath: 'certs/iso9001.pdf',
      filename: 'iso9001.pdf',
      mimeType: 'application/pdf',
      bytes: 8192,
      sha256: SHA64,
      downloadPath: '/api/bridge/v1/projects/prj_1/external-refs/xref_1/files/sf_remote_1/content',
    })
    expect(desc.readOnly).toBe(true)

    // Rejects traversal mountRelPath and readOnly: false
    expect(
      BridgeExternalRefFileDescriptorSchema.safeParse({
        ...desc,
        mountRelPath: '../escape.pdf',
      }).success,
    ).toBe(false)
    expect(
      BridgeExternalRefFileDescriptorSchema.safeParse({
        ...desc,
        readOnly: false,
      }).success,
    ).toBe(false)

    // Backward-compatible without externalRefs
    const legacySpaces = BridgeProjectSpacesResponseSchema.parse({
      projectId: 'prj_1',
      ownerSubject: 'sub_1',
      sharedStudio: [],
      sharedCustomer: [],
      projectFiles: [],
    })
    expect(legacySpaces.externalRefs).toBeUndefined()

    const spacesWithRefs = BridgeProjectSpacesResponseSchema.parse({
      ...legacySpaces,
      externalRefs: [desc],
    })
    expect(spacesWithRefs.externalRefs).toHaveLength(1)

    const manifestWithRefs = SandboxManifestResponseSchema.parse({
      project: {
        id: 'prj_1',
        containerId: 'bid-delivery-v1',
        subject: 'sub_1',
        title: 'Test Project',
        status: 'open',
        createdAt: NOW,
        updatedAt: NOW,
      },
      files: [],
      vault: null,
      externalRefs: [desc],
    })
    expect(manifestWithRefs.externalRefs?.[0]?.refId).toBe('xref_1')

    // BridgeSpaceReadTextResponseSchema supports scope: 'external_ref' + readOnly: true
    const readTextExt = BridgeSpaceReadTextResponseSchema.parse({
      fileId: 'sf_remote_1',
      scope: 'external_ref',
      readOnly: true,
      area: null,
      path: 'external/资质与合规基线/certs/iso9001.md',
      filename: 'iso9001.md',
      mimeType: 'text/markdown; charset=utf-8',
      bytes: 32,
      sha256: SHA64,
      totalLines: 1,
      startLine: 1,
      endLine: 1,
      truncated: false,
      content: '# ISO9001',
    })
    expect(readTextExt.scope).toBe('external_ref')
    expect(readTextExt.readOnly).toBe(true)
  })

  it('extends FileUpdatedEventBodySchema with additive operation, lifecycleBucket, versionNum, affectedFileIds', () => {
    expect(FILE_UPDATED_OPERATIONS).toEqual([
      'uploaded',
      'replaced',
      'rolled_back',
      'renamed',
      'moved',
      'trashed',
      'restored',
      'external_mounted',
      'external_unmounted',
    ])
    for (const op of FILE_UPDATED_OPERATIONS) {
      expect(FileUpdatedOperationSchema.parse(op)).toBe(op)
    }

    const legacyEvt = FileUpdatedEventBodySchema.parse({
      kind: 'file_updated',
      fileId: 'sf_1',
      filename: 'spec.md',
    })
    expect(legacyEvt.operation).toBeUndefined()

    const extendedEvt = EventPayloadSchema.parse({
      kind: 'file_updated',
      fileId: 'sf_1',
      filename: 'spec.md',
      area: 'inputs',
      operation: 'replaced',
      lifecycleBucket: 'input',
      version: 'v2',
      previousVersion: 'v1',
      versionNum: 2,
      affectedFileIds: ['sf_1'],
      summary: '客户替换更新文件',
    })
    expect(extendedEvt.kind).toBe('file_updated')
    if (extendedEvt.kind === 'file_updated') {
      expect(extendedEvt.operation).toBe('replaced')
      expect(extendedEvt.lifecycleBucket).toBe('input')
      expect(extendedEvt.versionNum).toBe(2)
      expect(extendedEvt.affectedFileIds).toEqual(['sf_1'])
    }

    expect(
      FileUpdatedEventBodySchema.safeParse({
        kind: 'file_updated',
        fileId: 'sf_1',
        filename: 'spec.md',
        operation: 'invalid_op',
      }).success,
    ).toBe(false)
    expect(
      FileUpdatedEventBodySchema.safeParse({
        kind: 'file_updated',
        fileId: 'sf_1',
        filename: 'spec.md',
        affectedFileIds: Array.from({ length: 201 }, (_, i) => `sf_${i}`),
      }).success,
    ).toBe(false)
  })
})
