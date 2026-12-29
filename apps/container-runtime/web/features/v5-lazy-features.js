// Facade re-exporting lazy V5 feature proxies & shared host runtime bridge.
export {
  deriveDocGovernancePillStatusLight,
  ensureV5LazyHostBridge,
  V5_LAZY_HOST_BRIDGE_KEY,
} from './v5-lazy-host-bridge.js'
export { bootstrapLazyV5Meetings } from './v5-lazy-meetings.js'
export { bootstrapLazyV5DocGovernance } from './v5-lazy-doc-governance.js'
