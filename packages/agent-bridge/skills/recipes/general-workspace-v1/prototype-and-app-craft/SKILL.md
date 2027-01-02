---
name: prototype-and-app-craft
description: >-
  Craft skill for general-workspace-v1: build interactive web apps, playable
  Canvas/HTML mini-games, and data/automation utilities in clean vertical slices
  with separated config/state, local verification, and safe preview hygiene.
---
# Prototype & App Craft — 互动应用、小游戏与效率工具研发指南

> **Core Mindset**: Turn rough ideas or forked Showcase starters into crisp,
> runnable software — clean modular architecture, realistic interactive states,
> honest verification, and strict external preview isolation.

## 1. Inspect Existing Context & Starter Files First

- **Read Before Rewriting**: On any existing or Showcase-forked space, inspect
  `README.md`, `working/` config/spec files, and uploaded user assets first so
  you preserve existing mechanics, data schemas, and naming conventions.
- **Clarify Only What Matters**: If core scope is clear (e.g., "新增战车工坊并
  给数值平衡方案" or "把定价页改成播客剪辑工具"), start with a concise plan
  and build the first vertical slice immediately. When visual direction or
  gameplay loop is open-ended, propose 2–3 concrete options with one marked
  **推荐** before heavy coding.
- **Zero Internal Jargon**: Present architecture choices, gameplay trade-offs,
  and verification results in plain Chinese without leaking internal paths,
  tool names, skill filenames, or project/file IDs.

## 2. Clean Modular Structure for Apps, Games & Tools

Keep prototypes easy to remix, balance, and extend across turns:

| Work Type | Recommended Workspace Layout | Core Craft Standard |
| :--- | :--- | :--- |
| 互动小游戏 (Canvas / RTS / Puzzle) | `working/design/`, `working/config/` (JSON balance tables), `working/src/` | Separate tick/simulation state, balance config, input handling, and renderer; fixed timestep; clear HUD & win/loss feedback |
| 交互式 Web 应用 / 落地页 | `working/specs/`, `working/data/`, `working/src/` | Mobile-first responsive layout (`390×844` + `1440×900`), accessible contrast, real interactive calculators/filters, empty/loading/error states |
| 数据处理 / 效率脚本工具 | `working/config/`, `working/samples/`, `working/src/` | Deterministic CLI/module entry, schema validation, idempotent outputs, sample input + expected summary verification |

- **Data-Driven Configuration**: Put unit stats, pricing tiers, metric rules,
  and copy tables into clean JSON/YAML/CSV files under `working/config/` or
  `working/data/` so later balance tweaks never require hunting through tangled
  rendering code.
- **No Bloated Dependencies**: Prefer standard Web APIs, native Canvas 2D,
  modern CSS, and zero-dependency Node/TypeScript scripts unless a specific
  library genuinely earns its weight.
- **Readable State & Error Boundaries**: Make simulation state, calculator
  parameters, and validation errors explicit and inspectable so users (and
  automated checks) can reason about every transition without guesswork.
- **Deterministic Seeds & Sample Inputs**: Provide deterministic sample
  datasets or seedable random generators for games and data tools so bugs and
  balance changes can be reproduced reliably across iterations.

## 3. Build & Verify Real Vertical Slices

- **Ship Runnable Slices Early**: Deliver a complete interactive loop first
  (e.g., core mechanic + controls + feedback, or calculator inputs + live math +
  summary export) before polishing secondary chrome.
- **Verify With Real Runs**:
  - Run typecheck, unit tests, or script executions against real sample inputs
    before claiming work is verified.
  - For interactive UIs, check layout hierarchy, overflow, button touch targets,
    and keyboard/pointer ergonomics on both desktop and mobile viewports.
  - For numeric tools (pricing calculators, KPI aggregators, unit DPS/cost
    tables), verify edge cases: zero, negative inputs, empty rows, division by
    zero, and rounding precision.
- **Honest Status Reporting**: Never claim a build, playtest, or benchmark
  passed unless you actually executed it and observed the result.

## 4. Preview Security & Zero-Secret Hygiene

- **External Preview Origin Isolation**: Playable interactive web apps and
  games published for public preview MUST run on isolated external `https://`
  sandbox preview origins — never inject untrusted executable HTML onto the
  primary workspace origin, never use `javascript:` or `data:text/html` links,
  and never embed credentials in preview URLs.
- **Zero Secrets in Starter or Deliverable Files**: Never write API keys,
  passwords, private tokens, or personal user records into `working/`,
  `deliverables/`, sample configs, or chat summaries.
- **Sanitized Remixability**: Keep `README.md` concise and accurate (purpose,
  key config files, how to extend) so the user can iterate effortlessly in
  subsequent turns or share a clean derivative.

## 5. Natural Collaborations & Pre-Handoff Checklist

- Pair with `multi-option-explore` when visual aesthetic or gameplay direction
  is unsettled, and with `independent-quality-review` before handing off a
  complex multi-file app or data pipeline.
- [ ] Existing starter/workspace files inspected; core config separated from logic.
- [ ] Primary interactive loop or data pipeline implemented and verified on real inputs.
- [ ] Edge cases (empty/zero/mobile layout) checked cleanly.
- [ ] Zero secrets, zero unsafe preview links, and zero internal jargon in user-facing output.
