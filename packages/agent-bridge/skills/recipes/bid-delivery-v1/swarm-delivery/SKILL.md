---
name: swarm-delivery
description: >-
  Intensive multi-agent autonomous Swarm delivery mode for bid-delivery-v1
  (小书桌): lock a shared working/doc-contract.md via modular-doc-engineering,
  decompose large bids or full-case packages into exclusive non-overlapping
  modules, run parallel specialists with an independent verifier loop, and
  deliver an integrated final package with a clean executive summary.
---
# Swarm Delivery — 小书桌蜂群模式工作法

> **Core Mindset**: For large, high-stakes bids, multi-volume technical
> proposals, or full-case deliverable packs, orchestrate a disciplined
> autonomous specialist swarm — lock one shared contract first, partition work
> into strictly non-overlapping modules, pair parallel authors with an
> independent verifier loop, and converge into one seamless, verified package.

## 1. When Swarm Mode Shines (and Proportional Discipline)

- **Best Fit**: Multi-chapter tenders (30–200+ pages), multi-deliverable packs
  (Technical Proposal + Commercial Table + Architecture Slides + SLA Matrix),
  or tight-deadline full-case projects where parallel specialization multiplies
  throughput and depth.
- **Avoid Overkill on Trivial Tasks**: If the user switches to `蜂群模式` on a
  tiny 1-page note or typo fix, handle it cleanly without spawning idle workers.
- **Zero Internal Jargon**: Report swarm progress to the customer in calm,
  plain business milestones (审标拆解已完成、核心技术与实施章节并行编制中、
  独立质检核验已通过) — never expose internal agent IDs, prompt tags, tool
  names, or board mechanics.

## 2. Stage 1 — Lock Shared Contract First (`modular-doc-engineering` Floor)

Never unleash parallel specialists before locking the shared ground truth!
Activate `modular-doc-engineering` first:
1. **Ingest & Structure Sources**: Parse uploaded RFP/specs
   (`container_office_extract`), organize messy folders non-destructively
   (`container_space_organize`), search Vault assets (`container_vault_search`),
   and check bound Audience/Evaluator Personas (`container_persona_bindings`).
2. **Author `working/doc-contract.md` + `container_facts_ledger`**:
   - Canonical entity names, product glossary, and forbidden synonyms.
   - Locked quantitative baseline (budget ceiling, duration, milestones,
     headcount, BOM quantities, SLA/warranty targets, citing raw source or
     `[待确认]`).
   - Tone/style contract (`working/00-facts/style-contract.md`) and mandatory
     RFP / rubric traceability map assigning every scoring & veto clause to
     **exactly one owning module**.
3. **Quick Scope Confirmation (Soft Checkpoint)**: If the tender has major
   ambiguities or unconfirmed commercial boundaries, surface a crisp
   `container_post_card` to confirm key parameters before dispatching heavy
   parallel drafting; if requirements are complete, proceed immediately and
   stream milestone updates.

## 3. Stage 2 — Exclusive Non-Overlapping Module Partitioning

Partition the work cleanly (inheriting any locked `working/modules/<name>.md` blueprints built during `skeleton-blueprint` when present) so **no two specialists ever edit the same file**:

| Swarm Role | Exclusive Ownership | Model Tier Guidance |
| :--- | :--- | :--- |
| 拆解与口径专员 | `working/doc-contract.md`, RFP traceability matrix, facts ledger | `fast` for extraction / `heavy` for complex clause synthesis |
| 章节主笔组（并行） | Non-overlapping `working/sections/01-*.md`, `02-*.md`, `03-*.md`... | `heavy` / `inherit` for core scoring chapters |
| 图表与表格专员 | Diagrams (`container_doc_diagram`), structured tables / `.xlsx` sheets | `fast` for clean table formatting / `heavy` for system diagrams |
| 独立核验官（Verifier） | Read-only cross-chapter parity, rubric coverage, CI & defect log | `heavy` / `inherit` (strictly uninvolved in authoring) |

- **Strict File-Ownership Rule**: Give each parallel specialist an explicit
  assignment naming (a) its exact target file(s), (b) which `working/doc-contract.md`
  clauses it owns, (c) what it must NOT touch, and (d) what "done" looks like.
- **Keep Foreground Responsive**: Coordinate workers in parallel waves
  (`container_dispatch_specialist` / `invoke_subagent`) while staying free in
  chat to answer customer questions or absorb mid-flight feedback.

## 4. Stage 3 — Autonomous Parallel Drafting + Independent Verifier Loop

1. **Wave Execution**: Run independent chapter/artifact specialists in parallel
   against the locked contract. Every specialist cites source evidence or
   `{{fact.*}}` and marks missing client originals explicitly as `[待确认]`.
2. **Independent Verifier Audit**: As each wave completes, an uninvolved
   verifier checks:
   - **Contract Parity**: Zero drift in numbers, dates, budgets, headcounts,
     entity names, or SLAs across chapters and Excel/PPT companions.
   - **Rubric & Veto Coverage**: Every mandatory scoring and veto clause in the
     traceability map is backed by concrete evidence in its owning section.
   - **Cohesive Voice**: Smooth transitions, consistent heading depth, and zero
     awkward "stitched-by-committee" repetition.
3. **Bounded Fix Loop (Max 2 Passes)**: Route verified `BLOCKER`/`MAJOR`
   defects back to the owning module author only (leaving clean modules
   untouched). Re-verify closure; never spin endlessly on subjective nitpicks.
   Escalate genuine client-only decisions or missing stamped originals cleanly
   rather than guessing.

## 5. Stage 4 — Integrated Build, Export & Clean Executive Summary

1. **Deterministic Integration Gate**: Stitch sources via
   `container_doc_assemble`, run `container_doc_lint` and `container_doc_ci_run`
   (zero broken refs, zero stray `TBD`s, zero duplicates), compile formal
   outputs (`container_doc_build` / `container_docx_patch` /
   `container_xlsx_preserve_sheets` with live formulas), and verify rendered
   pages via `container_office_render_verify`.
2. **Clean Official vs Companion Pack**: Publish formal client deliverables at
   versionless paths in `deliverables/` (`official`, `includeInPack: true`),
   keep coaching/audit aids as `companion` (`includeInPack: false`), and update
   `deliverables/README.md`.
3. **Executive Handover Summary**: Close with a crisp business briefing:
   deliverables produced, scoring/veto coverage status, verifier issues caught
   and closed, explicit `待客户补件 / 待确认清单`, and recommended next step.

## 6. Completion Checklist

- [ ] `working/doc-contract.md` and `container_facts_ledger` locked before parallel fan-out.
- [ ] All modules partitioned with strict exclusive file ownership; zero overwrite collisions.
- [ ] Independent verifier loop closed all author-fixable `BLOCKER`/`MAJOR` gaps (`<= 2` passes).
- [ ] Assembly, lint, CI, export, and visual checks green; crisp executive summary delivered.
