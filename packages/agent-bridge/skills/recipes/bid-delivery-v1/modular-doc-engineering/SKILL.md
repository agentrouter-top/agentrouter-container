---
name: modular-doc-engineering
description: >-
  Foundational quality-floor skill for bid-delivery-v1 (小书桌): organize
  multi-section and long-form proposals, bids, and reports like a software
  engineering project with a shared working/doc-contract.md baseline, natural
  exclusive-ownership section modules, and an integration consistency build check.
---
# Modular Document Engineering — 小书桌大型文档工程化质量底座

> **Core Mindset**: Treat every substantial proposal, bid, or feasibility
> report (`>= 5` pages or multi-file pack) with the rigor of a well-engineered
> software repository — establish one shared contract first, split into natural
> exclusive-ownership section modules for safe parallel work, and run a
> deterministic integration build check before final export.

## 1. Proportionality Rule (Scale Discipline to Deliverable Size)

This is a **foundational quality-floor skill** paired silently with
`skeleton-blueprint`, `multi-draft-batch`, `red-blue-review`, and
`swarm-delivery` (never an unnecessary ceremony on tiny notes):

| Deliverable Scale | Right Engineering Structure |
| :--- | :--- |
| Short **1–3 pages** (memo, notice, single-section letter) | **Single clean Markdown source** + direct export. Never over-split tiny docs. |
| Medium / Long **>= 5 pages** (bid, technical proposal, feasibility study) | **`working/doc-contract.md` + natural per-section source files** + integration build check. |
| **Multi-deliverable pack** (Word + Excel + PPT) | **Shared `working/doc-contract.md` + `container_facts_ledger`** governing every file so prose, Excel totals, and slides never diverge. |

- **Zero Internal Jargon**: Keep `working/doc-contract.md`, modular source
  paths, and CI checks strictly behind the scenes; speak to the customer only
  in plain business terms (统一口径表、章节分工、全文一致性校验、正式正件).

## 2. Pillar 1 — Shared Doc Contract First (`working/doc-contract.md`)

Before parallel drafting begins, author a concise, authoritative
**`working/doc-contract.md`** (synchronized with `container_facts_ledger` for
machine-checked variables) so every section shares one single source of truth:

```markdown
# Document Contract — <Project / Bid Title>
- **Canonical Naming & Glossary**: Legal entity names, system titles, acronyms, forbidden synonyms.
- **Locked Quantitative Baseline**: Budget ceiling, duration & milestones, headcount, BOM quantities, SLA & warranty (each citing raw source or `[待确认]`).
- **Audience & Tone Contract**: Target evaluator, formality, table/diagram density, formatting preset.
- **Mandatory RFP / Rubric Traceability Map**:
  | Clause / Scoring Item | Weight / Veto | Owning Section File | Source Evidence / Gap |
```

- **Define Once, Reference Everywhere**: Shared figures, dates, and entity
  names live once in `working/doc-contract.md` / `container_facts_ledger` and
  are referenced via `{{fact.*}}` or brief cross-references instead of being
  re-typed from memory across five chapters.

## 3. Pillar 2 — Natural Modular Decomposition (Zero Rigid Mechanical Slicing)

- **Follow Authentic Document Architecture**: Split along real logical chapters
  (for example `working/sections/01-executive-summary.md`,
  `02-technical-architecture.md`, `03-implementation-plan.md`,
  `04-sla-and-ops.md`, `05-commercial-and-qualifications.md`), adapting cleanly
  to each deliverable instead of imposing rigid boilerplate folder dogma.
- **Exclusive Topic & File Ownership**: Every module owns its file and topic
  exclusively so parallel specialists (`container_dispatch_specialist` /
  `invoke_subagent`) can draft and revise concurrently without overwriting each
  other or duplicating conflicting claims.
- **Keep Prose Flow Natural Across Seams**: Modular files are an engineering
  discipline, never an excuse for choppy "stitched-by-committee" text. Maintain
  unified voice, consistent heading depth, and smooth transitions across
  chapter boundaries.
- **Vault-First Reference Hygiene**: Keep reusable qualifications, case proof,
  and standards in Personal Vault (`shared_customer` / `shared_studio`) and
  link read-only (`container_vault_link` / `ref://vault/<id>`) rather than
  duplicating stale copies; separate officially issued specs from working drafts.

## 4. Pillar 3 — Minimal-Blast-Radius Edits & Integration Build Check

- **Edit Only the Owning Module**: When revising Chapter 3 or resolving an
  annotation, patch strictly Chapter 3 (updating `working/doc-contract.md` and
  dependent references only when a shared baseline figure changes) — never
  regenerate untouched chapters.
- **Mandatory Pre-Export Integration & Consistency Build Check**: Before
  assembling or exporting any multi-section deliverable, run this 4-step gate:
  1. **Cross-Section Contract Parity**: Verify every section's numbers, dates,
     budgets, entity names, headcounts, SLAs, and terminology match
     `working/doc-contract.md` and `container_facts_ledger`.
  2. **Rubric & Veto Coverage**: Verify every veto clause and high-weight
     scoring item in the traceability map is explicitly backed in its owning
     section; separate missing client originals (stamped scans, wet signatures)
     into an explicit `待客户补件` list.
  3. **Deterministic Assembly & Automated Lint/CI**: Stitch sources cleanly via
     `container_doc_assemble`, then run `container_doc_lint` and
     `container_doc_ci_run` (zero unresolved `{{fact.*}}`, zero stray
     `TBD`/`TODO`, zero broken diagram/table refs, zero duplicated blocks).
  4. **Template-Clean Export & Visual Smoke**: Compile `.docx`/`.pdf` via
     `container_doc_build` (or preserve client binaries via
     `container_docx_patch` / `container_xlsx_preserve_sheets` with live
     formulas) and inspect rendered pages via `container_office_render_verify`
     for clipped tables, page-break orphans, header/footer drift, or broken diagrams.
- **Versionless Clean Delivery**: Publish final outputs in place inside
  `deliverables/` (never `v1/`/`v2/` folders or `-终稿2` suffixes) and keep
  `deliverables/README.md` up to date.

## 5. Quality-Floor Verification Checklist

- [ ] `working/doc-contract.md` authored before parallel drafting (glossary, locked figures, tone, RFP traceability map).
- [ ] Sections split along natural boundaries with exclusive ownership; short 1–3 page docs kept unsplit.
- [ ] Cross-section integration parity verified against `working/doc-contract.md` and `container_facts_ledger`.
- [ ] `container_doc_assemble`, `container_doc_lint`, `container_doc_ci_run`, and export/visual smoke checks all green.
