// Reusable, Recipe-Agnostic Commerce & Entitlement Kit (Thin Facade).
// Pure Headless Selectors + Reactive Controller + Mountable UI Adapters + Optional Custom Elements.
// Driven 100% by server/Store capabilities (`definition.primitives`, `pricingPolicy`, `spacePolicy`)
// and live billing/session payloads — zero vertical copy, zero hardcoded plan prices, zero framework lock-in.

export {
  getRegisteredCommerceAdapters,
  registerCommerceAdapters,
} from './commerce/adapters.js'
export {
  formatDiscreetAccountHandle,
  formatFriendlyMemberName,
  getMonthlyPassRemainingPercent,
  isOpaqueAccountId,
  normalizeQuotaKind,
  resolveCommerceCapabilities,
  resolveUsagePercent,
  selectBillingTabs,
} from './commerce/capabilities.js'
export {
  getEntitlementDecision,
  hasEntitlement,
  requireEntitlement,
} from './commerce/entitlements.js'
export {
  formatPlanCards,
  formatPlanEntitlementBadges,
} from './commerce/plans.js'
export {
  selectEntitlementGateState,
  selectQuotaSurfaceState,
} from './commerce/gates.js'
export {
  selectAccountSummary,
  selectTeamSeatsSummary,
  selectTeamTelemetryPolicy,
} from './commerce/selectors.js'
export {
  renderCommercePlanGrid,
  renderCommerceTopbarPill,
} from './commerce/renderers.js'
export { createCommerceKit } from './commerce/controller.js'
export { defineCommerceElements } from './commerce/elements.js'
