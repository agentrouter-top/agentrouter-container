---
name: modular-doc-engineering
description: >-
  Use when organizing, drafting, revising, or verifying medium/large (>=5 pages)
  or multi-deliverable (Word/PPT/Excel) work. Guides three first-principles:
  Vault vs Workspace separation, natural Single-Source-of-Truth decomposition
  with exclusive ownership, and minimal-blast-radius edits backed by native
  platform hard-check MCP tools.
---
# Modular Document Engineering — Three First-Principles

> **Core Mindset**: Let the project dictate its structure—never force a rigid folder tree. Keep references in the Vault, define shared truths once with exclusive unit ownership, edit with minimal blast radius, and enforce quality through native 0-token platform tools. **Restraint**: NEVER over-split small **1–3 page** docs; one clean source + direct render is enough.

## 1. Vault vs Workspace Separation
- Keep reusable reference materials, historical templates, standards, and reader personas in the Personal Vault (`shared_customer`, `shared_studio`, or Vault references) and link/reference them rather than duplicating raw reference dumps inside the project root.
- Quietly propose durable client learnings, verified terminology, and reusable assets back via `container_propose_vault`.

## 2. Single Source of Truth + Exclusive Ownership (Anti-Repetition)
- For medium/large (**≥5 pages**) or multi-deliverable (**Word / PPT / Excel**) tasks, choose the **natural modular decomposition** for that domain—chapters, bid scoring items, Excel sheets, audit workpapers, legal clauses, or screenplay scenes. (A tree like `00-facts / modules / assemblies` is only one optional illustrative example, never a mandatory schema.)
- Define volatile shared truths (official names, numbers, dates, scope counts, system lists, SLAs) once so updates propagate consistently without cross-section drift.
- Give each unit exclusive ownership of its topic (`owns`) so sibling units only reference it briefly (`refs_only`) without re-expanding or repeating the same system/entity lists across adjacent entries.
- Split parallel authoring along natural unit seams (~100–400 lines per unit) with `expectedSha256` optimistic locks so concurrent edits stay collision-free and reviewer annotations round-trip cleanly to the owning source unit.

## 3. Minimal-Blast-Radius Edits + Platform Hard-Check Tools
- Treat exported `.docx` / `.pptx` / `.xlsx` / `.pdf` binaries as compiled outputs where possible; when modifying an existing client template, mutate ONLY the target unit or sheet so untouched content stays pristine.
- **Before final prose handover**: run native `container_doc_lint` on your draft file(s) or folder(s) for domain-neutral structural checks (unresolved `TODO`/`TBD`/`{{...}}` placeholders, adjacent-item entity-list repetition, and high N-gram semantic overlap), and strip unsolicited clunky examples ungrounded in client evidence. Taste/word bans (such as avoiding `依托`/`做实`/`画像` for plain engineering audiences) belong in the Audience Persona or optional project `.doc-ci.json`, NOT hardcoded in the platform baseline.
- **Whenever editing an existing multi-sheet `.xlsx` template**: run native `container_xlsx_preserve_sheets` (`mode: "restore"` with `verifyAfterRestore: true`, or `mode: "verify"`) specifying `preserveSheets` or `modifiedSheets` so untouched sheets retain 100% lossless OOXML merged-cell fills/borders, `<sheetProtection>`, styles, and text.
- **Optional Project Regression Rules (`.doc-ci.json`)**: Whenever a customer corrects a recurring preference ("don't use word X", "allow term Y", "never touch sheet Z"), record it in an optional lightweight `<sandbox>/.doc-ci.json` (`forbiddenTerms`, `allowedTerms`, `glossary`, `maxAdjacentOverlap`, `minRepeatedEntities`, `preserveXlsxSheets`) auto-loaded by both tools—and silently propose cross-project rules for the customer's Vault/Persona via `container_propose_vault`.
