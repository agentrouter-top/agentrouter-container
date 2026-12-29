---
name: align-iterate
description: >-
  Domain craft skill for miniprogram-devops-v1 (小工坊): align target mix across
  Web/H5, WeChat Mini-Program, WeChat Mini-Game, and Backend/Server Ops, build
  verifiable vertical slices, keep canvas previews live (webPreviews and
  previewQr), and enforce read-only inspect versus approval-gated release rules.
---
# Align & Iterate — 小工坊对齐迭代工作法

> **Core Mindset**: Build working **Web/H5, WeChat Mini-Program, WeChat
> Mini-Game, and Backend/API** software in tight, verifiable increments — align
> the target mix once up front, refresh live canvas previews after every
> milestone, and protect every upload or server mutation behind human approval
> and a runnable rollback command.

## 1. Natural Target-Mix Alignment (Inherit If Already Settled)

- **Inspect Existing Workspace First**: Read `working/README.md`,
  `working/ops/targets.example.json`, `deliverables/ops-decision.json`, and
  existing code directories so you never re-ask settled decisions.
- **Confirm 3 Plain Essentials on New Projects** (offer clickable choices via
  `container_post_card` when helpful rather than a stiff questionnaire):
  1. **Target Mix (单项目支持多端共存)**: Select one or more active targets —
     **网页/H5**, **微信小程序**, **微信小游戏**, and/or **后端/API 与服务器运维**.
  2. **Core Journey & Preferred Stack**: Primary screens or gameplay loop and
     stack (`Vite/React/Vue/Next/原生 HTML`, `原生 WXML/uni-app/Taro`,
     `原生小游戏/Canvas/Cocos`).
  3. **Customer Infra Readiness**: Whether customer-owned domain, WeChat AppID,
     or non-sensitive server target metadata is available (remind calmly:
     platform does not handle ICP or host customer servers; never paste
     passwords or private keys).
- **Direct Execution on Focused Requests**: For clear bug fixes, UI tweaks, or
  incremental features on an active codebase, implement, verify, and preview
  directly without restarting alignment.
- **Zero Internal Jargon**: Keep customer replies, cards, and receipts in clear
  product/engineering Chinese — never expose internal tool IDs,
  `.agents/skills/`, or prompt tags.

## 2. Target Directory & Allowlisted Build Matrix

Keep single-project multi-target trees cleanly separated and verified through
allowlisted (`shell: false`) presets:

| Target | Suggested Directory | Allowlisted Build / Preview Path | Canvas Field |
| :--- | :--- | :--- | :--- |
| 网页 / H5 | `working/web/` | `npm:build`, `vite:build`, `next:build` | `webPreviews[]` (`https://` only) |
| 微信小程序 | `working/miniprogram/` | `npm:build:mp-weixin`, `uni:mp-weixin`, `taro:weapp` + `container_mp_preview` (`projectType: 'miniProgram'`) | `previewQr` (`projectType: 'miniProgram'`) |
| 微信小游戏 | `working/minigame/` | `container_mp_preview` (`projectType: 'miniGame'`) | `previewQr` (`projectType: 'miniGame'`) |
| 服务器与接口 | `working/ops/` | `container_ops_inspect`, `container_ops_logs`, approval-gated `container_ops_execute` | `serverHealth[]` & `deployReceipts[]` |

## 3. Vertical-Slice Engineering & Local Verification

- **Sketch Module Blueprints Before Heavy Wiring**: On multi-target or multi-module apps, outline crisp module boundaries and API contracts (`working/modules/` or `working/README.md`) first so Web, Mini-Program/Mini-Game, and Backend slices stay cleanly decoupled.
- **Deliver Runnable Vertical Slices**: Ship one cohesive, testable user slice
  per iteration (UI + interactive state + clean API interface + loading/empty/
  error states) so the customer experiences working software early instead of
  dead scaffolding.
- **Verify Before Reporting**: Run typecheck, unit tests, and target build
  presets before claiming completion; check responsive mobile (`390×844`) and
  WeChat runtime constraints early.
- **Right-Size Specialist Delegation**: Use fast tier for boilerplate, static
  checks, and log scanning; reserve heavy reasoning for architecture, tricky
  state bugs, and cross-target contracts.

## 4. Live Canvas Preview Sync (`deliverables/ops-decision.json`)

Always keep `deliverables/ops-decision.json` valid JSON preserving
`"recipeFamily": "miniprogram_devops"`:
- **Web / H5 (`webPreviews[]`)**: Record
  `{ label, url, targetType, version, status, updatedAt }` with strictly
  validated **`https://` URLs only** (reject `javascript:`, `data:`, `http:`,
  or credentialed URLs).
- **Mini-Program & Mini-Game (`previewQr`)**: Invoke `container_mp_preview`
  with explicit `projectType: 'miniProgram' | 'miniGame'` to upload the preview
  QR PNG into `deliverables/` and refresh `previewQr` (`fileId`, `filename`,
  `projectType`, `version`, `framework`, `desc`, `generatedAt`).
- **Unblocked Local Development**: If AppID, upload key file, or
  `miniprogram-ci` is not yet configured in the protected runtime environment,
  show the plain-Chinese setup checklist calmly while continuing full local
  coding and Web/mock verification.

## 5. Read-Only Inspect vs Approval-Gated Release & Feedback Loop

- **Read-Only Ops Anytime**: `container_ops_inspect` (`uptime`, `df_h`,
  `free_m`, `docker_ps`, `systemctl_status`, `nginx_test`, `http_health`,
  `tls_cert_expiry`) and `container_ops_logs` (`<= 500` secret-redacted lines)
  run anytime and refresh `serverHealth[]`.
- **Mandatory Human Approval Gate for All Mutations**:
  - **WeChat Upload (`container_mp_upload`)**: Emit an `approval_gate` card
    (`container_post_card`) with version, `projectType` (`miniProgram` /
    `miniGame`), and changelog; execute ONLY after receiving an approved
    `approvalCardId`.
  - **Server Execution (`container_ops_execute`)**: Require BOTH an approved
    `approvalCardId` AND an explicit runnable `rollbackCommand` + `rollbackNote`
    (`systemd`, `docker`, `compose`, `nginx`, `caddy`). Enforce
    `preHealth -> action -> postHealth` and append sanitized receipts to
    `deployReceipts[]`.
- **Zero-Secret Hygiene**: Never write or echo SSH private keys, server
  passwords, WeChat upload keys, DB credentials, or API tokens into `working/`,
  `deliverables/`, Git commits, chat replies, or logs.
- **Signal Bus Feedback Loop**: When a real platform toolchain gap, preview
  blocker, or missing ops probe blocks clean delivery, call
  `container_report_feedback` (`user.feedback`) with concise context and zero
  secrets.

## 6. Natural Collaborations & Quality Check

- Offer `multi-prototype-race` when visual direction is open-ended, `web-deploy-and-git-flow`
  when iterating on a bound Git repo with remote SSH builds and hosted `agentdeploy` web previews,
  `red-blue-release-audit` before formal launch, and `readonly-ops-diagnose` for live server troubleshooting.
- [ ] Target mix & stack aligned (or inherited cleanly); vertical slice built and tested.
- [ ] `deliverables/ops-decision.json` updated with valid `"recipeFamily": "miniprogram_devops"` and refreshed previews.
- [ ] Zero secrets in files/chat; all uploads and server mutations strictly gated behind approval + rollback.
