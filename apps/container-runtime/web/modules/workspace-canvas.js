// Universal Domain-Agnostic Dual-Pane Workspace & Artifact Canvas Base.
// Thin backward-compatible facade re-exporting cohesive submodules under `./workspace-canvas/`.
// Supports BOTH 项目空间 (`project`) AND 共享空间 (`shared_customer` / `shared_studio`),
// desktop split-screen with draggable hairline resize handle, mobile full-height sheet,
// file switcher pills with space badges, version switcher, and Quote-to-Chat bridge.

export { buildProjectOverviewModel } from '../kit/elements/project-panorama.js'
export { createFileSpaceTree } from '../kit/elements/file-space-tree.js'
export { initV5CanvasRuntime } from '../features/v5-canvas/index.js'

export {
  DEFAULT_ANNOTATION_PRESETS,
  countVisibleProjectFiles,
  getFileExtension,
  getFileKindBadge,
  isCanvasPreviewableFile,
  isInternalAgentFile,
  isSharedSpaceScope,
  listRegisteredCanvasViewers,
  registerCanvasViewer,
  resolveFileSpaceScope,
  unregisterCanvasViewer,
} from './workspace-canvas/canvas-registry-core.js'

export {
  buildFileCatalog,
  buildSpaceTreeSections,
} from './workspace-canvas/canvas-catalog.js'

export {
  attachGlobalSpaceDropController,
  showPreExportGuardDialog,
} from './workspace-canvas/canvas-dialogs-and-drop.js'

export { createWorkspaceCanvasController } from './workspace-canvas/canvas-controller.js'
