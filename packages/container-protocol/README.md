# `@agentrouter-top/container-protocol`

Shared TypeScript + Zod v4 contract for **AI-Native Business Containers**, shared across the Container Runtime (`apps/container-runtime`), Customer Web UI, and local AI Agents (`@agentrouter-top/agent-bridge`).

> **Core architectural boundary**: Core modules (`catalog.ts`, `cards.ts`, `events.ts`, `domain.ts`, `bridge.ts`) are 100% domain-agnostic and contain zero document/bidding business logic. Example consumer app manifests (such as Product 2's `bid-delivery-v1` under `src/recipes/`) are pure declarative `ContainerDefinition` data.

## What's Inside

- `src/catalog.ts` — The 5 composable platform primitives (`frontdoor`, `sandbox_storage`, `collab_channel`, `billing_credits`, optional `model_compute`), machine-readable CNY credit pricing (`¥1 = 100 积分`), declarative `ContainerDefinitionSchema`, `validateContainerManifest()`, and `estimateContainerPricing()`.
- `src/cards.ts` — The 5 domain-agnostic interactive cards (`analysis_report`, `clarification_form`, `approval_gate`, `deliverable_bundle`, `vault_proposal`) and typed `CardResponseInputSchema`.
- `src/events.ts` — Unified monotonic cursor-ordered `ProjectEventSchema` (`text`, `milestone`, `card`, `card_response`).
- `src/domain.ts` — `Project`, `SandboxFile` (with `SafeRelativePathSchema`), `VaultProfile`, `VaultItem`, `CreditAccount`, `CreditHold`, `CreditLedgerEntry` (`grant`, `topup`, `hold`, `settle`, `release`), and exact credit/yuan converters (`CREDITS_PER_YUAN = 100`).
- `src/bridge.ts` — Agent Bridge Protocol (`ABP v1`) request/response contracts + companion Customer Container API schemas.
- `src/recipes/bid-delivery-v1.ts` — Example Consumer App Manifest #1 (Product 2: 文书工作外包站 — 标书交付配方).

## Checks

```bash
npm run check --workspace packages/container-protocol
```
