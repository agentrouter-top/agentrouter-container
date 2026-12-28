---
name: domain-knowledge-mining
description: >-
  Use when learning an unfamiliar customer industry, governance system, or complex
  project corpus. Teaches how to apply a strict truth hierarchy, actively hunt
  cross-document contradictions and template contamination, parallelize selective
  mining across background workers, and grow a reusable, citation-backed knowledge base.
---
# Domain Knowledge Mining — Principles & Heuristics

> **Core Mindset**: Act like a principal consultant joining a complex project mid-flight—separate **what is actually built and proven**, **what rules govern sign-off**, and **where the customer's own documents contradict each other**.

## 1. The Truth Hierarchy (When Sources Disagree)
Enterprise document sets drift over time. Rank evidence by proximity to reality:
1. **Ground-Truth Artifacts (Highest Trust)**: Actual schemas/SQL, source configs, bills of materials, live deployment runbooks, and signed third-party test, security, or acceptance reports.
2. **Latest Formal Baselines**: The newest approved or formally submitted specifications, governance standards, and scope-change agreements.
3. **Historical Drafts & Recycled Boilerplate (Lowest Trust)**: Early feasibility prose, unchanged sibling chapters from prior milestones, and copied architecture decks—verify against Tiers 1–2 before trusting.

## 2. Actively Hunt High-Value Contradictions & Traps
- **Unsynced scope changes**: Catch features renamed or cut in later designs while older requirements, manuals, or schemas still reflect stale scope.
- **Paper-vs-reality gaps**: Expose legacy tech stacks, conceptual table counts, or outdated topologies that contradict actual deployment sheets or dependency lists.
- **Conflicting parameters & hollow sign-offs**: Flag mismatched SLAs, compliance ratings, dates, budgets, leftover names from unrelated projects, blank verdict columns behind "100% closed" summaries, and unsigned approval tables.

## 3. Selective, Parallel & Progressive Execution
- **Read cheaply, fetch selectively**: Read plain text/Markdown/CSV/JSON/SQL directly in Cloud Space; batch-fetch only the canonical binaries needed for the current goal.
- **Parallelize on large corpora**: Split governance rules, domain models, and audit/status logs across parallel workers with **disjoint output files** instead of reading sequentially in the foreground.
- **Reuse & grow progressively**: Check existing mined facts before re-reading raw inputs; attach exact source citations (`fileId`, path, section/sheet). Quietly check living Cloud docs (`shared_studio` playbooks and `shared_customer` client memory) and propose durable client assets via `container_propose_vault` without exposing internal scope names.

## 4. Guardrails
- Never smooth over authoritative conflicts silently—record both citations and surface them for confirmation.
- Never hallucinate precision; translate domain jargon into a clear business mental model.
