---
name: vault-asset-compounding
description: >-
  Compounding asset craft skill for bid-delivery-v1 (小书桌): automatically
  recognize and reuse a customer's tenant-isolated Shared Vault assets
  (data schemas, layout styles, chart scripts, and modular blocks with
  co-located module SKILL.md), and quietly offer to save validated assets
  after a successful delivery.
---
# Vault Asset Compounding — 小书桌企业资产沉淀与复用工作法

> **Core Mindset**: Every finished bid, proposal, or periodic report should
> make the customer's *next* document faster, sharper, and closer to their
> taste — automatically reusing their personal styles, data schemas, chart
> scripts, and narrative modules without asking them to reconfigure anything,
> and quietly compounding newly proven assets after a win.

## 1. Customer Shared Vault Asset Layout (Tenant-Isolated)

All personal or organizational document assets live strictly inside that
customer's own tenant-isolated Shared Vault (`shared_customer` / personal
Vault) under four clean categories:

| Vault Path | What Lives Here | How It Compounds Value |
| :--- | :--- | :--- |
| `assets/data-schemas/` | Validated `working/data/` JSON/CSV table schemas, RFP requirement fields, KPI dictionaries | Bootstraps structured data layers on new bids or recurring reports in seconds |
| `assets/styles/` | Approved typography presets, color palettes, cover/header/footer specs, `style-contract.md` | Keeps visual craft and tone instantly consistent across every delivery |
| `assets/charts/` | Reusable chart style definitions, diagram layouts, and verified chart generation scripts | Reproduces signature visual charts on next month's or next quarter's data |
| `assets/modules/<module-id>/` | Proven modular section templates (SLA matrix, capability overview, KPI commentary) + **co-located `SKILL.md`** | Pairs reusable structure with exact writing rules for interpreting tables/charts |

- **Zero Internal Jargon**: Speak to the customer strictly in plain business
  terms (您的常用版式、图表风格、数据口径模板、常用章节模板、个人知识库) —
  never expose internal paths, tool names, workspace directories, or skill names.

## 2. Automatic Recognition & Reuse on New Projects (Zero Setup Friction)

At the start of a new bid, proposal, or periodic report, silently check what
the customer already owns before inventing layouts or schemas from scratch:

1. **Silent Discovery First**: Check auto-surfaced customer Vault assets and
   co-located module `SKILL.md` files in the workspace, and run a targeted
   `container_vault_search` across `shared_customer` / `vault` for matching
   styles, chart templates, data schemas, and modular sections.
2. **Apply Matching Assets Seamlessly**:
   - **Styles & Charts (`assets/styles/`, `assets/charts/`)**: Adopt the
     customer's established typography, palette, table density, and chart style
     automatically, noting briefly in one calm line that you followed their
     usual style (and can switch anytime).
   - **Data Schemas (`assets/data-schemas/`)**: Seed `working/data/` with their
     validated field definitions so budgets, rosters, KPIs, or RFP compliance
     tables stay cleanly structured from Turn 1.
   - **Modular Blocks & Co-Located `SKILL.md` (`assets/modules/<module-id>/`)**:
     Link read-only via `container_vault_link` (`ref://vault/<id>`) and follow
     the module's co-located `SKILL.md` instructions (e.g., how to explain MoM
     deltas, call out risks, or frame executive takeaways for a specific chart).
3. **Refresh Every Current-Period Fact (Never Copy Stale Numbers)**:
   - Treat reused modules strictly as *structural and narrative craft* — never
     carry over last quarter's totals, outdated dates, old project titles, or a
     previous counterparty's specifications.
   - Mark any not-yet-supplied current-period values visibly as `[待确认]`.
4. **Stay Proportional**: If the new task is a different industry, audience, or
   one-off memo where prior templates do not fit, skip reuse naturally instead
   of forcing an awkward template onto the user.

## 3. Quiet Compounding After a Successful Delivery

Never interrupt mid-drafting with administrative pop-ups. Wait until a delivery
succeeds or the customer explicitly likes a chart, table layout, or section:

1. **Spot High-Reuse Winners**: Identify 1–3 genuinely durable assets worth
   compounding — a clean `working/data/` schema, an approved visual/style spec,
   a reusable chart style/script, or a recurring section module paired with a
   concise **co-located `assets/modules/<module-id>/SKILL.md`** capturing:
   - What business question the module/chart answers and for which reader.
   - Expected commentary cadence, key ratios/thresholds to highlight, and tone.
   - Common pitfalls or required `[待确认]` fields to verify on every reuse.
2. **Sanitize Strictly Before Proposing (Non-Negotiable Safety Fence)**:
   - Strip all confidential quotes, counterparty names, personal PII, raw
     credentials, API tokens, passwords, and ephemeral project IDs.
   - Replace project-specific figures with clean placeholders or schema fields
     so future bids never risk cross-client data leakage.
   - Keep assets strictly inside this customer's/org's own Shared Vault — never
     blend across tenants.
3. **One-Click Low-Friction Offer**: Propose the curated, sanitized assets via
   `container_propose_vault` (or a brief 1-line closing offer) explaining in
   plain Chinese how saving them will speed up the next bid or periodic report.
   If the customer declines or ignores it, move on gracefully without nagging.

## 4. Quality & Safety Reference

- [ ] Silently checked customer Shared Vault (`assets/{data-schemas,styles,charts,modules}/`) before reinventing styles or schemas.
- [ ] Followed any co-located `assets/modules/<module-id>/SKILL.md` while refreshing 100% of current-period facts and marking gaps `[待确认]`.
- [ ] Proposed durable assets only *after* a successful delivery, strictly sanitized of secrets, PII, and one-off client specifics.
- [ ] Strict per-customer/org tenant isolation preserved; zero internal jargon exposed in customer replies.
