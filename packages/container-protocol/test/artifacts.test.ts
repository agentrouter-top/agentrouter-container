import { describe, expect, it } from 'vitest'
import {
  ArtifactKindSchema,
  ArtifactSubstrateConfigSchema,
  ContainerDefinitionSchema,
  DEFAULT_ARTIFACT_SUBSTRATE_CONFIG,
  LockedManifestItemSchema,
  PublicArtifactShareViewSchema,
  PublishDeliverablesRequestSchema,
  UpsertProjectArtifactInputSchema,
  classifyArtifactPreviewKind,
  inferArtifactKindForFile,
  resolveArtifactSubstrateConfig,
} from '../src/index.ts'

const BASE_CONTAINER = {
  id: 'generic-test-v1',
  version: '1.0.0',
  name: 'Generic Test Container',
  description: 'Multi-app protocol test fixture',
  branding: { title: 'Test Workspace', locale: 'zh-CN' },
  primitives: [
    { id: 'frontdoor' as const, enabled: true, tier: 'starter', config: {} },
    { id: 'sandbox_storage' as const, enabled: true, tier: 'standard', config: {} },
    { id: 'collab_channel' as const, enabled: true, tier: 'standard', config: {} },
  ],
  intake: { fields: [] },
  stages: [],
}

describe('Artifact Substrate Protocol Contracts (packages/container-protocol)', () => {
  it('validates extensible lowercase ArtifactKind slugs and rejects invalid formats', () => {
    expect(ArtifactKindSchema.parse('design_draft')).toBe('design_draft')
    expect(ArtifactKindSchema.parse('official')).toBe('official')
    expect(ArtifactKindSchema.parse('companion')).toBe('companion')
    expect(ArtifactKindSchema.parse('reconciliation_board')).toBe('reconciliation_board')
    expect(ArtifactKindSchema.parse('route-plan-2')).toBe('route-plan-2')

    expect(() => ArtifactKindSchema.parse('Official')).toThrow()
    expect(() => ArtifactKindSchema.parse('123bad')).toThrow()
    expect(() => ArtifactKindSchema.parse('a/b')).toThrow()
    expect(() => ArtifactKindSchema.parse('has space')).toThrow()
    expect(() => ArtifactKindSchema.parse('a'.repeat(49))).toThrow()
  })

  it('resolves platform-default 3 categories when recipe omits artifactSubstrate', () => {
    const cfg = resolveArtifactSubstrateConfig(undefined)
    expect(cfg.enabled).toBe(true)
    expect(cfg.categories.map((c) => c.id)).toEqual(['design_draft', 'official', 'companion'])
    expect(cfg.categories[0]!.label).toBe('HTML 设计稿')
    expect(cfg.categories[0]!.accentTone).toBe('glacier')
    expect(cfg.categories[0]!.defaultIncludeInPack).toBe(false)
    expect(cfg.categories[1]!.label).toBe('正式正件')
    expect(cfg.categories[1]!.accentTone).toBe('indigo')
    expect(cfg.categories[1]!.defaultIncludeInPack).toBe(true)
    expect(cfg.categories[2]!.label).toBe('个人辅助')
    expect(cfg.categories[2]!.defaultIncludeInPack).toBe(false)
    expect(cfg.packPolicy.maxFiles).toBe(100)
    expect(cfg.packPolicy.maxTotalBytes).toBe(209_715_200)
    expect(cfg.htmlSandboxPolicy.maxHtmlBytes).toBe(2_097_152)
  })

  it('supports declarative multi-app overrides on ContainerDefinition without vertical hardcoding', () => {
    const financeApp = ContainerDefinitionSchema.parse({
      ...BASE_CONTAINER,
      id: 'finance-app-v1',
      artifactSubstrate: {
        categories: [
          {
            id: 'design_draft',
            label: '对账看板交互稿',
            accentTone: 'glacier',
            defaultIncludeInPack: false,
            autoMatchExtensions: ['.html'],
          },
          {
            id: 'audit_workbook',
            label: '审计级正件与工作簿',
            accentTone: 'pass',
            defaultIncludeInPack: true,
          },
        ],
        sharePolicy: { requirePasscode: true, allowNeverExpire: false, defaultExpiresDays: 7 },
      },
    })
    expect(financeApp.artifactSubstrate?.categories[1]?.id).toBe('audit_workbook')
    expect(financeApp.artifactSubstrate?.sharePolicy.requirePasscode).toBe(true)
    expect(financeApp.artifactSubstrate?.sharePolicy.allowNeverExpire).toBe(false)
    expect(financeApp.artifactSubstrate?.packPolicy.maxFiles).toBe(100)

    const internalOpsApp = ContainerDefinitionSchema.parse({
      ...BASE_CONTAINER,
      id: 'internal-ops-v1',
      artifactSubstrate: {
        categories: [
          { id: 'official', label: '审批与路由方案', accentTone: 'indigo', defaultIncludeInPack: true },
          { id: 'probe_evidence', label: '探针原始证据', accentTone: 'neutral', defaultIncludeInPack: false },
        ],
        sharePolicy: { enabled: false },
      },
    })
    expect(internalOpsApp.artifactSubstrate?.sharePolicy.enabled).toBe(false)

    // Duplicate category IDs are rejected
    expect(() =>
      ArtifactSubstrateConfigSchema.parse({
        categories: [
          { id: 'official', label: '正件 A' },
          { id: 'official', label: '正件 B' },
        ],
      }),
    ).toThrow(/Duplicate artifact category id/)
  })

  it('deterministically classifies preview kinds and infers artifact kind & pack inclusion', () => {
    expect(classifyArtifactPreviewKind('layout.html', 'text/html; charset=utf-8')).toBe('html_draft')
    expect(classifyArtifactPreviewKind('deck.HTM', 'application/octet-stream')).toBe('html_draft')
    expect(classifyArtifactPreviewKind('方案.docx', 'application/octet-stream')).toBe('a4_doc')
    expect(classifyArtifactPreviewKind('报价.xlsx', 'application/octet-stream')).toBe('spreadsheet')
    expect(classifyArtifactPreviewKind('vector.svg', 'image/svg+xml')).toBe('binary')

    expect(
      inferArtifactKindForFile(
        { filename: 'PPT排版设计稿.html', path: '设计稿/PPT排版设计稿.html', mimeType: 'text/html' },
        DEFAULT_ARTIFACT_SUBSTRATE_CONFIG,
      ),
    ).toEqual({ kind: 'design_draft', includeInPack: false })

    expect(
      inferArtifactKindForFile(
        { filename: '答辩演讲词.md', path: '答辩演讲词.md', role: 'companion_speaker_notes' },
        DEFAULT_ARTIFACT_SUBSTRATE_CONFIG,
      ),
    ).toEqual({ kind: 'companion', includeInPack: false })

    expect(
      inferArtifactKindForFile(
        { filename: '智慧政务云可研报告.docx', path: '智慧政务云可研报告.docx', lifecycleBucket: 'final' },
        DEFAULT_ARTIFACT_SUBSTRATE_CONFIG,
      ),
    ).toEqual({ kind: 'official', includeInPack: true })

    expect(
      inferArtifactKindForFile(
        {
          filename: '特别附表.xlsx',
          path: '特别附表.xlsx',
          explicitKind: 'companion',
          explicitIncludeInPack: true,
        },
        DEFAULT_ARTIFACT_SUBSTRATE_CONFIG,
      ),
    ).toEqual({ kind: 'companion', includeInPack: true })
  })

  it('strictly blocks sensitive storage/tenant fields on LockedManifestItem and PublicArtifactShareView', () => {
    const validSha = 'a'.repeat(64)
    const manifestItem = LockedManifestItemSchema.parse({
      artifactId: 'art_1234567890ab',
      fileId: 'fil_1234567890ab',
      kind: 'official',
      title: '可研报告.docx',
      versionNum: 3,
      versionLabel: 'v3',
      sha256: validSha,
      filename: '可研报告.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      bytes: 102400,
    })
    expect(manifestItem.versionNum).toBe(3)

    // Forbidden fields on LockedManifestItemSchema (.strict())
    for (const badField of ['storageRelPath', 'subject', 'projectId', 'path']) {
      expect(() =>
        LockedManifestItemSchema.parse({
          ...manifestItem,
          [badField]: 'leaked',
        }),
      ).toThrow()
    }

    const publicView = PublicArtifactShareViewSchema.parse({
      shareKind: 'artifact',
      scope: 'single_artifact',
      title: '智慧政务云可研报告',
      versionMode: 'locked_snapshot',
      allowDownload: true,
      requiresPasscode: false,
      unlocked: true,
      expiresAt: '2027-01-26T00:00:00.000Z',
      packDownloadUrl: null,
      artifacts: [
        {
          artifactId: 'art_1234567890ab',
          kind: 'official',
          kindLabel: '正式正件',
          title: '可研报告.docx',
          summary: '正式交付版本',
          filename: '可研报告.docx',
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          previewKind: 'a4_doc',
          bytes: 102400,
          sha256: validSha,
          versionNum: 3,
          versionLabel: 'v3',
          updatedAt: '2026-12-26T14:22:00.000Z',
          contentUrl: '/api/public/v1/shares/tok/artifacts/art_1234567890ab/content',
          previewPdfUrl: '/api/public/v1/shares/tok/artifacts/art_1234567890ab/preview-pdf',
          htmlPreviewUrl: null,
        },
      ],
    })
    expect(publicView.artifacts).toHaveLength(1)

    for (const forbidden of ['projectId', 'subject', 'ownerSubject', 'accountId', 'billingAccountId']) {
      expect(() =>
        PublicArtifactShareViewSchema.parse({
          ...publicView,
          [forbidden]: 'leak',
        }),
      ).toThrow()
    }
    for (const forbiddenItemField of ['fileId', 'storageRelPath', 'path']) {
      expect(() =>
        PublicArtifactShareViewSchema.parse({
          ...publicView,
          artifacts: [{ ...publicView.artifacts[0]!, [forbiddenItemField]: 'leak' }],
        }),
      ).toThrow()
    }
  })

  it('validates pinMode/metadata invariants on UpsertProjectArtifactInput and optional hints on PublishDeliverables', () => {
    expect(() =>
      UpsertProjectArtifactInputSchema.parse({
        fileId: 'fil_1',
        pinMode: 'pinned_version',
      }),
    ).toThrow(/pinnedVersionNum/)

    expect(() =>
      UpsertProjectArtifactInputSchema.parse({
        fileId: 'fil_1',
        metadata: { huge: 'x'.repeat(9000) },
      }),
    ).toThrow(/8 KB/)

    const publish = PublishDeliverablesRequestSchema.parse({
      version: 'v2',
      title: '第二版交付',
      summary: '包含正式正件与个人演讲稿',
      files: [
        { fileId: 'fil_1', artifactKind: 'official', includeInPack: true },
        { fileId: 'fil_2', artifactKind: 'companion', artifactTitle: '答辩提词卡', includeInPack: false },
      ],
    })
    expect(publish.files[0]!.artifactKind).toBe('official')
    expect(publish.files[1]!.includeInPack).toBe(false)
  })
})
