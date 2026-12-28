// The 56 MCP tools exposed by `@agentrouter-top/agent-bridge` for any local AI Agent
// (Antigravity, Claude Code, Codex, Cursor, OpenClaw).
// Strictly generic Product 1 primitives — Cloud-First direct space access + works with ANY Business Container consumer app.
//
// Thin backward-compatible facade/barrel composing cohesive domain submodules under `./tools/`
// and modular tool extensions (`./tools-*.ts`).
import { createArtifactTools } from './tools-artifacts.ts'
import { createCanvasFeedbackTools } from './tools-canvas-feedback.ts'
import { createDocQualityTools } from './tools-doc-quality.ts'
import { createImTools } from './tools-im.ts'
import { createMeshTools } from './tools-mesh.ts'
import { createOfficeVerifyTools } from './tools-office-verify.ts'
import { createPersonaTools } from './tools-personas.ts'
import { createPulseTools } from './tools-pulse.ts'
import { createSignalTools } from './tools-signals.ts'
import { createCollaborationTeamTools } from './tools/collaboration-team.ts'
import { createDeliverablesVaultTools } from './tools/deliverables-vault.ts'
import { createEventsMessagingTools } from './tools/events-messaging.ts'
import { createProjectLifecycleTools } from './tools/project-lifecycle.ts'
import {
  createBridgeToolRuntime,
  type BridgeToolContext,
  type BridgeToolDefinition,
} from './tools/shared.ts'
import { createSpaceFetchLocalTools } from './tools/space-fetch-local.ts'
import { createSpaceIoTools } from './tools/space-io.ts'
import { createSpaceListTools } from './tools/space-list.ts'

export * from './tools-artifacts.ts'
export * from './tools-doc-quality.ts'
export * from './tools-im.ts'
export * from './tools-mesh.ts'
export * from './tools-office-verify.ts'
export * from './tools-personas.ts'
export * from './tools-pulse.ts'

export {
  BridgeCanvasFocusResponseSchema,
  BridgeReportFeedbackResponseSchema,
  CanvasFocusPayloadSchema,
  CanvasFocusViewSchema,
  ContainerCanvasFocusInputSchema,
  ContainerReportFeedbackInputSchema,
  FeedbackRecordSchema,
  createCanvasFeedbackTools,
  type BridgeCanvasFocusResponse,
  type BridgeReportFeedbackResponse,
  type CanvasFocusPayload,
  type CanvasFocusView,
  type ContainerCanvasFocusInput,
  type ContainerReportFeedbackInput,
  type FeedbackRecord,
} from './tools-canvas-feedback.ts'
export * from './tools-signals.ts'

export type { BridgeToolContext, BridgeToolDefinition } from './tools/shared.ts'

export const BRIDGE_MCP_TOOL_COUNT = 56

export function createBridgeTools(ctx: BridgeToolContext): BridgeToolDefinition[] {
  const rt = createBridgeToolRuntime(ctx)

  return [
    ...createProjectLifecycleTools(rt),
    ...createSpaceListTools(rt),
    ...createSpaceIoTools(rt),
    ...createSpaceFetchLocalTools(rt),
    ...createEventsMessagingTools(rt),
    ...createDeliverablesVaultTools(rt),
    ...createCollaborationTeamTools(rt),
    ...createCanvasFeedbackTools(ctx),
    ...createSignalTools(ctx),
    ...createArtifactTools(ctx),
    ...createMeshTools(ctx),
    ...createOfficeVerifyTools(ctx),
    ...createPulseTools(ctx),
    ...createImTools(ctx),
    ...createPersonaTools(ctx),
    ...createDocQualityTools(ctx),
  ]
}
