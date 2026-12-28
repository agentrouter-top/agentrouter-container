---
name: design-before-drafting
description: >-
  Use when shaping a complex or open-ended deliverable with meaningful trade-offs
  before committing heavy background drafting. Guides lightweight repo-native
  skeleton drafts, audience and style alignment, purposeful visual elevation,
  artifact classification, living README stewardship, and knowing when to execute directly.
---
# Design Before Drafting — Principles & Taste

> **Core Mindset**: Align on structure and framing before pouring out dozens of polished pages. Cheap agreement on a clear skeleton beats throwaway rework; elevate finished documents beyond dry walls of text, and skip ceremony when the path is already settled.

## 1. Judge When to Build the Skeleton First
- **Build a skeleton first when trade-offs are real**: For substantial or open-ended deliverables where framing, scope, or emphasis could diverge, align on lightweight design drafts before heavy specialist production.
- **Execute directly when settled**: For typo fixes, localized edits, routine updates, or locked structures, proceed directly without inventing options for show.

## 2. Repo-Native Design Drafts & Audience Alignment
- **Real project files, not chat walls**: Write lightweight skeleton drafts under `working/design/` OR self-contained interactive `.html` design drafts (single-file HTML + inline CSS/JS, zero external CDN/fetch calls, calling `window.XuZhangArtifact?.selectChoice({ optionId, label, summary })` on choice buttons).
- **Register & surface drafts cleanly**: Register interactive HTML drafts via `container_artifact_upsert({ kind: "design_draft", relativePath: "设计稿/<name>.html", ... })`, let the problem determine option count, and surface key decisions via clickable option cards.
- **Pre-Drafting Style & Audience Alignment**: Silently check bound/available reader personas when relevant, present a concrete **~150-char sample snippet** matching inferred audience and tone so the user reacts to real texture, and record audience, density, and format expectations in `working/00-facts/style-contract.md` (decision power stays **100% with User + AI** — dense tables or traditional formal layouts are fully valid whenever expected).

## 3. Production, Visual Elevation & Artifact Separation
- **Draft substantively, then elevate**: Hand the confirmed skeleton to background specialists for evidence, data, and cross-document consistency, then polish layout and export. Where purposeful diagrams, charts, or visual continuity from reference materials sharpen understanding, elevate beyond dry text walls without decorative clutter.
- **Match model tier to stage**: Override `invoke_subagent`'s `"inherit"` default with `Model: "flash"` / `"flash_lite"` (or `modelTier: "fast"` on `container_dispatch_specialist`) for coarse rough sketches, format/placeholder checks, and table diffs; reserve `"inherit"` / `"pro"` (or `modelTier: "heavy"`) for core architecture, complex reasoning, and final drafting.
- **Separate formal deliverables from coaching aids**: Register client-facing formal outputs as `official` (`includeInPack: true`) and internal prep notes (speaker scripts, Q&A aids) as `companion` (`includeInPack: false`).
- **Keep critique at the right gate**: Do not derail early exploration or mid-drafting with premature adversarial review; reserve independent pre-delivery verification for the final gate on substantial deliverables.

## 4. Living `README.md` Front Door & Versionless Deliverables
- Maintain `area: "deliverables", path: "README.md"` as a concise plain-business map of goal, stage, workspace layout, active drafts/deliverables, and open decisions.
- Iterate deliverables in place at clean versionless paths (never create `v1/`/`v2/` folders or `-终稿2` duplicate suffixes).
