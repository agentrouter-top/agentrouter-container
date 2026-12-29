// Store Metered App Entitlement Webhook Receiver & Pull-Reconciliation Processor facade.
// Decomposed into cohesive `<360L` submodules under `./entitlement-receiver/`:
// - `types-and-signing.ts`: Zod schemas, webhook config resolution, and Store #397 HMAC verification
// - `account-and-snapshot.ts`: account lookup, PlanSnapshot builder, and idempotent replay mapping
// - `subscription-mutations.ts`: new grants, same-tier renewals, and cross-tier mid-cycle upgrades
// - `apply-grant.ts`: atomic PostgreSQL TX + durable `store_entitlement_deliveries` ledger
// - `webhook-and-reconcile.ts`: HTTP webhook entrypoint and pull-reconciliation recovery
export {
  DEFAULT_STORE_ENTITLEMENT_MAX_SKEW_SECONDS,
  STORE_ENTITLEMENT_EVENT_TYPE,
  STORE_ENTITLEMENT_SCHEMA_VERSION,
  STORE_HEADER_APP_ID,
  STORE_HEADER_DELIVERY_ID,
  STORE_HEADER_IDEMPOTENCY_KEY,
  STORE_HEADER_SIGNATURE_256,
  STORE_HEADER_TIMESTAMP,
  StoreEntitlementGrantKindSchema,
  StoreEntitlementGrantPayloadSchema,
  buildStoreEntitlementSigningString,
  resolveStoreEntitlementWebhookConfig,
  signStoreEntitlementWebhook,
  verifyStoreEntitlementWebhookSignature,
  type StoreEntitlementGrantKind,
  type StoreEntitlementGrantPayload,
  type StoreEntitlementProcessResult,
  type StoreEntitlementReconcileResult,
  type StoreEntitlementVerifyResult,
  type StoreEntitlementWebhookConfig,
} from './entitlement-receiver/types-and-signing.ts'
export {
  applyStoreEntitlementGrant,
  type ApplyStoreEntitlementGrantInput,
} from './entitlement-receiver/apply-grant.ts'
export {
  handleStoreEntitlementWebhook,
  reconcileStoreEntitlementOrder,
  type HandleStoreEntitlementWebhookInput,
  type ReconcileStoreEntitlementOrderDeps,
} from './entitlement-receiver/webhook-and-reconcile.ts'
