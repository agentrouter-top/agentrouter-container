# Plan Entitlements & Feature-Gate Platform Module — Developer Customization Guide

The **Plan Entitlements & Feature-Gate Module** is a 100% generic, declarative, domain-agnostic entitlement platform spanning three layers:

1. **Protocol Core (`packages/container-protocol/src/entitlements.ts`)**: Pure schema & evaluator with zero app-specific hardcoding.
2. **Server Runtime (`apps/container-runtime/server/domains/billing/entitlements-service.ts`)**: Env/JSON plan config loader, active subscription lookup, operator exemption, server-private per-subject overrides, and runtime enforcement.
3. **Reusable Frontend Commerce Kit (`apps/container-runtime/web/kit/commerce-kit.js` + `web/modules/billing-modal.js`)**: Framework-free helpers (`hasEntitlement`, `getEntitlementDecision`, `requireEntitlement`, `formatPlanEntitlementBadges`) and automatic contextual upgrade prompts highlighting the exact `requiredPlanId`.

Any developer can gate **any** custom capability (`customExport4k`, `maxTeamSeats`, `privateKnowledgeDocs`, `customApiRate`, `collaborationModes`, `liveTeamBoard`, `maxActiveProjects`, etc.) purely via plan JSON config with **zero engine code changes**.

---

## 1. Entitlement Value Kinds & Resolution Precedence

Every entitlement key accepts `PlanEntitlementValue = boolean | number | string | string[]`, backed by optional `EntitlementDefinition` metadata:

| Kind | Value Type | Semantics | Example |
| --- | --- | --- | --- |
| `boolean` | `boolean` | Feature on/off flag | `customExport4k: true`, `liveTeamBoard: true` |
| `limit` | `number` (`>= 0`) | Numeric cap; **`0` means unlimited** (`currentUsage < limit`) | `maxActiveProjects: 5`, `maxTeamSeats: 20`, `maxStorageGb: 0` |
| `enum_set` | `string[]` | Set of allowed modes/tiers (`requestedValue` must be in set) | `collaborationModes: ["teamwork", "swarm"]` |
| scalar tier | `string` | Exact tier string match | `supportTier: "priority"` |

### Resolution Precedence (Lowest → Highest)
1. **`ENTITLEMENT_DEFINITIONS_JSON`** (`defaultValue` on each definition) & built-in recipe preset defaults.
2. **`DEFAULT_ENTITLEMENTS_JSON`** (plus legacy `MAX_ACTIVE_PROJECTS_PER_ACCOUNT` baseline).
3. **Active Monthly Plan** (`MONTHLY_PLANS_JSON[i].entitlements`, mirroring legacy `plan.maxActiveProjects` automatically).
4. **`ENV_ENTITLEMENTS_OVERRIDES_JSON`** (global runtime ops overrides).
5. **`PLAN_ENTITLEMENTS_OVERRIDES_JSON`** (server-private per-subject VIP / trial account overrides).
6. **`OPERATOR_SUBJECTS` Exemption**: Explicit authenticated operators bypass entitlement blocks cleanly (`reason: "operator_exempt"`, `upgradeSuggested: false`). Guest sessions (`gst_*`) are never exempt.

### Automatic Minimum Unlocking Plan (`findMinimumUnlockingPlan`)
Developers **never** hand-code `"Upgrade to Pro to unlock X"`. The engine sorts configured plans by `tierOrder` → `priceCredits` → `monthlyTokens` and automatically computes the cheapest unlocking plan (`requiredPlanId` & `requiredPlanName`) for every boolean flag, limit threshold (including arbitrary `currentUsage`), and individual `enum_set` value.

---

## 2. Zero-Boilerplate Configuration via Environment JSON

### Example: Gating Custom Developer Features + Doc Studio Capabilities

