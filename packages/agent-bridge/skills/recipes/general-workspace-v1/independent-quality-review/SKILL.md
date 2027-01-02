---
name: independent-quality-review
description: >-
  Craft skill for general-workspace-v1: perform an uninvolved Red-Team quality
  audit across prototypes, tools, spreadsheets, and executive deliverables to
  catch factual drift, broken flows, and security/leak defects before delivery.
---
# Independent Quality Review — 独立质检与红蓝复核指南

> **Core Mindset**: Treat the finished draft as if you did not write it. Audit
> directly against the user's raw goal, source data, real runtime behavior, and
> security boundaries — catch genuine `BLOCKER` and `MAJOR` defects in 1–2
> crisp passes without wasting turns on stylistic nitpicks.

## 1. Anchor Every Review to Raw Requirements & Evidence

Before judging any deliverable, compare it directly against:

1. **The User's Original Request & Annotations**: Did we actually solve every
   stated goal, constraint, and open annotation — or silently drop a hard part?
2. **Authoritative Source Inputs**: Check uploaded files, `working/data/`
   sources, and settled decisions so derived tables, prose, and UI labels match
   the true numbers and definitions.
3. **Real Execution / Rendering**: For code, prototypes, scripts, or formulas,
   rely on actual test runs, calculations, or rendered inspections — never
   assume "looks right by inspection" equals working.

## 2. Severity Rubric (Bounded 1–2 Rounds, Zero Nitpick Loops)

Classify every finding strictly by real user impact:

- **`BLOCKER` (Must Fix Before Delivery)**:
  - Contradictory numbers, broken formulas, or fabricated facts presented as
    verified data.
  - Broken core user flow, runtime exception, unguarded XSS/unsafe preview URL,
    or leaked secret / private user identifier.
  - Missing core deliverable requirement or unresolved explicit user correction.
- **`MAJOR` (Fix Before Delivery)**:
  - Significant structural gap, misleading chart/table unit, unreadable mobile
    overflow on key interactive screens, or unstated critical assumptions.
  - Cross-chapter / cross-slide inconsistency in KPIs, dates, or terminology.
- **`MINOR` (Log Briefly or Polish Only If Zero Cost)**:
  - Pure wording taste or minor polish that does not affect accuracy, clarity,
    or usability — never block delivery or trigger extra rewrite loops for minor
    stylistic preferences.

## 3. Domain-Specific Verification Checks

### Interactive Apps, Games & Tools
- Exercise happy path plus edge cases: empty input, zero/negative values,
  rapid clicks, resize across desktop (`1440×900`) and mobile (`390×844`).
- Verify preview safety: only external isolated `https://` preview origins are
  referenced; zero `javascript:`, `data:text/html`, inline untrusted HTML, or
  hardcoded credentials.
- Confirm tests/typecheck/build commands actually ran and passed on the latest
  edited state.

### Reports, Decks & Spreadsheets
- Recompute totals, percentages, growth rates, and weighted averages
  independently to catch drift between summary headlines and detail tables.
- Verify every `[待确认：...]` placeholder is genuine user-owned information
  (never laziness on facts already present in uploaded files).
- Check slide/page scannability, table alignment, and clean human-readable
  filenames.

## 4. Security, Privacy & Zero-Internal-Leak Audit

Before giving a `verified` sign-off, scan all user-facing deliverables and
handoff summaries for:

- **Zero Secrets**: No API keys, bearer tokens, passwords, private keys, or
  internal hostnames/IPs.
- **Zero Private Leakage**: No unrequested personal emails, raw account IDs,
  or unrelated workspace data copied into public/shareable outputs.
- **Zero Internal Jargon**: No raw `prj_*`/`fil_*`/`ann_*` IDs, MCP tool names,
  sandbox paths (`working/`, `deliverables/`), role slugs, skill names, or
  internal XML tags.

## 5. Crisp Review Handoff & Checklist

- When defects are found, specify the exact file/section, observed evidence,
  why it matters, and the smallest concrete fix; re-verify only the repaired
  areas once fixed.
- Summarize verification results honestly for the user in plain Chinese (what
  was checked directly, what was fixed, and any remaining `[待确认]` items).
- Distinguish clearly between findings verified by direct execution/inspection
  and items that depend on external credentials or user-owned source data.
- [ ] Raw user goals, constraints, and open annotations verified against final outputs.
- [ ] Numbers, formulas, or interactive flows verified by real computation/execution.
- [ ] Zero `BLOCKER` and zero `MAJOR` defects remain.
- [ ] Zero secrets, zero unsafe preview links, and zero internal jargon in all deliverables.
