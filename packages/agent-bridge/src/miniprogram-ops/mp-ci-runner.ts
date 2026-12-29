// WeChat Mini-Program `miniprogram-ci` preview QR upload & approval-gated experience upload runners.
import crypto from 'node:crypto'
import { mkdir, readFile, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import {
  assertPathSafelyInsideRoot,
  sanitizeDeliverableRelativePath,
} from '../path-safety.ts'
import { verifyApprovalGateCard } from './approval-guard.ts'
import { execFileBounded } from './exec-and-probes.ts'
import {
  buildSetupChecklist,
  resolveWorkspaceAndConfig,
  runOptionalBuild,
  type MpPreviewInput,
  type MpRunnerContext,
  type MpRunnerHooks,
  type MpUploadInput,
} from './mp-ci-config.ts'
import {
  assertSafeSemver,
  assertSafeSingleLineNote,
  redactOpsSecrets,
} from './safety-and-redaction.ts'

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47])
const MAX_QR_BYTES = 8 * 1024 * 1024

export async function runMiniprogramPreview(
  ctx: MpRunnerContext,
  input: MpPreviewInput,
  hooks?: MpRunnerHooks,
) {
  const resolved = await resolveWorkspaceAndConfig(ctx, input, hooks)
  if (resolved.missing.length > 0) {
    return buildSetupChecklist(input.projectId, resolved.framework, resolved.missing, undefined, resolved.projectType)
  }

  const version = input.version ? assertSafeSemver(input.version) : '0.0.1-preview'
  const desc = assertSafeSingleLineNote(input.desc ?? 'Preview QR build', 'desc', 200)
  const robot = Math.max(1, Math.min(Math.trunc(input.robot ?? 1), 30))
  const timeoutMs = Math.max(5_000, Math.min(input.timeoutMs ?? 120_000, 300_000))
  const buildOutputSnippet = await runOptionalBuild(input.buildPreset, resolved.projectDir, timeoutMs, hooks)

  const sanitized = sanitizeDeliverableRelativePath(
    input.deliverablePath?.trim() || 'miniprogram-preview-qr.png',
  )
  const deliverablePath = sanitized.remotePath.toLowerCase().endsWith('.png')
    ? sanitized.remotePath
    : `${sanitized.remotePath}.png`
  const filename = path.posix.basename(deliverablePath)

  const tmpDir = path.join(resolved.sandboxDir, '.ar-mp-tmp')
  await assertPathSafelyInsideRoot(resolved.sandboxDir, tmpDir)
  await mkdir(tmpDir, { recursive: true })
  const tempQrPath = path.join(tmpDir, `qr-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.png`)
  await assertPathSafelyInsideRoot(resolved.sandboxDir, tempQrPath)

  try {
    const cliRes = await execFileBounded(
      resolved.ciBin,
      [
        'preview',
        '--type', resolved.projectType,
        '--pp', resolved.compileDir,
        '--pkp', resolved.privateKeyPath,
        '--appid', resolved.appId,
        '--uv', version,
        '--ud', desc,
        '--qrcode-format', 'image',
        '--qrcode-output', tempQrPath,
        '--robot', String(robot),
      ],
      {
        cwd: resolved.projectDir,
        timeoutMs,
        maxOutputBytes: 32 * 1024,
        extraSecrets: [resolved.privateKeyPath],
        execFileFn: hooks?.execFileFn,
      },
    )
    if (cliRes.exitCode !== 0) {
      throw new Error(
        `miniprogram-ci preview failed (exit ${cliRes.exitCode}): ${(cliRes.stderr || cliRes.stdout).slice(0, 600)}`,
      )
    }

    const qrInfo = await stat(tempQrPath)
    if (!qrInfo.isFile() || qrInfo.size <= 0 || qrInfo.size > MAX_QR_BYTES) {
      throw new Error(`Preview QR output is missing or exceeds size limit (${qrInfo.size} bytes).`)
    }
    const qrBuf = await readFile(tempQrPath)
    if (qrBuf.byteLength < 8 || !qrBuf.subarray(0, 4).equals(PNG_MAGIC)) {
      throw new Error('Preview QR output is not a valid PNG image.')
    }
    const sha256 = crypto.createHash('sha256').update(qrBuf).digest('hex')
    const uploaded = await ctx.client.uploadFile(input.projectId, {
      area: 'deliverables',
      path: deliverablePath,
      filename,
      mimeType: 'image/png',
      version,
      data: new Uint8Array(qrBuf.buffer, qrBuf.byteOffset, qrBuf.byteLength),
    })

    return {
      ok: true as const,
      status: 'ready' as const,
      projectId: input.projectId,
      appId: resolved.appId,
      projectType: resolved.projectType,
      framework: resolved.framework,
      version,
      desc,
      robot,
      deliverablePath,
      filename,
      qrBytes: qrBuf.byteLength,
      sha256,
      file: uploaded.file,
      createdAt: (hooks?.now ?? (() => new Date()))().toISOString(),
      ...(buildOutputSnippet ? { buildOutputSnippet } : {}),
      cliOutputSnippet: (cliRes.stdout || cliRes.stderr).slice(0, 500),
    }
  } finally {
    await rm(tempQrPath, { force: true }).catch(() => {})
  }
}

