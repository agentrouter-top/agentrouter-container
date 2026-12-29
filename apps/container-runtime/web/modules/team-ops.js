// Generic Multi-Agent Workroom UX Components (3-Tier Presentation) — thin facade.
//   - L1 Ephemeral Inline Status (`#coordinator-receipt-card.l1-inline-status`)
//   - L2 Collapsible Teamwork Summary Bar (`#live-team-bar`)
//   - L2 Bounded Expandable Teamwork Trace (`#live-ops-feed`)
// 100% domain-agnostic: reads specialist definitions exclusively from `definition?.agentProfile?.specialists`.

import { registerCommerceAdapters } from '../kit/commerce-kit.js'
import { renderLiveOpsFeed } from './team-ops/ops-feed.js'
import { renderCoordinatorReceiptCard } from './team-ops/receipt-card.js'
import { deriveTeamState } from './team-ops/state-deriver.js'
import { renderLiveTeamBar } from './team-ops/team-bar.js'

export {
  CANVAS_ACTION_LABELS,
  CHALLENGE_OUTCOME_LABELS,
  COORDINATOR_STAGES,
  SPECIALIST_STATE_LABELS,
  formatElapsedCompact,
} from './team-ops/constants.js'
export { escapeHtml, sanitizeCustomerText } from './team-ops/sanitizer.js'
export { resolveSpecialistDirectory } from './team-ops/specialist-directory.js'
export { deriveTeamState, renderCoordinatorReceiptCard, renderLiveOpsFeed, renderLiveTeamBar }

registerCommerceAdapters({
  deriveTeamState,
  renderCoordinatorReceiptCard,
  renderLiveTeamBar,
  renderLiveOpsFeed,
})
