---
name: doc-build-and-qa
description: >-
  Use before compiling or handing over document deliverables. Guides objective
  pre-delivery verification: red-line compliance checks, cross-module fact and
  data parity, independent evidence-backed review, clean template-styled
  compilation with live formulas and traceability, and visual/format smoke checks.
---
# Document Build & QA — Objective Verification & Export

> **Core Mindset**: Verify accuracy, compliance, and formatting *before* final export rather than patching broken binaries afterward. Keep QA objective, evidence-backed, and proportional to deliverable stakes.

## 1. Objective Pre-Delivery Checks

- **Governance & Red-Line Compliance**: Verify against extracted client rules (`01-specs/` — mandatory sections, required tables, sign-off blocks, veto clauses). Separate text/data fixes from missing client-supplied originals (stamped scans, wet signatures, live screenshots) in an explicit action list.
- **Cross-Module Data & Terminology Parity**: Confirm every shared variable (`{{fact.*}}`) resolves cleanly with zero `TBD`/`TODO` placeholders; cross-check numbers, dates, budgets, scope counts, topologies, SLAs, and official names against `00-facts/`; sweep for template leftovers and blank table cells.
- **Honest Traceability**: Anchor material claims and defect closures to verified source evidence and report unresolved gaps honestly (`BLOCKER` / `MAJOR` / `MINOR`).

## 2. Independent Evidence-Backed Review (Final Gate for Substantial Deliverables)

- **Uninvolved Checker**: For substantial deliverables at the final pre-delivery gate, run an uninvolved reviewer against raw `00-facts/`, pinned reader expectations (`00-facts/audience-persona.md`, `00-facts/style-contract.md` when present), and the candidate draft.
- **Evidence-Backed Defects Only**: Audit factual traceability, audience/format fit (preserving dense tables or formal layouts when expected), candor (zero hollow buzzwords), red-line/cross-chapter contradictions, and delivery readiness.
- **Bounded Execution**: Fix genuine `BLOCKER`/`MAJOR` defects in 1–2 focused rounds (zero nitpick loops; skip on minor localized edits). Propose repeatable non-PII domain blind spots via `container_persona_upsert` when valuable.

## 3. Clean Compilation & Final Format Smoke Check

- **Deterministic Export**: Resolve shared facts, inline shared tables, render diagrams cleanly, apply the client's formatting template (typography, margins, repeating headers, TOC/page numbers), use live Excel formulas (`SUM`/`COUNTIF`) over hardcoded totals, and preserve source-map traceability.
- **Visual & Safety Inspection**: Inspect rendered `.docx` / `.xlsx` / `.pdf` outputs before handover for broken layouts, clipped tables, mojibake, broken diagrams, credentials, or internal engineering jargon. Never publish or broadcast externally without explicit authorization.
