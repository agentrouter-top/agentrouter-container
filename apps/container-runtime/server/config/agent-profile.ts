import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  BridgeAgentProfileResponseSchema,
  CliStreamProfileInputSchema,
  CliStreamTierSchema,
  resolveCliStreamProfile,
  type BridgeAgentProfileResponse,
  type CliStreamProfile,
  type CliStreamProfileInput,
  type ContainerDefinition,
} from '@agentrouter-top/container-protocol'
import { FINANCE_AGENT_INSTRUCTIONS_MD } from '../recipes/finance-copilot.ts'
import { MINIPROGRAM_DEVOPS_AGENT_INSTRUCTIONS_MD } from '../recipes/miniprogram-devops.ts'
import { parseOptionalEnvInt } from './env-helpers.ts'
import type { EnvMap, ExecutionMode } from './types.ts'

export function loadAgentProfile(
  env: EnvMap,
  container: ContainerDefinition,
  executionMode: ExecutionMode,
): BridgeAgentProfileResponse {
  let fromJson: Record<string, unknown> = {}
  const rawProfileJson = env.AGENT_PROFILE_JSON?.trim()
  if (rawProfileJson) {
    let parsed: unknown
    try {
      parsed = JSON.parse(rawProfileJson)
    } catch (err) {
      throw new Error(
        `Invalid AGENT_PROFILE_JSON: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid AGENT_PROFILE_JSON: expected a JSON object')
    }
    fromJson = parsed as Record<string, unknown>
  }

  let instructionsFromFile: string | undefined
  const instructionsFilePath = env.AGENT_INSTRUCTIONS_FILE?.trim()
  if (instructionsFilePath) {
    try {
      instructionsFromFile = readFileSync(path.resolve(instructionsFilePath), 'utf8')
    } catch (err) {
      throw new Error(
        `Failed to read AGENT_INSTRUCTIONS_FILE "${instructionsFilePath}": ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
    }
  }

  const pickOptionalStr = (envKey: string, jsonKey: string): string | null => {
    const envVal = env[envKey]?.trim()
    if (envVal) return envVal
    const jsonVal = fromJson[jsonKey]
    if (typeof jsonVal === 'string' && jsonVal.trim()) return jsonVal.trim()
    return null
  }

  const recipe = pickOptionalStr('AGENT_RECIPE', 'recipe') ?? container.id
  const rawExecMode = pickOptionalStr('AGENT_EXECUTION_MODE', 'executionMode') ?? executionMode
  const isolationProfileId = pickOptionalStr('AGENT_ISOLATION_PROFILE_ID', 'isolationProfileId')
  const bundleRef = pickOptionalStr('AGENT_BUNDLE_REF', 'bundleRef')
  const bundleVersion = pickOptionalStr('AGENT_BUNDLE_VERSION', 'bundleVersion')
  const checksum = pickOptionalStr('AGENT_BUNDLE_CHECKSUM', 'checksum')
  const defaultRunner = pickOptionalStr('AGENT_DEFAULT_RUNNER', 'defaultRunner')
  // Keep frontdeskModel null unless explicitly configured so Watch defaults cleanly to fast Gemini Helium (High).
  const frontdeskModel = pickOptionalStr('AGENT_FRONTDESK_MODEL', 'frontdeskModel')
  const workerModel = pickOptionalStr('AGENT_WORKER_MODEL', 'workerModel')

  const maxSpecEnv = parseOptionalEnvInt(env, 'AGENT_MAX_CONCURRENT_SPECIALISTS')
  const maxSpecJson =
    typeof fromJson.maxConcurrentSpecialists === 'number'
      ? fromJson.maxConcurrentSpecialists
      : null
  const maxConcurrentSpecialists = maxSpecEnv ?? maxSpecJson

  const defaultRecipeInstructions =
    container.id === 'finance-copilot-v1'
      ? FINANCE_AGENT_INSTRUCTIONS_MD
      : container.id === 'miniprogram-devops-v1'
        ? MINIPROGRAM_DEVOPS_AGENT_INSTRUCTIONS_MD
        : null

  const instructionsMarkdown =
    instructionsFromFile ??
    (env.AGENT_INSTRUCTIONS_MARKDOWN?.trim() ||
      (typeof fromJson.instructionsMarkdown === 'string' && fromJson.instructionsMarkdown.trim()
        ? fromJson.instructionsMarkdown
        : defaultRecipeInstructions))

  const coordinatorLabel =
    fromJson.coordinatorLabel === null
      ? null
      : typeof fromJson.coordinatorLabel === 'string' && fromJson.coordinatorLabel.trim()
        ? fromJson.coordinatorLabel.trim()
        : container.agentProfile?.coordinatorLabel

  const qaLoopEnabled =
    typeof fromJson.qaLoopEnabled === 'boolean'
      ? fromJson.qaLoopEnabled
      : container.agentProfile?.qaLoopEnabled

  const specialists =
    fromJson.specialists !== undefined
      ? fromJson.specialists
      : container.agentProfile?.specialists

  const rawCliStreamProfileJson = env.AGENT_CLI_STREAM_PROFILE_JSON?.trim()
  const rawCliStreamTier = env.AGENT_CLI_STREAM_TIER?.trim()

  const hasExplicitProfile = Boolean(
    rawProfileJson ||
      env.AGENT_RECIPE?.trim() ||
      env.AGENT_EXECUTION_MODE?.trim() ||
      env.AGENT_BUNDLE_REF?.trim() ||
      env.AGENT_BUNDLE_VERSION?.trim() ||
      env.AGENT_ISOLATION_PROFILE_ID?.trim() ||
      env.AGENT_BUNDLE_CHECKSUM?.trim() ||
      instructionsFilePath ||
      env.AGENT_DEFAULT_RUNNER?.trim() ||
      env.AGENT_FRONTDESK_MODEL?.trim() ||
      env.AGENT_WORKER_MODEL?.trim() ||
      maxSpecEnv !== undefined ||
      env.AGENT_INSTRUCTIONS_MARKDOWN?.trim() ||
      rawCliStreamProfileJson ||
      rawCliStreamTier,
  )

  const updatedAt =
    typeof fromJson.updatedAt === 'string' && fromJson.updatedAt.trim()
      ? fromJson.updatedAt.trim()
      : hasExplicitProfile
        ? new Date().toISOString()
        : null

  try {
    let cliStreamProfileInput: unknown = container.agentProfile?.cliStreamProfile
    if (fromJson.cliStreamProfile !== undefined) {
      cliStreamProfileInput = fromJson.cliStreamProfile
    }

    let cliStreamProfile: CliStreamProfile | null
    if (cliStreamProfileInput === null && !rawCliStreamProfileJson && !rawCliStreamTier) {
      cliStreamProfile = null
    } else {
      let baseInput: CliStreamProfileInput = {}
      if (
        cliStreamProfileInput &&
        typeof cliStreamProfileInput === 'object' &&
        !Array.isArray(cliStreamProfileInput)
      ) {
        baseInput = CliStreamProfileInputSchema.parse(cliStreamProfileInput)
      } else if (cliStreamProfileInput !== undefined && cliStreamProfileInput !== null) {
        throw new Error('Invalid agentProfile.cliStreamProfile: expected an object')
      }

      if (rawCliStreamProfileJson) {
        let parsed: unknown
        try {
          parsed = JSON.parse(rawCliStreamProfileJson)
        } catch (err) {
          throw new Error(
            `Invalid AGENT_CLI_STREAM_PROFILE_JSON: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Invalid AGENT_CLI_STREAM_PROFILE_JSON: expected a JSON object')
        }
        const envInput = CliStreamProfileInputSchema.parse(parsed)
        if (envInput.tier && envInput.tier !== baseInput.tier) {
          baseInput = envInput
        } else {
          baseInput = { ...baseInput, ...envInput }
        }
      }

      if (rawCliStreamTier) {
        const parsedTier = CliStreamTierSchema.parse(rawCliStreamTier)
        if (rawCliStreamProfileJson) {
          const envInput = CliStreamProfileInputSchema.parse(JSON.parse(rawCliStreamProfileJson))
          baseInput = { ...envInput, tier: parsedTier }
        } else {
          baseInput = { tier: parsedTier }
        }
      }

      cliStreamProfile = resolveCliStreamProfile(baseInput)
    }

    return BridgeAgentProfileResponseSchema.parse({
      recipe,
      executionMode: rawExecMode,
      isolationProfileId,
      bundleRef,
      bundleVersion,
      checksum,
      defaultRunner,
      frontdeskModel,
      workerModel,
      maxConcurrentSpecialists,
      instructionsMarkdown,
      ...(coordinatorLabel !== undefined ? { coordinatorLabel } : {}),
      ...(qaLoopEnabled !== undefined ? { qaLoopEnabled } : {}),
      ...(specialists !== undefined ? { specialists } : {}),
      cliStreamProfile,
      updatedAt,
    })
  } catch (err) {
    throw new Error(
      `Invalid agent profile configuration: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}
