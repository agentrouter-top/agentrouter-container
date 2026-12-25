# AgentRouter App UI Kit — Build a New Vertical App with 90% Zero Duplicate UI

Every AgentRouter Container App shares the same five-tuple runtime (`Event + Space + Canvas + Gate + Executor`). To avoid duplicating landing pages, resumable file uploaders, billing/quota modals, or split-screen preview wiring across vertical apps, `apps/container-runtime/web/kit/` provides **4 reusable, framework-free, recipe-agnostic UI Kits**.

Each Kit follows a strict **Headless Controller + Mountable DOM Adapter** separation so it runs natively inside `apps/container-runtime/web/` today and extracts cleanly into a standalone `packages/app-kit` npm package (Vue / React / Nuxt / Web Components embeddable) tomorrow.

---

## 1. The 4 Reusable App UI Kits

| Kit | Module Path | Core Exports | Responsibility |
| --- | --- | --- | --- |
| **1. Upload Kit** | `apps/container-runtime/web/kit/drop-upload-kit.js` | `createDropUploadController`, `bindDropUploadZone`, `formatUploadBatchFeedback` | Recursive file & folder drag-and-drop (`webkitGetAsEntry` + fallback), 4-concurrent streaming upload, Pass 1 resume skip & Pass 2 SHA-256 instant dedup, optional presigned COS/OSS direct upload transport hook, and non-blocking `POST /projects/:id/intake-notify` hook. |
| **2. Storefront Engine** | `apps/container-runtime/web/kit/storefront-engine.js` | `createStorefrontEngine`, `normalizeStorefrontManifest`, `resolveStorefrontPreset`, `selectReturningUserState` | Declarative JSON-manifest-driven landing page (Hero, value props, showcase gallery, workflow steps, pricing preview, returning-user resume strip) with zero hardcoded `if (recipe === ...)` branches. |
| **3. Commerce & Entitlement Kit** | `apps/container-runtime/web/kit/commerce-kit.js` | `createCommerceKit`, `resolveCommerceCapabilities`, `selectEntitlementGateState`, `formatPlanCards`, `defineCommerceElements` | Server-capability-driven Billing & Monthly Plans modal, 3-layer waterfall Quota banner & meter, Account/Auth/Wallet drawer, and Organization Team Seats/Member Caps. Automatically hides all billing/compute chrome when `billing_credits` / `model_compute` are disabled. |
| **4. Canvas Plugin Registry** | `apps/container-runtime/web/kit/canvas-registry.js` | `createCanvasRegistry`, `registerCanvasPlugin`, `resolveCanvasPlugin`, `listCanvasPlugins`, `mountDefaultCanvasPlugins` | Formal pluggable Artifact Canvas registry unifying `doc-canvas`, `sheet-canvas`, `ops-canvas`, `media-preview`, and `text-data-preview`, plus 1-call custom plugin registration without editing core shell logic. |

---

## 2. 15-Minute New Vertical App Checklist

Follow these 5 steps to launch a brand-new vertical App (e.g., `legal-contract-v1`, `cad-review-v1`, or an internal approval workbench) while inheriting **90%+ of the UI with zero duplicate code**:

### Step 1 — Author the Declarative Recipe Manifest (`packages/container-protocol/src/recipes/<app>-v1.ts`)
- Define `branding`, `stages`, `agentProfile.specialists`, `spacePolicy`, `canvasPolicy`, `gatePolicy`, `intake`, and `primitives`.
- Toggle capabilities declaratively:
  - **Paid External SaaS App**: `billing_credits: { enabled: true }`, `pricingPolicy.billingMode: 'payg' | 'outcome_hybrid'`, `pricingPolicy.monthlyPlans: [...]`.
  - **Free Internal Ops / Approval Workbench**: `billing_credits: { enabled: false }`, `model_compute: { enabled: false }`, `spacePolicy.workspaceAccess: 'operator_shared'`, `canvasPolicy.storefrontEnabled: false`. Commerce Kit hides all wallet, plan, top-up, and quota chrome automatically.
  - **Invited Pilot / Manual-Release App**: Set `DELIVERY_RELEASE_MODE=manual_release` + `AI_ACCESS_GATE_MODE=allowlist_or_invite`. `selectEntitlementGateState` automatically unlocks invited 0-credit pilot guests while gating uninvited visitors.