```bash
# Optional display catalog for badges & localized unlock messages
ENTITLEMENT_DEFINITIONS_JSON='[
  { "key": "maxActiveProjects", "kind": "limit", "label": "并行活跃工程", "defaultValue": 2, "unit": "个" },
  { "key": "collaborationModes", "kind": "enum_set", "label": "AI 协作模式", "defaultValue": ["teamwork"], "valueLabels": { "teamwork": "标准协同", "swarm": "专家团作战" } },
  { "key": "liveTeamBoard", "kind": "boolean", "label": "实时团队看板", "defaultValue": false },
  { "key": "customExport4k", "kind": "boolean", "label": "4K 超清导出", "defaultValue": false },
  { "key": "maxTeamSeats", "kind": "limit", "label": "团队协作席位", "defaultValue": 3, "unit": "席" }
]'

# Baseline free/non-subscriber entitlements
DEFAULT_ENTITLEMENTS_JSON='{
  "maxActiveProjects": 2,
  "collaborationModes": ["teamwork"],
  "liveTeamBoard": false,
  "customExport4k": false,
  "maxTeamSeats": 3
}'

# Monthly plans with arbitrary developer-defined entitlements + featureHighlights
MONTHLY_PLANS_JSON='[
  {
    "id": "starter_monthly",
    "label": "标准月卡",
    "priceCredits": 9900,
    "monthlyTokens": 100000,
    "tierOrder": 1,
    "summary": "适合个人高频项目交付",
    "entitlements": {
      "maxActiveProjects": 5,
      "collaborationModes": ["teamwork"],
      "liveTeamBoard": false,
      "customExport4k": false,
      "maxTeamSeats": 5
    },
    "featureHighlights": ["免单次基础费", "支持材料直传"]
  },
  {
    "id": "pro_monthly",
    "label": "专家团月卡",
    "priceCredits": 29900,
    "monthlyTokens": 500000,
    "tierOrder": 2,
    "summary": "解锁专家团协作、实时看板与 4K 导出",
    "entitlements": {
      "maxActiveProjects": 0,
      "collaborationModes": ["teamwork", "swarm"],
      "liveTeamBoard": true,
      "customExport4k": true,
      "maxTeamSeats": 20
    },
    "featureHighlights": ["不限并行工程数", "专属优先调度"]
  }
]'

# Server-private per-subject overrides (VIP / trial accounts) — NEVER leaked publicly!
PLAN_ENTITLEMENTS_OVERRIDES_JSON='{
  "loc_vip_founder": {
    "collaborationModes": ["teamwork", "swarm"],
    "liveTeamBoard": true,
    "customExport4k": true,
    "maxActiveProjects": 0
  }
}'
```

*(Note: Even if a developer omits `ENTITLEMENT_DEFINITIONS_JSON` and only adds new keys directly inside `MONTHLY_PLANS_JSON[i].entitlements`, resolution, evaluation, upgrade-target discovery, and badge rendering still work automatically.)*

---

## 3. HTTP API Contracts

### `GET /api/container/v1/me`
Includes additive `entitlements` (resolved values + `sources` + `upgradePathByFeature` / `upgradeTargets`) and `entitlementDefinitions`:

```json
{
  "authenticated": true,
  "subject": "loc_alice",
  "entitlements": {
    "planId": "starter_monthly",
    "planName": "标准月卡",
    "isOperator": false,
    "values": {
      "maxActiveProjects": 5,
      "collaborationModes": ["teamwork"],
      "liveTeamBoard": false,
      "customExport4k": false
    },
    "sources": {
      "maxActiveProjects": "plan",
      "collaborationModes": "plan",
      "liveTeamBoard": "plan"
    },
    "upgradeTargets": {
      "collaborationModes": {
        "planId": "pro_monthly",
        "planName": "专家团月卡",
        "priceCredits": 29900,
        "value": ["teamwork", "swarm"],
        "byValue": {
          "swarm": { "planId": "pro_monthly", "planName": "专家团月卡", "priceCredits": 29900 }
        }
      },
      "customExport4k": {
        "planId": "pro_monthly",
        "planName": "专家团月卡",
        "priceCredits": 29900,
        "value": true
      }
    }
  },
  "entitlementDefinitions": [ "..." ]
}
```

