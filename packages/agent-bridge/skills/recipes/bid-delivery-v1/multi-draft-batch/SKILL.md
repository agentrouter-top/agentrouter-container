---
name: multi-draft-batch
description: >-
  Intensive parallel-racing work mode for bid-delivery-v1 (小书桌): generate
  2 to 3 genuinely differentiated strategic or structural candidate drafts in
  parallel, present a clear comparison matrix for selection or trait crossover,
  and converge full drafting depth onto the single winning synthesis.
---
# Multi-Draft Batch — 小书桌多方案赛马工作法

> **Core Mindset**: When a high-value proposal, bid strategy, or executive
> pitch can win through genuinely different narratives, do not guess in the
> dark — race **2–3 truly distinct candidate directions in parallel**, let the
> customer compare real concrete drafts side by side, and commit full
> production depth *only* to the winner or blended hybrid.

## 1. When Parallel Racing Pays Off (and Cost Discipline)

- **Best Fit**: Competitive bid positioning, executive pitches, strategic
  roadmaps, branding narratives, or complex technical proposals where multiple
  defensible win themes compete.
- **Avoid Wasteful Clones**: If the deliverable obeys a rigid fixed template
  with zero framing freedom, or the user only needs a localized edit, tell them
  candidly and offer to proceed directly instead of burning tokens on fake options.
- **Strict 2–3 Candidate Cap**: Race **2–3 candidates (never more than 3)**.
  Start at the lightest granularity that makes trade-offs visceral (structured
  executive packs or key-chapter specimens) before expanding full 30-page
  parallel volumes unless the customer explicitly requests full-length races.
- **Zero Internal Jargon**: Present candidates strictly in plain business terms
  (`方案 A / B / C`、核心主张、评委视角适配度、取舍对比) — never expose
  internal tool names, model tiers, workspace paths, or skill identifiers.

## 2. Stage 1 — Lock Shared Facts & Define True Divergence Axes

1. **Single Fact & Contract Baseline (`modular-doc-engineering` Floor)**:
   - Extract raw specs (`container_office_extract`), Vault proof points
     (`container_vault_search`), and mandatory red-lines first.
   - Pin canonical numbers, budgets, dates, entity names, and veto clauses in
     `container_facts_ledger` and (for multi-section proposals/bids)
     `working/doc-contract.md` per `modular-doc-engineering` so every candidate
     obeys identical ground truth and scales cleanly after selection.
2. **Choose Real Structural Divergence Axes** (NEVER produce 3 reworded copies
   of the same outline):

| Deliverable Type | Axis A | Axis B | Axis C |
| :--- | :--- | :--- | :--- |
| Technical Bid (技术标) | Compliance & Low-Risk Stability | Architecture & Innovation Showcase | Fast Phased Delivery & SLA Proof |
| Feasibility / BP | ROI & Financial Prudence First | Market Expansion & Growth Story | Operational Execution Blueprint |
| Executive Proposal | Decision-First Brief + Matrices | Problem-to-Solution Narrative | Benchmark Case-Led Persuasion |

3. **Minimal Entry Check**: If audience and goal are completely blank, ask one
   sharp question first; otherwise launch the parallel race directly with
   clearly contrasted themes.

## 3. Stage 2 — Parallel Candidate Generation & Isolation

- **Isolated Candidate Tracks**: Dispatch independent parallel workers
  (`container_dispatch_specialist` / `invoke_subagent` / `swarm` isolated
  tracks) writing to distinct paths (`working/design/option-a.*`,
  `working/design/option-b.*`, `working/design/option-c.*`) so candidates stay
  genuinely distinct rather than collapsing into identical phrasing.
- **Stage-Matched Compute**: Use `modelTier: "fast"` (or `Model: "flash"`) for
  rapid coarse comparison packs (500–1,000 chars + sample outline/table per
  candidate); reserve `modelTier: "heavy"` / `"inherit"` when producing deep
  full-section executive prose candidates.
- **Interactive Side-by-Side Board (High-Leverage Option)**: When visual
  hierarchy or executive rhythm matters, package the 2–3 candidates into one
  self-contained HTML comparison board via
  `container_artifact_upsert({ kind: "design_draft", relativePath: "设计稿/多方案对比.html", ... })`
  with zero external CDN calls and
  `window.XuZhangArtifact?.selectChoice({ optionId, label, summary })` buttons.
- **Fact Integrity Across All Variants**: Every candidate must respect the
  locked facts ledger and tag unverified assumptions `[待确认]` — never invent
  flattering figures to make one variant look artificially stronger.

## 4. Stage 3 — Comparison Matrix & Soft Selection / Crossover

Present a compact side-by-side table in chat so the customer decides quickly:

| 维度 | 方案 A（稳健合规型） | 方案 B（创新亮眼型） | 方案 C（效益落地型） |
| :--- | :--- | :--- | :--- |
| 核心叙事主线 | 1-sentence core thesis | 1-sentence core thesis | 1-sentence core thesis |
| 最打动的评审视角 | Target evaluator fit | Target evaluator fit | Target evaluator fit |
| 核心加分项 | Strongest differentiator | Strongest differentiator | Strongest differentiator |
| 主要取舍 / 风险 | Candid trade-off | Candid trade-off | Candid trade-off |

- **Clickable Selection Card**: Follow with `container_post_card` offering
  `选定方案 A` / `选定方案 B` / `选定方案 C` / `融合优势（如 A 骨架 + B 亮点）`,
  stating your candid recommendation and rationale.
- **Encourage Trait Crossover**: Blending traits ("保留 A 的合规响应骨架，吸收
  B 的架构图解与案例开篇") often beats any single draft — welcome crossover!

## 5. Stage 4 — Single-Winner Convergence & Official Pack Hygiene

1. **Commit Production Depth to Winner Only**: Once selected or blended, update
   `working/doc-contract.md` with the winning thesis and allocate full
   specialist drafting exclusively to that winning synthesis.
2. **Clean Official Pack Separation**: Publish **only** the winning formal
   deliverable to `deliverables/` (`official`, `includeInPack: true`). Archive
   all superseded candidate drafts via `container_artifact_archive` so losing
   variants never leak into the final delivery pack.
3. **Objective Integration Gate**: Run `container_doc_assemble`,
   `container_doc_lint`, `container_doc_ci_run`, and `container_doc_build`
   (plus `container_office_render_verify` on complex layouts); refresh
   `deliverables/README.md` with the chosen direction and `[待确认]` items.

## 6. Mid-Chat Switch & Completion Checklist

- **Mid-Chat Entry**: Preserve the existing draft as **Baseline A** and race
  **1–2 bold contrasting directions (B / C)** against it rather than throwing
  away prior customer work.
- **Never Do**: Never race 3 synonym clones; never expand all 3 into full
  40-page drafts unasked; never leave losing drafts active in `deliverables/`.
- [ ] All 2–3 candidates obey one verified fact baseline and diverge structurally.
- [ ] Comparison matrix and clickable selection/crossover card presented clearly.
- [ ] Only the winning synthesis promoted to `deliverables/`; losing drafts archived.
- [ ] Final deliverable passed objective lint/CI/build checks with zero leaked jargon.