export async function runMiniprogramUpload(
  ctx: MpRunnerContext,
  input: MpUploadInput,
  hooks?: MpRunnerHooks,
) {
  const version = assertSafeSemver(input.version)
  const desc = assertSafeSingleLineNote(input.desc, 'desc', 200)
  // FAIL-CLOSED: verify customer `approval_gate` BEFORE any build or upload action.
  const approval = await verifyApprovalGateCard(
    ctx.client,
    input.projectId,
    input.approvalCardId,
    hooks?.approvalOptions,
  )

  const resolved = await resolveWorkspaceAndConfig(ctx, input, hooks)
  if (resolved.missing.length > 0) {
    return buildSetupChecklist(
      input.projectId,
      resolved.framework,
      resolved.missing,
      approval.approvalCardId,
      resolved.projectType,
    )
  }

  const robot = Math.max(1, Math.min(Math.trunc(input.robot ?? 1), 30))
  const timeoutMs = Math.max(5_000, Math.min(input.timeoutMs ?? 120_000, 300_000))
  await runOptionalBuild(input.buildPreset, resolved.projectDir, timeoutMs, hooks)

  const cliRes = await execFileBounded(
    resolved.ciBin,
    [
      'upload',
      '--type', resolved.projectType,
      '--pp', resolved.compileDir,
      '--pkp', resolved.privateKeyPath,
      '--appid', resolved.appId,
      '--uv', version,
      '--ud', desc,
      '--robot', String(robot),
    ],
    {
      cwd: resolved.projectDir,
      timeoutMs,
      maxOutputBytes: 32 * 1024,
      extraSecrets: [resolved.privateKeyPath],
      execFileFn: hooks?.execFileFn,
    },
  )
  if (cliRes.exitCode !== 0) {
    throw new Error(
      `miniprogram-ci upload failed (exit ${cliRes.exitCode}): ${(cliRes.stderr || cliRes.stdout).slice(0, 600)}`,
    )
  }

  const uploadedAt = (hooks?.now ?? (() => new Date()))().toISOString()
  const outputSnippet = redactOpsSecrets((cliRes.stdout || cliRes.stderr).slice(0, 600), [
    resolved.privateKeyPath,
  ])
  const targetLabel = resolved.projectType === 'miniGame' ? '微信小游戏' : '微信小程序'
  const mpUploadReceipt = {
    projectId: input.projectId,
    appId: resolved.appId,
    projectType: resolved.projectType,
    framework: resolved.framework,
    version,
    desc,
    robot,
    approvalCardId: approval.approvalCardId,
    approvedAt: approval.approvedAt,
    approvedBy: approval.approvedBy,
    status: 'uploaded' as const,
    uploadedAt,
    summary: `已通过审批（${approval.approvalCardId}）上传${targetLabel}体验版 v${version}（${resolved.appId}）。`,
    outputSnippet,
  }

  const body = [
    `### ${targetLabel}体验版上传回执`,
    `- **AppID**: \`${mpUploadReceipt.appId}\`（${resolved.projectType} / ${mpUploadReceipt.framework}）`,
    `- **版本**: \`v${mpUploadReceipt.version}\` — ${mpUploadReceipt.desc}`,
    `- **审批单**: \`${mpUploadReceipt.approvalCardId}\`（${mpUploadReceipt.approvedBy}）`,
    '- **状态**: 已上传至微信后台，请在微信公众平台版本管理设为体验版或提交审核。',
  ].join('\n')

  const posted = await ctx.client.postEvent(input.projectId, {
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    payload: {
      kind: 'text',
      body,
      format: 'markdown',
      attachments: [],
      meta: { mpUploadReceipt },
    },
  })

  return {
    ok: true as const,
    status: 'uploaded' as const,
    receipt: mpUploadReceipt,
    eventSeq: posted.event.seq,
  }
}
