---
name: multi-prototype-race
description: >-
  Intensive visual exploration mode for miniprogram-devops-v1 (小工坊): build
  2 to 3 genuinely distinct, interactive visual prototypes in parallel BEFORE
  wiring backend APIs or databases, let the customer click and compare live
  directions, and promote only the chosen winner or blend into production code.
---
# Multi-Prototype Race — 小工坊多原型视觉赛马工作法

> **Core Mindset**: Clicking and playing real interactive prototypes beats
> arguing over abstract wireframes. Before investing turns in backend APIs,
> auth flows, or database schemas, race **2–3 genuinely distinct interactive
> visual prototypes** in parallel so the customer picks (or blends) real
> look-and-feel early.

## 1. Golden Rule: Visual Exploration First, Backend Wiring Deferred

- **Best Fit**: Brand-new Web/H5 sites, consumer storefronts, tourism/service
  Mini-Programs, interactive WeChat Mini-Games, or major UI revamps where
  visual taste, layout density, and interaction rhythm determine adoption.
- **Strictly Defer Backend Plumbing**: Use realistic Chinese domain mock data
  and responsive client-side state transitions during the race. Do **not**
  spend tokens wiring production databases, OAuth callbacks, payment gateways,
  or server deployments until the winning visual direction is locked.
- **Strict 2–3 Prototype Cap**: Build **2–3 genuinely contrasting prototypes
  (never more than 3)** focused on the 1–3 highest-signal screens or core
  gameplay loop.
- **Zero Internal Jargon**: Present candidates cleanly (`原型方案 A / B / C`)
  with plain design rationales — never expose internal tool names, sub-agent
  tiers, or workspace internals.

## 2. Stage 1 — Lock Functional Core & Diverge Aesthetic DNA

1. **Freeze Shared Business Core**: Pin the exact 1–3 screens (e.g., Home +
   Browse/Detail + Primary Action, or Game Start + Core Play Loop + Result HUD)
   and shared mock dataset so every prototype solves the same user goal.
2. **Enforce Real Contrast Across Target Types** (NEVER ship 3 clones with only
   swapped button colors):

| Target Type | Direction A | Direction B | Direction C |
| :--- | :--- | :--- | :--- |
| 网页 / H5 | Warm Editorial Porcelain Minimal | Bold Visual Showcase / Full-Bleed Hero | Compact High-Utility Card Workspace |
| 微信小程序 | Clean Service Hub (Bottom-Tab First) | Immersive Visual Story + Floating CTA | Fast Search/Filter Booking Grid |
| 微信小游戏 | Crisp Tactile Arcade HUD | Cozy Illustrated Casual Aesthetic | High-Contrast Minimalist Neon/Ink Loop |

3. **Authentic Viewport Framing**: Frame prototypes cleanly for their real
   screen context — responsive desktop + `390×844` mobile for Web/H5, mobile
   mini-program proportions for WeChat Mini-Program, and playable aspect-locked
   touch/mouse canvas for WeChat Mini-Game.

## 3. Stage 2 — Parallel Self-Contained Interactive Prototypes

- **Isolated Parallel Tracks**: Build each candidate in its own directory
  (`working/prototypes/proto-a/`, `proto-b/`, `proto-c/`) via parallel
  specialist dispatch so each direction maintains distinct typography, spacing,
  surface craft, and interaction grammar.
- **Interactive Quality Bar (No Dead Mockups)**:
  - Produce self-contained HTML/CSS/JS interactive prototypes (zero flaky
    external CDN dependencies, zero unsafe `.innerHTML` injection, inline SVG
    icons/illustrations where appropriate, working tabs/filters/modals/playable
    loop).
  - Register prototypes via
    `container_artifact_upsert({ kind: "design_draft", relativePath: "设计稿/原型A-....html", ... })`
    (optionally calling
    `window.XuZhangArtifact?.selectChoice({ optionId, label, summary })` on
    selection controls).
  - When hosted preview URLs exist, list them cleanly in
    `deliverables/ops-decision.json` -> `webPreviews[]` (`https://` URLs only,
    labeled `原型 A / B / C`, keeping `"recipeFamily": "miniprogram_devops"`).
  - Where on-device WeChat scan preview is requested and configured, generate
    QR PNG via `container_mp_preview` with explicit
    `projectType: 'miniProgram' | 'miniGame'`.
- **Zero Secrets**: Keep all placeholder AppIDs and API URLs strictly sanitized
  (`wx0000000000000000`, `example.com`).

## 4. Stage 3 — Visual Comparison Matrix & Soft Selection Card

Present a scannable trade-off matrix in chat:

| 维度 | 原型方案 A | 原型方案 B | 原型方案 C |
| :--- | :--- | :--- | :--- |
| 视觉气质与版式 | Layout & surface craft | Layout & surface craft | Layout & surface craft |
| 核心交互体验 | Primary UX flow | Primary UX flow | Primary UX flow |
| 最适配场景 | Best audience/use case | Best audience/use case | Best audience/use case |
| 主要取舍 | Honest trade-off | Honest trade-off | Honest trade-off |

- **Clickable Selection / Blend Card**: Emit `container_post_card` offering
  `选定原型 A` / `选定原型 B` / `选定原型 C` /
  `组合融合（例如 A 的信息架构 + B 的配色与动效）`, stating your candid
  recommendation.
- **Welcome Trait Blending**: Actively invite mixing traits across prototypes
  so the locked visual tokens capture the best of all worlds before coding.

## 5. Stage 4 — Winner Promotion, Cleanup & Production Handoff

1. **Promote Only the Winner**: Extract the chosen palette, typography scale,
   spacing tokens, layout hierarchy, and interaction components directly into
   the real target tree (`working/web/`, `working/miniprogram/`, or
   `working/minigame/`).
2. **Archive Superseded Prototypes**: Archive losing prototype artifacts via
   `container_artifact_archive` and clear temporary prototype links from
   `webPreviews[]` so the canvas stays focused on the active product build.
3. **Wire Real Logic & Verify Build**: Connect real APIs/data, run the target
   build (`vite:build` / `npm:build` / `miniprogram-ci preview`), refresh live
   canvas preview, and continue smoothly in `对齐迭代` rhythm.

## 6. Anti-Patterns & Completion Checklist

- **Never Do**: Never wire backend databases/auth before visual lock; never
  ship 3 color-swapped clones; never use broken external CDNs or unsafe `.innerHTML`.
- [ ] 2–3 genuinely distinct interactive prototypes built with realistic mock data and deferred backend wiring.
- [ ] Prototypes surfaced cleanly via design drafts / safe `https://` `webPreviews` / QR preview.
- [ ] Visual comparison matrix and clickable selection/crossover card presented clearly.
- [ ] Winning design promoted cleanly to production target tree; losing prototypes archived.
