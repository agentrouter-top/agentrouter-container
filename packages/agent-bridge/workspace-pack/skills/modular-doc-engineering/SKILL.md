---
name: modular-doc-engineering
description: >-
  Use when organizing, drafting, assembling, revising, or verifying medium/large
  (>=5 pages) or multi-deliverable (Word/PPT/Excel) work. Guides the 4-layer
  modular architecture: read-only Vault links, non-rigid modular sources with
  Audience Persona cards, native deterministic assembly, and declarative
  project-level Document CI (.docci.json / .doc-ci.json).
---
# Modular Document Engineering — 4-Layer Architecture & First-Principles

> **Core Mindset**: Let the project dictate its structure—never force a rigid folder tree or global word blacklist. Link references read-only from the Vault, anchor an Audience & Evaluator Persona before drafting, assemble deterministically with native tools, and gate publishing via project-owned CI. **Restraint**: NEVER over-split small **1–3 page** docs; one clean source + direct render is enough.

## 1. Vault vs Workspace Separation (Layer 1: Read-Only Links)
- Keep reusable references, historical templates, standards, and personas in Personal Vault (`shared_customer`, `shared_studio`, or Vault items) and bind them read-only via `vault-links.json` + `ref://vault/<id>` citations rather than copying raw dumps into mutable project files.
- Track each reference's `authority` (`official_issued` / `reference_only` / `internal_draft`) so unissued drafts are never cited as official basis; quietly propose durable learnings back via `container_propose_vault`.

## 2. Single Source of Truth + Exclusive Ownership + Audience Persona (Layer 2)
- For medium/large (**≥5 pages**) or multi-deliverable tasks, choose the **natural modular decomposition** for that domain (chapters, bid items, Excel sheets, audit workpapers, legal clauses). An optional `doc-project.json` declares arbitrary `sources[]`, shared `facts`, and the **Audience & Evaluator Persona (`目标群体洞悉卡`)** (target reader, evaluators, decision criteria, tone, business red lines) bound to both drafting and CI.
- Define volatile shared truths (official names, numbers, dates, scope counts, SLAs) once and give each unit exclusive topic ownership (`owns` / `refsOnly`) so sibling units never re-expand or contradict each other.
- Split parallel authoring along natural unit seams (~100–400 lines) with `expectedSha256` optimistic locks so concurrent edits stay collision-free.

## 3. Native Build & Transform Tooling (Layer 3 — Zero Throwaway Scripts)
- **Deterministic Assembly (`container_doc_assemble`)**: Stitch modular sources from `doc-project.json` (or explicit `sources[]`), interpolate `{{fact.*}}`, resolve `ref://vault/<id>` citations, auto-render stale/missing `{{diagram:path/to/spec.diagram.json}}` visuals, and emit a build manifest with SHA-256 lineage and line source maps.
- **Visual Distillation & Auto-Diagramming (`container_doc_diagram`)**: Render declarative JSON specs (`flowchart`, `gantt`, `matrix`, `org_roadmap`) into CJK-safe standalone `.svg` + editable `.mmd` Mermaid companions with color-blind-safe executive palettes (`executive_blue`, `slate_editorial`, `emerald_ops`, `warm_proposal`)—zero external scripts or Chinese text clipping.
- **Untouched Excel Sheet Fidelity (`container_xlsx_preserve_sheets`)**: Whenever editing a multi-sheet `.xlsx` template, run `mode: "restore"` (`verifyAfterRestore: true`) or `mode: "verify"` specifying `preserveSheets` or `modifiedSheets` so untouched sheets keep 100% lossless OOXML styles, merges, `<dataValidations>`, and `<sheetProtection>`.

## 4. Declarative Project Document CI & Pre-Publish Gate (Layer 4)
- **Ad-hoc Structural Lint (`container_doc_lint`)**: Run 0-token domain-neutral structural checks (unresolved `TODO`/`TBD`/`{{...}}`, adjacent entity repetition, N-gram overlap) with zero hardcoded platform blacklists.
- **Project-Owned CI Suite (`.docci.json` / `.doc-ci.json` + `container_doc_ci_run`)**: Declare opt-in composable rules (`no_duplicate_blocks`, `required_sections`, `terminology_consistency`, `numeric_consistency`, `no_placeholder_tokens`, `vault_ref_integrity`, `audience_persona_check`, `custom_regex`).
- **Pre-Publish Gate**: `container_publish_deliverables` automatically runs `.docci.json` when present—blocking on `error` findings unless an explicit audited `bypassCiReason` is supplied, and passing `warn` findings with a structured report.
