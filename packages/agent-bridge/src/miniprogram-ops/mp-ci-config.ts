// Mini-Program workspace/config resolution, allowlisted build presets, and Chinese `setup_required` guidance.
import { constants as fsConstants } from 'node:fs'
import { access, lstat, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { PostAgentEventInput, PostEventResponse } from '@agentrouter-top/container-protocol'
import type { UploadFileInput } from '../client/types.ts'
import { assertPathSafelyInsideRoot } from '../path-safety.ts'
import { getProjectSandboxDir } from '../sandbox.ts'
import type { ApprovalEventsClient, VerifyApprovalOptions } from './approval-guard.ts'
import { execFileBounded, type ExecFileFn } from './exec-and-probes.ts'
import {
  assertSafeAppId,
  assertSafeKeyFilePath,
  isPlaceholderValue,
} from './safety-and-redaction.ts'

export const MP_PROJECT_TYPES = ['miniProgram', 'miniGame'] as const
export type MpProjectType = (typeof MP_PROJECT_TYPES)[number]

export const MP_FRAMEWORKS = ['native', 'uni-app', 'taro', 'cocos', 'web'] as const
export type MpFramework = (typeof MP_FRAMEWORKS)[number]

export const MP_BUILD_PRESETS = [
  'none',
  'npm:build:mp-weixin',
  'npm:build:weapp',
  'uni:mp-weixin',
  'taro:weapp',
  'npm:build',
  'vite:build',
  'next:build',
] as const
export type MpBuildPreset = (typeof MP_BUILD_PRESETS)[number]

const BUILD_PRESET_ARGV: Record<Exclude<MpBuildPreset, 'none'>, readonly [string, readonly string[]]> = {
  'npm:build:mp-weixin': ['npm', ['run', 'build:mp-weixin']],
  'npm:build:weapp': ['npm', ['run', 'build:weapp']],
  'uni:mp-weixin': ['npx', ['--no-install', 'uni', 'build', '-p', 'mp-weixin']],
  'taro:weapp': ['npx', ['--no-install', 'taro', 'build', '--type', 'weapp']],
  'npm:build': ['npm', ['run', 'build']],
  'vite:build': ['npx', ['--no-install', 'vite', 'build']],
  'next:build': ['npx', ['--no-install', 'next', 'build']],
}

const DEFAULT_DIST_SUBDIR: Record<MpFramework, string> = {
  native: '.',
  'uni-app': 'dist/build/mp-weixin',
  taro: 'dist',
  cocos: 'build/wechatgame',
  web: 'dist',
}

export interface MpBridgeClient extends ApprovalEventsClient {
  uploadFile: (
    projectId: string,
    input: UploadFileInput,
  ) => Promise<{ file: { id: string; filename: string; path: string; bytes: number; sha256?: string } }>
  postEvent: (projectId: string, input: PostAgentEventInput) => Promise<PostEventResponse>
}

export interface MpRunnerContext {
  client: MpBridgeClient
  workDir: string
  isolationProfileId?: string | null
  strictIsolation?: boolean
}

export interface MpRunnerHooks {
  execFileFn?: ExecFileFn
  env?: NodeJS.ProcessEnv
  now?: () => Date
  miniprogramCiBin?: string
  approvalOptions?: VerifyApprovalOptions
}

export interface MpPreviewInput {
  projectId: string
  projectType?: MpProjectType
  framework?: MpFramework
  projectSubdir?: string
  distSubdir?: string
  buildPreset?: MpBuildPreset
  appId?: string
  privateKeyPath?: string
  version?: string
  desc?: string
  robot?: number
  deliverablePath?: string
  timeoutMs?: number
}

export interface MpUploadInput {
  projectId: string
  approvalCardId: string
  version: string
  desc: string
  projectType?: MpProjectType
  framework?: MpFramework
  projectSubdir?: string
  distSubdir?: string
  buildPreset?: MpBuildPreset
  appId?: string
  privateKeyPath?: string
  robot?: number
  timeoutMs?: number
  idempotencyKey?: string
}

export interface MpSetupRequiredResult {
  ok: false
  status: 'setup_required'
  projectId: string
  projectType: MpProjectType
  framework: MpFramework
  missing: Array<'appid' | 'private_key_path' | 'miniprogram_ci_cli'>
  summary: string
  checklist: string[]
  approvalCardId?: string
}

async function assertSandboxDirOrDescendant(sandboxDir: string, candidatePath: string): Promise<void> {
  const resolvedRoot = path.resolve(sandboxDir)
  const resolvedTarget = path.resolve(candidatePath)
  if (resolvedTarget === resolvedRoot) {
    try {
      const st = await lstat(resolvedRoot)
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink sandbox root: ${resolvedRoot}`)
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    }
    return
  }
  await assertPathSafelyInsideRoot(resolvedRoot, resolvedTarget)
}

async function isReadableFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return false
    await access(filePath, fsConstants.R_OK)
    return true
  } catch {
    return false
  }
}

async function readAppIdFromProjectConfig(sandboxDir: string, projectDir: string): Promise<string | null> {
  const cfgPath = path.join(projectDir, 'project.config.json')
  try {
    await assertPathSafelyInsideRoot(sandboxDir, cfgPath)
    const info = await stat(cfgPath)
    if (!info.isFile() || info.size > 64 * 1024) return null
    const parsed = JSON.parse(await readFile(cfgPath, 'utf8')) as { appid?: unknown }
    if (typeof parsed.appid === 'string' && !isPlaceholderValue(parsed.appid)) {
      return parsed.appid.trim()
    }
  } catch {
    // Handled cleanly via setup_required
  }
  return null
}

async function resolveCiBinary(
  projectDir: string,
  hooks?: MpRunnerHooks,
): Promise<{ bin: string; available: boolean }> {
  const localBin = path.join(projectDir, 'node_modules', '.bin', 'miniprogram-ci')
  const candidate = hooks?.miniprogramCiBin
    ?? ((await isReadableFile(localBin)) ? localBin : 'miniprogram-ci')
  try {
    const probe = await execFileBounded(candidate, ['--version'], {
      cwd: projectDir,
      timeoutMs: 5_000,
      maxOutputBytes: 4096,
      execFileFn: hooks?.execFileFn,
    })
    return { bin: candidate, available: probe.exitCode === 0 }
  } catch {
    return { bin: candidate, available: false }
  }
}

export function buildSetupChecklist(
  projectId: string,
  framework: MpFramework,
  missing: Array<'appid' | 'private_key_path' | 'miniprogram_ci_cli'>,
  approvalCardId?: string,
  projectType: MpProjectType = 'miniProgram',
): MpSetupRequiredResult {
  const checklist: string[] = []
  if (missing.includes('appid') || missing.includes('private_key_path')) {
    checklist.push(
      '1. 登录微信公众平台（mp.weixin.qq.com）-> 开发管理 -> 开发设置 -> 小程序代码上传，下载代码上传私钥文件（private.<appid>.key）并配置当前机器出口 IP 白名单。',
    )
    checklist.push(
      '2. 将私钥文件保存在宿主机受限目录（切勿放入代码仓或聊天记录），并配置环境变量 `AR_MP_APPID` 与 `AR_MP_PRIVATE_KEY_PATH`（仅填文件路径，严禁粘贴私钥原文）。',
    )
  }
  if (missing.includes('miniprogram_ci_cli')) {
    checklist.push(
      '3. 在运行环境安装官方编译上传工具：`npm i -g miniprogram-ci`（或在项目 `devDependencies` 中安装 `miniprogram-ci`）。',
    )
  }
  return {
    ok: false,
    status: 'setup_required',
    projectId,
    framework,
    missing,
    projectType,
    summary: `尚未完成${projectType === 'miniGame' ? '微信小游戏' : '微信小程序'}体验版/提审环境绑定，请先按以下清单完成配置后重试：`,
    checklist,
    ...(approvalCardId ? { approvalCardId } : {}),
  }
}

export async function resolveWorkspaceAndConfig(
  ctx: MpRunnerContext,
  input: {
    projectId: string
    projectType?: MpProjectType
    framework?: MpFramework
    projectSubdir?: string
    distSubdir?: string
    appId?: string
    privateKeyPath?: string
  },
  hooks?: MpRunnerHooks,
) {
  const env = hooks?.env ?? process.env
  const projectType: MpProjectType = input.projectType ?? 'miniProgram'
  const framework: MpFramework = input.framework ?? 'native'
  const sandboxDir = getProjectSandboxDir(ctx.workDir, input.projectId, {
    isolationProfileId: ctx.isolationProfileId ?? null,
    strictIsolation: ctx.strictIsolation ?? false,
  })
  const projectDir = path.resolve(sandboxDir, input.projectSubdir?.trim() || '.')
  await assertSandboxDirOrDescendant(sandboxDir, projectDir)
  const compileDir = path.resolve(projectDir, input.distSubdir?.trim() || DEFAULT_DIST_SUBDIR[framework])
  await assertSandboxDirOrDescendant(sandboxDir, compileDir)

  const rawKeyPath =
    input.privateKeyPath ?? env.AR_MP_PRIVATE_KEY_PATH ?? env.MINIPROGRAM_PRIVATE_KEY_PATH ?? ''
  const validatedKeyPath = rawKeyPath.trim() ? assertSafeKeyFilePath(rawKeyPath, 'privateKeyPath') : ''

  const rawAppId =
    input.appId ??
    env.AR_MP_APPID ??
    env.MINIPROGRAM_APPID ??
    (await readAppIdFromProjectConfig(sandboxDir, projectDir)) ??
    ''
  const missing: Array<'appid' | 'private_key_path' | 'miniprogram_ci_cli'> = []
  let appId = ''
  if (!rawAppId.trim() || isPlaceholderValue(rawAppId)) {
    missing.push('appid')
  } else {
    appId = assertSafeAppId(rawAppId)
  }
  if (!validatedKeyPath || !(await isReadableFile(validatedKeyPath))) {
    missing.push('private_key_path')
  }
  const ci = await resolveCiBinary(projectDir, hooks)
  if (!ci.available) {
    missing.push('miniprogram_ci_cli')
  }

  return {
    projectType,
    framework,
    sandboxDir,
    projectDir,
    compileDir,
    appId,
    privateKeyPath: validatedKeyPath,
    ciBin: ci.bin,
    missing,
  }
}

export async function runOptionalBuild(
  preset: MpBuildPreset | undefined,
  projectDir: string,
  timeoutMs: number,
  hooks?: MpRunnerHooks,
): Promise<string | undefined> {
  if (!preset || preset === 'none') return undefined
  const [bin, args] = BUILD_PRESET_ARGV[preset]
  const res = await execFileBounded(bin, args, {
    cwd: projectDir,
    timeoutMs,
    maxOutputBytes: 32 * 1024,
    execFileFn: hooks?.execFileFn,
  })
  if (res.exitCode !== 0) {
    throw new Error(
      `Mini-Program build preset "${preset}" failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).slice(0, 600)}`,
    )
  }
  return (res.stdout || res.stderr).slice(0, 500)
}
