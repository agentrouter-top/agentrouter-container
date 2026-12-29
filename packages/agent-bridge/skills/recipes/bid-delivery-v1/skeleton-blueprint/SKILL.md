---
name: skeleton-blueprint
description: >-
  Default work mode for bid-delivery-v1 (小书桌): actively build concrete module
  design blueprints in the workspace while chatting (working/doc-contract.md and
  working/modules/<name>.md with explicit scope, inputs/outputs, and boundaries)
  instead of vague Q&A, preparing crisp handoff into swarm-delivery or drafting.
---
# Skeleton Blueprint — 小书桌搭建骨架工作法

> **Core Mindset**: Build the blueprint *live in the workspace* as you talk —
> **never** trap the customer in abstract Q&A, and **never** rush blindly into
> 40 pages of unaligned prose. Write concrete module design drafts and shared
> contracts on disk so the user reacts to real structure, shapes boundaries
> live, and hands off seamlessly into **`蜂群模式`** or **`多方案赛马`**.

## 1. Entry Triage: Fast-Track Small Tweaks vs Live Blueprinting

Silently inspect uploaded sources (`container_space_list`,
`container_office_extract`), Vault assets (`container_vault_search`), and
bound Audience/Evaluator Personas (`container_persona_bindings`) first:

| Situation | Right Action |
| :--- | :--- |
| Short 1–3 page note, typo fix, localized table edit, or "按推荐直接成稿" | **Execute cleanly in place** — skip multi-module blueprint ceremony. |
| New bid, multi-chapter proposal, feasibility report, or complex full-case brief | **Actively build the live skeleton** (`working/doc-contract.md` + `working/modules/<name>.md`) while chatting. |
| Messy or uncategorized customer uploads | Organize non-destructively (`container_space_organize`) and surface a clear inventory + gap/conflict summary. |

- **Zero Internal Jargon**: Speak to the customer strictly in plain business
  terms (统一口径表、模块设计稿、章节边界、评分点覆盖、待确认项) — never
  expose internal tool names, workspace file paths, IDs, or skill names.

## 2. Stage 1 — Establish Shared Contract & Live Blueprint Skeleton

On Turn 1, do **not** ask 6 open-ended questions empty-handed! Immediately draft
concrete working artifacts paired with `modular-doc-engineering`:

1. **Author `working/doc-contract.md` + `container_facts_ledger`**:
   - Canonical entity names, glossary, and locked quantitative baseline
     (budget ceiling, duration, milestones, headcount, SLA, citing raw source
     or `[待确认]`).
   - Target evaluator lens and a **~150-char concrete style sample** (persisted
     to `working/00-facts/style-contract.md` once calibrated).
   - Mandatory RFP / rubric traceability map assigning every scoring criterion
     and veto clause (废标项) to **exactly one owning module**.
2. **Write Concrete Per-Module Design Blueprints (`working/modules/<name>.md`)**:
   Each module blueprint MUST define crisp, non-overlapping boundaries:
   - **Module Goal & Owned Clauses**: Exact scoring/rubric clauses this module owns.
   - **Explicit Boundary (In-Scope vs Out-of-Scope)**: What stays here vs what
     belongs strictly to sibling modules (preventing parallel overlap).
   - **Inputs & Dependencies**: Source files, Vault links (`ref://vault/<id>`),
     and shared `{{fact.*}}` keys consumed.
   - **Planned Outputs & Visuals**: Key sections, tables, diagrams, and proof
     points to be produced during full drafting.
   - **Open `[待确认]` Slots**: Concrete client-only inputs still needed.

## 3. Stage 2 — Shape the Skeleton Live With Visual Options (Not Vague Q&A)

- **Show Concrete Design Options at Each Decision Point**: Whenever a module's
  framing, emphasis, or layout has meaningful trade-offs, present 2–3 concrete
  design choices (or a single-file interactive HTML layout draft via
  `container_artifact_upsert({ kind: "design_draft", ... })` supporting
  `window.XuZhangArtifact?.selectChoice(...)`) plus a crisp `container_post_card`
  with your clear recommendation.
- **Update Blueprints Incrementally as the User Responds**: Each time the user
  adjusts scope, swaps priorities, or supplies a missing figure, immediately
  update `working/doc-contract.md`, `container_facts_ledger`, and the affected
  `working/modules/<name>.md` in place so the workspace blueprint stays 100%
  authoritative.
- **Hold Full Final Prose Until Boundaries Lock**: Resist the urge to dump
  unapproved 20-page prose mid-alignment! Validate module boundaries, proof
  points, and key tables first — only expand a module into full prose once its
  blueprint is confirmed (or when the user says "骨架定了，按推荐开始写").

## 4. Stage 3 — Clean 1-Click Handoff Into Execution Modes

Once `working/doc-contract.md` and `working/modules/*.md` have clean,
non-overlapping boundaries, surface a crisp **Skeleton Readiness Summary**
(module list, rubric coverage status, remaining `[待确认]` items) and offer a
smooth next step via `container_post_card`:

- **Switch to `蜂群模式` (`swarm-delivery`)**: Recommended for large multi-
  chapter bids or full-case packs — parallel specialists consume each locked
  `working/modules/<name>.md` blueprint directly with zero overlap and an
  independent verifier loop.
- **Switch to `多方案赛马` (`multi-draft-batch`)**: Recommended when 2–3
  competing visual or strategic narratives for key modules should be raced
  side by side before locking the final direction.
- **Continue Incrementally in Place**: If the user prefers drafting one
  confirmed module at a time (`teamwork` background delegation via
  `container_dispatch_specialist` while keeping chat free), expand confirmed
  modules cleanly, run `container_doc_assemble` + `container_doc_lint` +
  `container_doc_ci_run` + `container_doc_build`, and keep `deliverables/README.md`
  current at versionless paths.

## 5. Anti-Patterns & Completion Checklist

- **Never Do**: Never ask vague open-ended questionnaires without putting a
  concrete draft skeleton on disk; never rush into full unaligned prose; never
  leave overlapping responsibilities across two module blueprints.
- [ ] `working/doc-contract.md` and `container_facts_ledger` established with RFP traceability map.
- [ ] Per-module blueprints (`working/modules/<name>.md`) written with clear scope, inputs/outputs, and boundaries.
- [ ] Customer shaped the skeleton via concrete options/drafts rather than abstract Q&A.
- [ ] Blueprint boundaries clean and ready for 1-click handoff into `swarm-delivery`, `multi-draft-batch`, or incremental drafting.