### Step 2 — Pick Existing Canvas Plugins OR Register 1 Custom Plugin
- **Reuse built-in plugins**: Set `canvasPluginId` in your recipe (`'doc-canvas'`, `'sheet-canvas'`/`'sheet'`, or `'ops-canvas'`). Built-in `media-preview` (raster images, SVG excluded) and `text-data-preview` (CSV/JSON) are mounted automatically by `mountDefaultCanvasPlugins(workspaceCanvas)`.
- **Limit built-ins for a focused app**:
  ```js
  mountDefaultCanvasPlugins(workspaceCanvas, {
    pluginIds: ['doc-canvas', 'media-preview'],
  })
  ```
- **Add a custom 4th Canvas plugin without touching `workspace-canvas.js` or `app.js`**:
  ```js
  import { registerCanvasPlugin } from './kit/canvas-registry.js'

  registerCanvasPlugin({
    id: 'cad-blueprint-canvas',
    label: '图纸审阅画布',
    priority: 115,
    capabilities: ['blueprint_preview', 'pin_annotations'],
    primaryExtensions: ['.dxf', '.blueprint.json'],
    match({ file, recipe, capabilities }) {
      const name = String(file?.filename || '').toLowerCase()
      return name.endsWith('.dxf') || name.endsWith('.blueprint.json')
    },
    register(workspaceCanvas) {
      workspaceCanvas.registerViewer({
        id: 'cad-blueprint-viewer',
        pluginId: 'cad-blueprint-canvas',
        priority: 115,
        match: (file) => String(file?.filename || '').toLowerCase().endsWith('.dxf'),
        async mount(container, ctx) {
          const text = await ctx.fetchFileText(ctx.file.id)
          const el = document.createElement('pre')
          el.textContent = text
          container.replaceChildren(el)
          return { destroy() { container.replaceChildren() } }
        },
      })
    },
  })
  ```
  *(Tip: For single-viewer plugins, you can pass `mount(container, ctx)` directly on the plugin descriptor instead of writing `register(workspaceCanvas)`.)*

### Step 3 — Provide a Declarative Storefront Manifest (Optional)
- If `canvasPolicy.storefrontEnabled !== false`, supply your vertical's JSON manifest (`hero`, `valueProps`, `showcaseCards`, `workflowSteps`, `pricingPreview`, `ctaActions`) to `createStorefrontEngine(...)` via `web/kit/storefront-engine.js`. Zero custom landing-page DOM code required.

### Step 4 — Inherit Upload & Intake Flows Automatically
- All dropzones, folder pickers, 4-concurrent resumable uploads, SHA-256 dedup, presigned S3/COS/OSS direct uploads, and non-blocking `intake-notify` events flow through `web/kit/drop-upload-kit.js`.

### Step 5 — Verify Boundaries & Contracts
Run the standard verification pack before opening a PR:
```bash
npm run typecheck --workspace apps/container-runtime
npx vitest run apps/container-runtime/test/uikit-commerce-canvas.test.ts \
  apps/container-runtime/test/web-space-explorer.test.ts \
  apps/container-runtime/test/terminology-boundary.test.ts
node scripts/check-module-ownership.mjs --repo agentrouter-container --validate-registry
```

---

## 3. Commerce & Entitlement Kit Architecture

`web/kit/commerce-kit.js` guarantees **100% server/Store capability driven UI**:

