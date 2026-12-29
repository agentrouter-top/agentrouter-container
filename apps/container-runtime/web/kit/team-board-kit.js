// Reusable, Recipe-Agnostic Live Team Post Board + Minimal Single-Line Breathing Ticker Kit.
// Thin public facade delegating to cohesive acyclic submodules under `./team-board/`.
// Strictly createElement / createElementNS / textContent ONLY (zero raw HTML sinks).

export {
  DEFAULT_STALE_WARN_MS,
  formatActivityDuration,
  normalizeActivityTraceInput,
  renderLiveActivityTrace,
} from './elements/activity-trace.js'
export {
  createV5SwarmHybridBoard,
  deriveHybridSwarmModel,
  extractDocReferences,
  mountV5SwarmHybridBoard,
  renderV5SwarmHybridBoard,
  tokenizeSwarmText,
} from '../features/v5-swarm/index.js'
export {
  TEAM_BOARD_ROSTER_STATE_META,
  TEAM_BOARD_TAG_META,
} from './team-board/constants-and-labels.js'
export {
  normalizeLegacyRoleCodenames,
  sanitizeTeamBoardText,
} from './team-board/sanitizer.js'
export { deriveTeamBoardModel } from './team-board/model-deriver.js'
export {
  renderCollaborationModePill,
  renderTeamBoardTicker,
} from './team-board/ticker-and-pill.js'
export { renderTeamBoardDrawer } from './team-board/drawer-renderer.js'
export { createTeamBoardKit } from './team-board/kit-controller.js'