### `GET /api/container/v1/billing/plans` (and enriched `GET /api/container/v1/billing/summary`)
Returns the public plans catalog with normalized `entitlements` and `featureHighlights` on every plan, `entitlementDefinitions`, `defaultEntitlements`, and the caller's resolved `entitlements` snapshot.

### `POST /api/container/v1/projects/:id/events` (`collaborationMode` enforcement)
Accepts optional `collaborationMode` (top-level or inside `meta`). Validates against `evaluateEntitlement(resolved, { key: 'collaborationModes', requestedValue: mode })`:
- **Allowed**: persists `event.payload.meta.collaborationMode = mode` atomically in the event record & SSE stream.
- **Blocked**: returns standardized HTTP `403`:

```json
{
  "error": "entitlement_required",
  "code": "entitlement_required",
  "featureKey": "collaborationModes",
  "requestedValue": "swarm",
  "currentPlanId": "starter_monthly",
  "currentPlanName": "标准月卡",
  "requiredPlanId": "pro_monthly",
  "requiredPlanName": "专家团月卡",
  "upgradeSuggested": true,
  "message": "当前套餐暂未包含「专家团作战」（AI 协作模式），升级至「专家团月卡」即可立即解锁。"
}
```

### Unified `maxActiveProjects`
`POST /api/container/v1/projects` and `POST /api/container/v1/projects/:id/unarchive` evaluate `entitlements.maxActiveProjects` while staying 100% backward compatible with `MAX_ACTIVE_PROJECTS_PER_ACCOUNT` and legacy `plan.maxActiveProjects`. `0` means unlimited. When blocked, the `403 active_project_limit_reached` payload also includes `featureKey`, `requiredPlanId`, `requiredPlanName`, and `upgradeSuggested`.

---

## 4. Frontend Commerce Kit Usage (`web/kit/commerce-kit.js`)

```js
import {
  hasEntitlement,
  getEntitlementDecision,
  requireEntitlement,
  formatPlanEntitlementBadges,
} from './kit/commerce-kit.js'

// 1. Simple boolean / enum / limit checks
const canExport4k = hasEntitlement(state, 'customExport4k')
const canUseSwarm = hasEntitlement(state, 'collaborationModes', 'swarm')
const canAddSeat = hasEntitlement(state, 'maxTeamSeats', { currentUsage: 5 })

// 2. Full decision with auto-computed requiredPlanId
const decision = getEntitlementDecision(state, 'collaborationModes', { requestedValue: 'swarm' })
// -> { allowed: false, requiredPlanId: 'pro_monthly', requiredPlanName: '专家团月卡', ... }

// 3. Guard an interactive control — automatically opens billing-modal highlighted on requiredPlanId
requireEntitlement(
  state,
  'collaborationModes',
  { requestedValue: 'swarm' },
  {
    onAllowed: () => switchMode('swarm'),
    onBlocked: (dec, unlockCtx) => {
      // Optional extra hook; billing-modal automatically opens with `highlightPlanId = dec.requiredPlanId`
      // and a contextual unlock banner showing `unlockCtx.message`.
    },
  },
)

// 4. Declaratively render plan entitlement badges (zero hardcoded feature names!)
const badges = formatPlanEntitlementBadges(plan, state.billing.entitlementDefinitions)
```

---

## 5. Security Guarantees

- **`subjectOverrides` Privacy**: `PLAN_ENTITLEMENTS_OVERRIDES_JSON` is stored exclusively inside server-private memory (never attached to `ContainerDefinition` JSON or persisted in `container_config`). Public endpoints (`/definition`, `/catalog`, `/billing/plans`) and other tenants' `/me` responses never expose any subject override map.
- **Prototype-Pollution Defense**: Reserved keys (`__proto__`, `constructor`, `prototype`) are strictly rejected at schema validation time and guarded with `Object.prototype.hasOwnProperty`.
- **XSS-Safe UI Rendering**: All plan labels, entitlement badges, and contextual unlock banners are rendered strictly with `document.createElement` + `textContent` (zero `innerHTML`).
