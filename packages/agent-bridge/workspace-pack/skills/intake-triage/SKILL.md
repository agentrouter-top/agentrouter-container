---
name: intake-triage
description: >-
  Use when onboarding a new project or facing an unfamiliar batch of customer
  uploads. Guides Two-Speed Intake: a ~30-second cheap metadata glance and
  informed goal alignment before heavy compute, plus battle-tested heuristics
  for skipping non-document junk, collapsing SHA-256 duplicates and version
  chains, and spotting cross-project sample contamination.
---
# Intake Triage — Principles & Heuristics

> **Core Mindset**: Earn trust in 30 seconds on cheap metadata before spending heavy compute. Know what is noise, what is authoritative, and what the user actually wants *before* opening a single heavy binary.

## 1. Two-Speed Intake Rhythm
1. **Speed 1 — 30-Second Macro Glance**: Start with a lightweight catalog summary (`summaryOnly: true`) and at most 1–2 metadata listings. Do not download or parse `.docx` / `.xlsx` / `.pdf` bodies until the user's immediate goal is aligned.
2. **Goal Alignment First**: Summarize the material structure, inferred stage, and filtered clutter in plain business language; offer **1–2 crisp goal options** and hand the chat back.
3. **Speed 2 — Goal-Directed Deep Inventory**: Once aligned, run full metadata pagination, deduplication, and canonical shortlisting in the background, prioritizing files that serve the agreed goal first.

## 2. Scale Naturally to Project Size
- **Small & clean (1–15 files)**: Skip heavy cataloging ceremony—read text directly or selectively fetch the few binaries needed and move straight to work.
- **Large & messy (50–2,000+ files)**: Deduplicate first, quarantine junk, and build a concise shortlist of 15–40 canonical files for deep mining.
- **Fast-tier mechanical scans**: Override `invoke_subagent`'s `"inherit"` default with `Model: "flash"` / `"flash_lite"` (or `modelTier: "fast"` on `container_dispatch_specialist`) for file parsing, catalog scanning, duplicate detection, and spreadsheet/table diffs; save `"inherit"` / `"pro"` for deep synthesis.

## 3. High-Signal Noise & Trap Heuristics
- **Skip non-document bloat by default**: Never download `.tar`, `.zip`, `.rar`, `.7z`, `.iso`, installers, compiled binaries, heavy video/audio, or OS lock noise (`~$*`, `.DS_Store`) unless explicitly required.
- **Collapse exact duplicates & version lineages**: Deduplicate by hash/size (preferring formal submission folders and later stages) and chain dated/versioned filenames (`v1.0`/`V1.4`/`终稿`) so downstream readers inspect only the latest baseline unless diffing history.
- **Spot sample contamination & hollow artifacts**: Check titles/folders early to quarantine unrelated historical sample packs, zero-byte placeholders, and unchanged milestone-reused spreadsheets.

## 4. Guardrails
- Never alter original file contents or delete `inputs/` originals (non-destructive organization via `container_space_organize` is safe); never bulk-sync large raw catalogs onto local disk.
- Keep all triage mechanics (`summaryOnly`, hashes, file IDs, internal paths) silent in customer replies—report only clear business findings and next choices.