```text
ContainerDefinition (primitives, pricingPolicy, spacePolicy)
        + Live Session (/me) + Billing (/billing/summary) + UsageSummary
                                    │
                                    ▼
              resolveCommerceCapabilities(definition, { billing, me })
              selectEntitlementGateState({ definition, me, project, billing, usageSummary })
              formatPlanCards({ plans, activeSubscription, creditsPerYuan, ... })
              selectQuotaSurfaceState / selectAccountSummary / selectTeamSeatsSummary
                                    │
          ┌─────────────────────────┴─────────────────────────┐
          ▼                                                   ▼
  Headless Controller                               Mountable DOM Adapters
  createCommerceKit({ initialState, transport })    + Optional Custom Elements
  (Vue / React / Nuxt reactive state + actions)     defineCommerceElements()
```

Key invariants enforced by the Kit:
1. **Zero vertical hardcoding**: Zero recipe IDs, zero hardcoded plan prices (e.g. no hardcoded `¥299`), and zero vertical-specific copy inside `web/kit/*`.
2. **Clean non-billing suppression**: When `billing_credits` is disabled (e.g. internal approval workbenches), `selectBillingTabs` returns `[]`, `renderUnifiedBillingModal` renders nothing, `renderQuotaBanner` hides `#quota-banner`, and `renderAccountSection` omits the wallet link.
3. **Asset-safety guarantee**: Even when quota is `blocked_insufficient_credits`, `blocked_member_limit`, or `blocked_hard_cap`, `selectEntitlementGateState(...).canDownloadAssets` remains `true` for non-purged projects — downloads, canvas preview, and exports are never locked.
4. **Invited pilot guest compatibility**: In `manual_release` projects, 0-credit invited guests remain unblocked (`quotaBlocked: false`, `showQuotaBanner: false`) while uninvited visitors receive a clean `invite_required` gate state.
5. **XSS-safe rendering**: All user, organization, plan, and manifest strings are rendered via `document.createElement` + `textContent` (never interpolated into `innerHTML`).

---

## 4. External Framework Embedding Boundary (`packages/app-kit` Ready)

All 4 Kits have **zero dependency on any frontend framework** and **zero circular imports**, making future extraction into an npm package (`@agentrouter/app-kit`) straightforward.

### Pattern A — Headless Controller in React / Vue 3 / Nuxt
Use the headless selectors and reactive controller directly inside your framework components:

```ts
// Vue 3 composable or React hook wrapper around Commerce Kit
import {
  createCommerceKit,
  resolveCommerceCapabilities,
  selectEntitlementGateState,
  formatPlanCards,
} from '@agentrouter/app-kit/commerce-kit'

const kit = createCommerceKit({
  initialState: { definition, me, billing, project, usageSummary },
  transport: {
    subscribeMonthlyPlan: (p) => fetch('/api/container/v1/billing/subscribe', { method: 'POST', body: JSON.stringify(p) }),
    redeemInviteCode: (code) => fetch('/api/auth/redeem-invite', { method: 'POST', body: JSON.stringify({ code }) }),
  },
})

const unsubscribe = kit.subscribe(({ capabilities, entitlement }) => {
  // Sync into Vue ref() or React setState()
})

const planCards = kit.getPlanCards()
const gate = kit.getEntitlementState()
```

### Pattern B — Drop-In Web Components (Zero Framework Glue)
Call `defineCommerceElements()` once at client boot (safe no-op during SSR) and drop standard Custom Elements into Vue, React, Nuxt, or plain HTML:

```js
import { defineCommerceElements } from '@agentrouter/app-kit/commerce-kit'

defineCommerceElements({ prefix: 'ar' })
// Registers: <ar-quota-banner>, <ar-billing-modal>, <ar-account-panel>, <ar-plan-grid>
```

```html
<ar-quota-banner id="quota"></ar-quota-banner>
<ar-plan-grid id="plans"></ar-plan-grid>
<script type="module">
  const plansEl = document.getElementById('plans')
  plansEl.data = { plans, activeSubscription, creditsPerYuan: 100 }
  plansEl.addEventListener('ar-select-plan', (e) => console.log('Selected:', e.detail.plan.id))
</script>
```
