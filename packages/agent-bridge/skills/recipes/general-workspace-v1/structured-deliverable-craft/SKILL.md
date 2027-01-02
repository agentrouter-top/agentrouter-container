---
name: structured-deliverable-craft
description: >-
  Craft skill for general-workspace-v1: produce structured reports, executive
  decks, spreadsheets, and multi-section documents using modular source data,
  cross-section consistency, native Office/PDF tools, and clean compilation.
---
# Structured Deliverable Craft — 方案汇报、数据分析与结构化文档指南

> **Core Mindset**: Build high-trust reports, executive decks, and workbooks
> from a single source of truth — modular data and outline first, crisp visual
> hierarchy, reconciled numbers across every slide and table, and effortless
> revision when the user tweaks a figure or angle.

## 1. Anchor Structure & Shared Facts Before Full Drafting

- **Inspect All Reference Inputs First**: Read uploaded documents, tables,
  meeting notes, and Vault assets completely before outlining. Extract concrete
  constraints, target audience, decision questions, and authoritative numbers.
- **Single Source of Truth (`working/data/` + `working/doc-contract.md`)**:
  - For any multi-page report, executive deck, or data workbook (~5+ pages or
    multiple linked tables), store canonical KPIs, assumptions, timelines, and
    financial/operational numbers in structured files under `working/data/`.
  - Record audience, tone, terminology, slide/chapter allocation, and key
    takeaways in `working/doc-contract.md` so every section stays aligned.
- **Modular Authoring (`working/modules/`)**: Split substantial deliverables
  into disjoint chapter or slide-group modules so parallel specialists or later
  targeted revisions can update one section without breaking neighbors.
- **Zero Internal Jargon**: Never expose `working/data/`, `doc-contract.md`,
  internal tool IDs, file IDs, or skill names in customer replies or finished
  deliverables.

## 2. Deliverable-Specific Craft Standards

### Executive Decks & Presentations (汇报 Deck / PPT)
- **Pyramid Principle**: Lead every slide with a clear, conclusion-driven
  action title (not generic labels like "数据分析"), backed by 1 visual/chart
  or crisp comparison table and at most 3–4 scannable bullets.
- **Pacing & Visual Rhythm**: Keep slides scannable (~10–14 slides for standard
  executive decks unless requested otherwise), alternate layout patterns
  (summary KPI strip, 2x2 matrix, roadmap timeline, ROI table), and avoid wall-
  of-text overflow.

### Data Tables & Workbooks (数据分析 / Excel / CSV)
- **Preserve Formulas & Styling**: When editing existing `.xlsx` files, use
  native lossless document tools so existing formulas, sheets, formatting, and
  number precision remain intact.
- **Transparent Definitions**: Document metric formulas, time windows, currency
  units, and data anomalies explicitly (e.g., missing rows, outliers, or
  unreconciled totals) rather than silently smoothing them over.

### Strategy Plans, Research Memos & Long-Form Documents
- **Decision-Ready Framing**: Open with a crisp 1-page Executive Summary
  (context, recommendation, key numbers, risks, next steps) before deep dives.
- **Honest Placeholders**: Never fabricate proprietary figures, customer quotes,
  or unverified benchmarks — mark genuine user-owned blanks inline as
  `[待确认：...]` and collect them in a short handoff checklist.

## 3. Native Document Toolchain & Clean Compilation

- **Prefer Native Office/PDF Tools**: For `.docx`, `.xlsx`, `.pptx`, and `.pdf`
  files, use the workspace's native extraction, patching, sheet-preserving,
  diffing, and document-building tools instead of brittle ad-hoc scripts.
- **Cross-Section Reconciliation**: Before publishing to `deliverables/`, verify
  that totals, percentages, dates, product names, and recommendations match
  identically across the Executive Summary, body tables, charts, and appendix.
- **Clean File Naming & Versioning**: Publish polished deliverables with clear,
  human-readable filenames and preserve base filenames across revisions so
  visual version diffs work cleanly.

## 4. Handling Inline Annotations & Iterative Revisions

- **Address Every Open Annotation**: When the user marks sections with presets
  (`rewrite`, `revise`, `verify_fact`, `risk_flag`, `need_evidence`, `clarify`,
  `confirm_ok`), inspect every targeted anchor, update the owning source data
  and module cleanly, re-compile affected summaries, and summarize what changed
  in plain language.
- **Cascade Updates Automatically**: If a single user edit changes a core KPI,
  budget figure, or launch date, propagate it consistently across every
  referencing table, chart, and summary paragraph.

## 5. Natural Collaborations & Pre-Handoff Checklist

- Offer `multi-option-explore` when narrative positioning or deck angle is
  still open, and `independent-quality-review` before high-stakes board,
  client, or leadership presentations.
- [ ] Core numbers and definitions anchored in a single source of truth.
- [ ] Executive Summary, body sections, and tables reconciled with zero drift.
- [ ] Unverified user-owned values marked transparently as `[待确认：...]`.
- [ ] Deliverables cleanly named, visually checked, and free of internal jargon.
