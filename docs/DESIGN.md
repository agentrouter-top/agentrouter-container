# XuZhang (序章) V5 Visual & Interaction Design Specification

> **Status**: Authoritative Locked Design Spec (V5)
> **Scope**: `agentrouter-container` (Doc Studio & universal Business Container workroom UI)
> **Verified Prototypes**: `D:\AgentTeam\.artifacts\workroom-design-lab-20261225\`
> - `art-new-user-journey-and-readme.html` (Steps 0–4, AgentRouter `IdentityDialog`, Dual-Space switcher, Empty Workspace, Personal Space, universal `README.md`, Rigid `794×1123` A4 viewer)
> - `art-swarm-hybrid.html` (Hybrid Magazine Top × Paper-CLI Swarm Board + `R1` inline `1–5` rating)
> - `polish-13-state-lifecycle-and-tips.html` (7×4 in-place `S2-D` state machine + `T1` GPU vertical-roll rotating Tip)
> - `polish-14-message-queue.html` (Founder-refined `Q3` dashed queue above `C3`)
> - `polish-18-inline-rating-prompt.html` (`R1` playable zero-pollution `1–5` rating state machine)
> - `polish-12-agent-call-console.html` (`A3-L1` all-left single-line live-action console)
>
> **Supplemental Secondary Views & Edge States**: Non-Word File Previews (PDF, Image/Scan, Excel/CSV, Markdown/Code), Version History & Diff, Delivery Close-Out Sheet, Minimal Account Popover, Production Edge-States (SSE resilience, C3 Stop/Send orb, partial upload retry, porcelain micro-confirmations, empty search, `1280×800` responsive layout, cross-project notifications), Modular Plans, Monthly Tiers & Entitlements (`套餐与额度`, Swarm Calm Gate, Quota Low/Exhausted Guard), and Personal Long-Term Preferences Doc (`偏好与规范.md`) × Read-Only Deliverable Share Links (`/share/:token`) follow these exact same tokens and strict bans, with verified visual layouts in `art-supplemental-file-previews.html`, `art-supplemental-delivery-versions.html`, `art-supplemental-edge-states.html`, `art-supplemental-plans-entitlements.html`, and `art-supplemental-memory-and-share.html`.

---

## 1. Aesthetic Philosophy & Spatial Architecture

XuZhang V5 follows a **Misty Alabaster × Twilight Indigo · Paper-CLI Editorial Studio** aesthetic:

- **Light Porcelain Only**: Warm-cool alabaster desk (`#F6F5F9`), crisp surface chrome (`#FAF9FC`), and pure porcelain paper (`#FFFFFF`). Zero dark/Obsidian workroom surfaces; zero glassmorphism (`backdrop-filter: none` everywhere).
- **Information Visualization First, Agent Does the Work**: Maximize legible whitespace (40%+ open paper area) for deliverables, briefings, and transparent agent reasoning; keep controls whisper-quiet and minimal.
- **Locked 60 / 40 Asymmetric Split** (Desktop `>= 1024px`):
  - **Topbar**: `50px` fixed height (`#FAF9FC`, `border-bottom: 1px solid rgba(43, 37, 66, 0.105)`).
  - **Left `60%` — Dual-Space Navigation & Preview Canvas**: `#F6F5F9` desk with `38px` subbar ribbon (`#FAF9FC`) and collapsible `212px–216px` left navigation rail (`#FAF9FC`, `border-right: 1px solid rgba(43, 37, 66, 0.105)`).
  - **Right `40%` — Persistent Single Conversation**: Pure `#FFFFFF` canvas from top to bottom with `38px` pure-white subbar (`border-bottom: 1px solid #EFEBF5`). **Switching engineering repos or personal space on the left NEVER resets or splits the right-hand primary conversation.**

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ Topbar (50px, #FAF9FC)  [序章] | Repo Title v0.3          [导出] [交付终稿] [L] │
├─────────────────────────────────────────────┬────────────────────────────────┤
│ Subbar (38px, #FAF9FC)                      │ Subbar (38px, #FFFFFF)         │
│ [收起导航栏] 工程仓库/个人空间 | Tabs        │ SESSION · Title        14:22   │
├───────────┬─────────────────────────────────┼────────────────────────────────┤
│ Rail      │ Left Main Viewport (#F6F5F9)    │ Right 40% Stream (#FFFFFF)     │
│ (212-216) │ - Empty Workspace / Personal    │ Layer 1: S2-D Open Stream      │
│ [工程|个人]│ - README.md Project Briefing    │   ❯ User prompt + ↳ files      │
│ Repo tree │ - Rigid 794×1123 A4 + Margins   │   │ 1px rail (#ECEAF4)         │
│           │ - Hybrid Swarm Board            │   │ ◔ / ○ / ● / ◐ / ✕ rows     │
│           │ - Non-Word File Previews        │   Open pure-white prose/table  │
│           │                                 ├────────────────────────────────┤
│           │                                 │ Bottom Dock (#FFFFFF)          │
│           │                                 │ Layer 2a: Heartbeat + T1 Tip   │
│           │                                 │ Layer 2b: Q3 (run) OR R1 (idle)│
│           │                                 │ Composer: C3 Soft-Mist Pill    │
│           │                                 │ Layer 3:  A3-L1 4-Row Console  │
│           │                                 │           ↓ N more (static)    │
└───────────┴─────────────────────────────────┴────────────────────────────────┘
```

---

## 2. Design Tokens (Pixel-Precise Reference)

### 2.1 Surface & Background Palette

| Token | Hex / Value | Usage |
| --- | --- | --- |
| `--bg-canvas` / `--desk` | `#F6F5F9` | Left 60% viewport desk, landing page canvas |
| `--surface` | `#FAF9FC` | Topbar, left subbar, left rail, A4 zoom bar, table header fill |
| `--paper` | `#FFFFFF` | Right 40% conversation column, A4 sheets, `README.md` sheet, Swarm sheet, IdentityDialog |
| `--bg-seg` | `#EFEBF6` | Top-of-rail `工程仓库 \| 个人空间` segmented track, A4 zoom control pill track |
| `--bg-c3-pill` | `#F5F4F9` | `C3` composer pill resting fill (`border: 1px solid #E7E4F1`) |
| `--bg-a3-tok` | `#F4F2FA` | `A3-L1` borderless model/schedule micro-token fill (`#5C4F91` text) |
| `--bg-hover-row` | `#F7F5FC` | `Swarm(...)` row hover, Roster row hover |
| `--bg-active-row` | `#F3F0FA` | Selected Swarm post row, active `Swarm(...)` row, filtered Roster row |
| `--bg-drop-band` | `#FAF9FD` | Empty workspace dashed drop invitation band (`1.5px dashed #D3CCE8`; hover `#F4F1FA` / `#5B4D96`) |
| `--bg-drop-veil` | `#F5F3FA` | Personal Space drag-over veil (`1.5px solid #5B4D96`, `border-radius: 14px`) |
| `--bg-callout-amber` | `#FDF9F1` | A4 pending review callout fill (focused `#FBF0D9`) |
| `--bg-margin-amber` | `#FFFDF8` | Pending margin note card fill |
| `--bg-ar-reason` | `#F6F4FB` | AgentRouter `IdentityDialog` context banner (`border: 1px solid rgba(91, 77, 150, 0.14)`) |
| `--bg-monogram` | `#EFEBF7` | Topbar 28px user monogram circle (`border: 1px solid rgba(91, 77, 150, 0.16)`) |
| `--scrim-modal` | `rgba(21, 19, 32, 0.22)` | Solid translucent modal scrim (**ZERO `backdrop-filter`**) |

### 2.2 Ink & Typography Hierarchy

| Token | Hex / Value | Usage |
| --- | --- | --- |
| `--ink` | `#151320` | Primary titles, brand mark fill, primary dark CTA pill, open answer headings |
| `--ink-body` | `#2A253D` (`#252038` in Swarm) | Primary body text, README paragraphs, A4 copy (`#242036`) |
| `--ink-sec` | `#56506E` (`#524C68`) | Secondary text, repo items, table headers, model column |
| `--ink-muted` | `#76718B` (`#6E6B7D`) | Subtitles, tree items, helper copy, A3-L1 live action text (`#68647A`) |
| `--ink-faint` | `#9893AA` | Timestamps (`#ADA8BC` in S2-D), file counts, version tags, subtle dividers |
| `--user-prompt-ink` | `#2D235C` | User turn text in `S2-D` (`12.8px`, weight `630`) |

### 2.3 Brand & Semantic Accents

| Token | Hex / Value | Usage |
| --- | --- | --- |
| `--indigo` | `#5B4D96` | Primary Twilight Indigo accent: active spinner, `❯` prompt mark, active tabs, links, Swarm progress bars |
| `--indigo-hover` | `#4C3F84` | Indigo interactive hover |
| `--indigo-deep` | `#3D3073` | High-contrast active text on `--indigo-soft`, selected Swarm rows, monogram ink |
| `--indigo-soft` | `#F5F3FA` (`#F3F0FA`) | Active repo/tree highlight, hover badges |
| `--indigo-line` | `rgba(91, 77, 150, 0.28)` | Subtle indigo focus/hover border |
| `--emerald` | `#15803D` (`#16805C`) | Swarm `[done]` / `**PASS**` / completed progress numbers |
| `--emerald-bright` | `#16A34A` | Live breathing dot, `working` Roster dot, 100% completed progress bar |
| `--pine` | `#247A5E` | `Cron` healthy `运行中` / `持续值守`, `R1` thank-you confirmation |
| `--glacier` | `#2E788A` (`#2B7586`) | `TeamWork` dot, SLA highlight & margin note border |
| `--amber` | `#B47120` | `Waiting/Warn` (`◐`) half-circle, pending callout `2px` border, `└` tip branch, `Agent` dot |
| `--amber-deep` | `#8A500E` (`#824D10`) | Warning verb text, pending callout bold lead |
| `--fault` | `#B84A58` | `Fault/Skipped` (`✕`) cross glyph (verb `#8D323E`, ctx `#8E7579`) |
| `--link-blue` | `#2563A8` | Clickable document jump links inside Swarm `Message` detail |
| `--mention-violet` | `#6741B8` | `@member` tokens inside Swarm `Posts` and `Message` |
| `--q3-dash` | `#ACA2D6` | `Q3` `2px dashed` left border (`❯` mark `#A59BCE`, row text `#3D3854`) |

### 2.4 Hairlines, Dividers & Elevation

| Token | Value | Usage |
| --- | --- | --- |
| `--line-hair` | `rgba(43, 37, 66, 0.068)` | Subtle section dividers, table row hairlines, rail footer top border |
| `--line-soft` | `rgba(43, 37, 66, 0.105)` | Topbar/subbar bottom border, left/right pane divider, card borders |
| `--line-mid` | `rgba(43, 37, 66, 0.155)` | Secondary hairline buttons, table header rules, form inputs |
| `--line-cli` | `#EAE7F3` | Swarm porcelain card border & internal horizontal CLI rules |
| `--line-whisper` | `#EFEDF6` | Progress bar tracks, `R1` top hairline, right subbar bottom (`#EFEBF5`) |
| `--rail-s2d` | `#ECEAF4` | `S2-D` `1px` vertical trace rail |
| `--divider-s2d` | `#F1EFF7` | `S2-D` turn divider & dock top hairline |
| `--shadow-sheet` | `0 14px 36px -28px rgba(21, 19, 32, 0.22)` | Porcelain sheets (`cold-sheet`, `porcelain-memo`, `md-sheet`) |
| `--shadow-a4` | `0 1px 3px rgba(21, 19, 32, 0.08), 0 14px 32px -22px rgba(21, 19, 32, 0.28)` | Stacked A4 sheets |
| `--shadow-swarm` | `0 3px 14px rgba(21, 19, 32, 0.038)` | Swarm porcelain board |
| `--shadow-dialog` | `0 24px 56px -24px rgba(21, 19, 32, 0.34)` | AgentRouter `IdentityDialog` |

### 2.5 Typography & Motion

```css
--font-sans: "MiSans", "Inter", "SF Pro Display", "Segoe UI Variable Text", "PingFang SC", "Microsoft YaHei UI", sans-serif;
/* Latin serif BEFORE CJK serif so Latin words/numbers never inherit monospaced CJK glyphs */
--font-serif: "Palatino Linotype", "Palatino", Georgia, "Source Han Serif SC", "Noto Serif SC", "Songti SC", "STSong", "SimSun", serif;
--font-mono: "Cascadia Mono", "IBM Plex Mono", "SFMono-Regular", "Consolas", "MiSans", "Microsoft YaHei UI", monospace;
--ease: cubic-bezier(0.22, 1, 0.36, 1);
```

- All counters, clocks, percentages, `#seq`, and page numbers MUST use `font-variant-numeric: tabular-nums`.
- **Type Scale**:
  - Landing Hero `h1`: `44px` serif (`weight 700`, `line-height 1.24`, `letter-spacing 0.02em`)
  - Empty Workspace Title: `22px` serif (`weight 650`)
  - README `h1` / Personal Memo `h1`: `20.5px–21.5px` serif (`weight 700`, `line-height 1.38`)
  - Swarm Hero Percentage: `36px` sans (`weight 300`, `letter-spacing -0.04em`, unit `18px`)
  - Swarm Title: `16.5px` sans (`weight 600`, `letter-spacing -0.015em`)
  - Workroom Brand: `16px` serif (`weight 700`, `letter-spacing 0.06em`)
  - Body / README Prose: `13px–13.6px` (`line-height 1.56–1.82`)
  - S2-D User Turn: `12.8px` (`weight 630`, `line-height 1.54`)
  - S2-D Open Answer: `12.6px` (`line-height 1.56`)
  - A3-L1 Task Row: `12px` (`height 24px`, `line-height 24px`; prefix `11px` mono; model token `10.4px`)
  - S2-D Process Trace Row: `11.8px` (`line-height 1.44–1.46`; ctx `11.2px`; duration `10.8px` mono)
  - Swarm CLI Rows: `10.8px–11.4px` mono/sans (`Roster` `20px` height; `Posts` `21px` height)

---

## 3. Full 6-Step New User Journey & Dual-Space Chrome

### 3.1 Step 0 — Landing Page & AgentRouter `IdentityDialog`
- **Landing Nav**: `60px` height (`#FAF9FC`), `max-width: 1280px` 3-column grid: Brand (`26×26` SVG mark + `序章` `18px` serif + `智能协作交付空间`), optional center space, right actions (`登录` ghost link + `进入工作台 →` `36px` rounded pill).
- **Hero**: Centered column (`max-width: 1120px`, `padding: 42px 32px 36px`), eyebrow pill with `6px` `#5B4D96` dot, `44px` serif headline, `15px` muted subcopy (`max-width: 560px`), primary `#151320` pill (`44px`) + secondary `#FFFFFF` pill (`44px`), architectural 3-column preview deck peeking cleanly at bottom.
- **AgentRouter `IdentityDialog`**:
  - Solid translucent scrim (`inset: 60px 0 0 0; background: rgba(21, 19, 32, 0.22)` — **ZERO `backdrop-filter`**).
  - Dialog box: `max-width: 420px; background: #FFFFFF; border: 1px solid rgba(43,37,66,0.13); border-radius: 12px; box-shadow: 0 24px 56px -24px rgba(21,19,32,0.34)`.
  - Contents: `AgentRouter 统一账号` badge (`7×7` `#151320` rounded-2px square + mono `#5B4D96`), title (`登录 AgentRouter` / `创建 AgentRouter 账号`), context banner (`#F6F4FB`), fields (`邮箱或账号`, optional `显示名称` in signup mode, `密码` with show/hide eye button + `忘记密码`, optional `确认密码`), full-width `41px` `#151320` submit CTA (`border-radius: 8px`), bottom mode switcher (`首次使用？创建账号` ↔ `已有账号？返回登录`).

### 3.2 Workroom Topbar & Contextual Chrome
- Height: `50px`, `padding: 0 18px`, `#FAF9FC`, `border-bottom: 1px solid rgba(43, 37, 66, 0.105)`.
- **Left**: `22×22` brand SVG mark + `序章` + `1px × 14px` sep + context title:
  - When viewing an active **Engineering Repository**: bold `#151320` repo title + faint mono version (`v0.1`, `v0.3`).
  - When in **Empty Workspace** or **Personal Space**: quiet `#56506E` `个人工作台`, empty version.
- **Right**:
  - Active Engineering Repo: `导出` (`30px` hairline `#FFFFFF` pill) + `交付终稿` (`30px` primary dark pill `linear-gradient(180deg, #25213D 0%, #151320 100%)`) + `28px` user monogram circle (`L`, `#EFEBF7`).
  - Empty Workspace or Personal Space: **ONLY** the `28px` user monogram circle (strictly hides `导出` and `交付终稿`).
  - **ZERO Topbar rating button** (inline `R1` above `C3` is the sole rating surface).

### 3.3 First-Class Bidirectional Dual-Space Switcher (`工程仓库 | 个人空间`)
1. **Top of Left `212px–216px` Rail**:
   - Container padding `11px 11px 10px`, bottom `1px solid var(--line-hair)`.
   - 2-column segmented switcher (`#EFEBF6`, `border-radius: 9px`, `padding: 2.5px`, `gap: 2px`):
     - `工程仓库 <count>` | `个人空间 <count>` (`height: 27px`, active tab `#FFFFFF` with `color: #3D3073; font-weight: 660; box-shadow: 0 1px 3px rgba(21,19,32,0.10)`).
   - Repo list shows filled `6.5px` `#5B4D96` dot for active repo and hollow `1.4px` `#9893AA` dot for inactive repos, with expandable folder tree (`README.md`, numbered folders with mono counts, deliverable files).
   - Collapses smoothly (`width: 0; opacity: 0; 0.2s var(--ease)`) via `收起导航栏` / `展开导航栏` button (`height: 24px; border-radius: 6px`).
2. **Whisper Subbar Space Switcher (Left 38px Ribbon)**:
   - Borderless inline text toggle `工程仓库 / 个人空间` (`11.4px`, active `#151320` weight `640`, inactive `#9893AA`, slash `rgba(43,37,66,0.22)`).
   - Always accessible even when the Left Rail is collapsed — zero pill-on-pill visual duplication.
   - Right of `1px` separator:
     - In Engineering Repo: underline tabs `项目简报` | `主文档` | `专家白板 · <postCount>` (`border-bottom: 2px solid #5B4D96` on active tab).
     - In Personal Space: `个人资料空间` view label + right mono count (`<N> 份原件 · 跨项目通用`).
     - In Empty Workspace: `个人工作台` view label, empty right slot.

### 3.4 Step 1 — Empty Workspace (Dual Equal Paths)
- Centered porcelain sheet (`max-width: 604px; min-height: 540px; padding: 46px 36px 44px; border-radius: 12px`).
- **Bespoke `176×68` Minimalist File-Cluster SVG Motif**: Soft `#F2EFF8` ground ellipse + tilted PDF (`-11deg`), subtle Word (`-4deg`), tilted Excel/Scan (`+11deg`) flanking central `#F5F3FA` folder (`#5B4D96` `1.55px` stroke + centered downward drop arrow).
- **Drop Path**: Title `把个人资料一股脑全拖进来`, muted subtitle (`13px`, `line-height: 1.8`), borderless inline format row (`整个文件夹 · PDF · Word · Excel · 扫描件 / 截图` — zero boxed pills), tactile dashed drop band (`max-width: 496px; padding: 16px 22px; border: 1.5px dashed #D3CCE8; background: #FAF9FD; border-radius: 11px`).
- **Equal Zero-File Path**: Hairline `或` divider (`margin: 28px 0 22px`) + 2-column row (`手头暂时没有资料？` + borderless `#5B4D96` CTA `无资料直接开始项目 →`).
- **Right Column Cold State**: Quiet bottom-anchored welcome prose (`你好，可以直接告诉我你想启动什么项目——不需要先传资料；手头有现成文件也可以随时拖进左侧「个人空间」。`), zero Heartbeat/Q3/A3-L1 noise.

### 3.5 Step 2A & 2B — Zero-File Start & Personal Space Triage
- **Step 2A (Zero-File Direct Start)**: Creates engineering repo immediately with `0` files in Personal Space, renders starter `README.md` with indigo blockquote (`资料来源：零参考件起草`), streams live drafting in `S2-D`.
- **Step 2B (Personal Space Drop & Triage)**:
  - **Drag Veil**: Full viewport `#F5F3FA` with `20px` inset `1.5px solid #5B4D96` frame (`border-radius: 14px`) + centered drop title (`松手放入个人资料空间（N 份）`); simultaneously adds `.is-drag-target` whisper cue above `C3`.
  - **Landed Personal Space**: `604px` porcelain memo (`padding: 38px 42px 44px`), header `个人资料空间` + whisper `+ 拖入更多原件` action, mono meta (`N 份原始资料 · 跨项目通用`), hairline-separated folder/file groups (`.drop-group-row`, `padding: 19px 0`), quiet footnote. Clicking any file opens its appropriate previewer (A4 / PDF / Image / Excel / Markdown-Code).

### 3.6 Step 3 — Universal `README.md` Project Briefing (`项目简报`)
- `604px` porcelain sheet (`padding: 28px 40px 40px; border-radius: 12px`).
- Monospace breadcrumb header: left `README.md`, right sync timestamp (`自动同步于 ...` or `刚刚由 Agent 初始化`).
- Authentic universal Markdown primitives ONLY:
  - `h1` (`20.5px` serif), `p` (`13.6px`, `line-height: 1.82`), `h2` (`13.5px`, weight `680`, `margin: 24px 0 11px`).
  - Hairline `.md-table` (`12.8px`, `tabular-nums`, no outer border).
  - Left-bordered `.md-quote` (`2px solid #B47120` for pending items, `2px solid #5B4D96` for notes).
  - `.md-list` with clickable underlined `#5B4D96` document links jumping straight to `主文档` / file preview, and `.md-ver-code` monospace version rows (`v0.3`, `v0.2`, `v0.1` — clickable to open Version History).
- **Zero hardcoded vertical KPI pills or bidding-specific headers.** Works identically for tenders, feasibility studies, legal contracts, financial reconciliation, or operations runbooks.

---

## 4. Rigid Fixed-Size A4 Document Viewer (`主文档`) & Exact Scaling Math

Documents MUST NEVER reflow line wraps when the viewport resizes or the left rail toggles. Every A4 sheet is rendered on a locked `794px × 1123px` coordinate plane (`210mm × 297mm` at `96 DPI`) and scaled strictly via CSS `transform: scale(s)`.

### 4.1 Sticky Zoom Bar (`36px`)
- `height: 36px; padding: 0 16px; background: #FAF9FC; border-bottom: 1px solid var(--line-hair)`.
- Left: filename (`font-weight: 620; color: #151320`) + `· A4 固定版式`.
- Right: live scroll-tracked page indicator (`第 86 / 248 页 · §4.2`) + zoom pill container (`#EFEBF6`, `border-radius: 7px`, `padding: 2px`):
  - `−` (step `-0.10`, min `0.45`) | `<pct>%` (`min-width: 34px` mono) | `+` (step `+0.10`, max `1.25`) | `1px` sep | `适配宽度` (`fit` mode, default active) | `100%` (`scale = 1.0`).

### 4.2 Exact Scaling & Layout Box Math
```ts
export const A4_WIDTH_PX = 794
export const A4_HEIGHT_PX = 1123
export const A4_MIN_SCALE = 0.45
export const A4_MAX_SCALE = 1.25
export const A4_ZOOM_STEP = 0.10
export const A4_MARGIN_COL_WIDTH = 146
export const A4_ROW_GAP = 14
export const A4_DESK_PAD_X = 28 // 14px left + 14px right

export function computeA4FitScale(viewportWidthPx: number, hasMarginNotes: boolean): number {
  const reserved = hasMarginNotes ? A4_MARGIN_COL_WIDTH + A4_ROW_GAP + A4_DESK_PAD_X : A4_DESK_PAD_X // 188px or 28px
  const availForPaper = Math.max(360, viewportWidthPx - reserved)
  const raw = Math.floor((availForPaper / A4_WIDTH_PX) * 100) / 100
  return Math.min(1.0, Math.max(A4_MIN_SCALE, raw))
}
```
- Outer layout box `.a4-scale-box`: `width: Math.round(794 * scale)px; height: Math.round(1123 * scale)px; position: relative; overflow: hidden; background: #FFFFFF; border-radius: 4px; box-shadow: var(--shadow-a4)`.
- Inner rigid page `.a4-page`: `position: absolute; top: 0; left: 0; width: 794px; height: 1123px; transform-origin: top left; transform: scale(${scale}); padding: 58px 66px 54px; border: 1px solid rgba(43,37,66,0.14)`.
- Recompute fit scale on `ResizeObserver` / `window.resize` AND `220ms` after Left Rail collapse/expand transition.
- **Discrete Stacked Sheets**: `.a4-stack` (`gap: 22px`), each `.a4-row` holds `.a4-scale-box` + optional `146px` `.a4-margin-col`.
- **Margin Notes**: `background: #FFFFFF; border: 1px solid rgba(43,37,66,0.09); border-radius: 8px; padding: 9px 10px` with `2.5px` left semantic border (Indigo `#5B4D96` synced, Glacier `#2E788A` SLA, Amber `#B47120` + `#FFFDF8` pending). Clicking a Margin Note scrolls its anchor into center view and applies `.is-focused` for `2400ms`.

---

## 5. Hybrid Swarm Board (`专家白板` — Magazine Top × Paper-CLI Lower Body)

Renders inside the Left `60%` viewport as a single elevated `#FFFFFF` porcelain sheet (`max-width: 720px; border: 1px solid #EAE7F3; border-radius: 8px; box-shadow: 0 3px 14px rgba(21,19,32,0.038); padding: 20px 24px 14px`) on the `#F6F5F9` desk.

### 5.1 Upper Section — Magazine Editorial Top
- Top row (`justify-content: space-between; align-items: flex-end`):
  - Hero metric: `36px` light (`font-weight: 300; letter-spacing: -0.04em; line-height: 0.88`) completion percentage (`80%`) + kicker (`已完成 X / Y 项里程碑`) + `16.5px` bold title.
  - Controls: live-follow toggle button (`6.5px` `#16A34A` dot with `2.6s` `breathe` animation when following, `#9893AA` static when paused).
- **3-Column Hairline Progress Strip**: `margin-top: 16px; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 18px`.
  - Label (`11.8px`) + count (`X/Y` or `X/Y 已完成` in `#15803D`), `2px` bar track (`#EFEDF6`), fill (`#5B4D96`, transitions to `#16A34A` at `100%`, `transition: width 0.45s var(--ease)`).
- Major divider: `1px solid #EAE7F3; margin: 15px 0 11px`.

### 5.2 Lower Section — Paper-CLI Body
1. **`Roster`**:
   - Header (`11px` mono): `Roster · <total> members, <working> working, <waiting> waiting`.
   - Rows: `grid-template-columns: 12px 124px 142px 84px minmax(0, 1fr); gap: 8px; height: 20px; font-size: 10.9px; font-family: var(--font-mono)`.
   - Status glyph: `6px` `#16A34A` filled circle (`● working`) vs hollow `1.3px solid #9B96AD` circle (`○ waiting`). Clicking a row toggles `filterMember` (`#F3F0FA` active highlight).
   - Folded completed members line: `10.5px` mono `#9893AA` (`• completed (N): name-1, name-2, ...`).
2. **`Posts` (Latest 10 Single-Line Waterfall)**:
   - Header (`11px` mono): indigo `Posts` + `· latest <shown> of <total> · rows <start>–<end> of <window>`, plus right `filter: <name> [clear]` when filtered.
   - 10 rows: `height: 21px; grid-template-columns: 10px 32px 34px 106px minmax(0, 1fr); gap: 6px`.
     - Columns: `>` selection caret (`#5B4D96`), `#seq` (`10.8px` bold), `HH:MM` (`10.6px` muted), `who` (`10.8px` bold), single-line body (`11.4px`, `text-overflow: ellipsis`) with inline semantic tokens (`@name` `#6741B8`, `[done]`/`**PASS**` `#15803D`, `[stall]` `#B45309`).
   - Selected row fill `#F3F0FA` (ink `#3D3073`); newly arriving live post plays `rowPop` (`#E7E1F8 → #F3F0FA`, `0.8s`).
3. **`Message` Master-Detail Reader**:
   - Displays full selected post (`12px`, `line-height: 1.6`, `padding-left: 8px`) with clickable `#2563A8` document jump buttons navigating directly to `主文档` section/page/highlight.
4. **CLI Footer (`10.5px` mono, `border-top: 1px solid #EAE7F3`)**:
   - Position line: `Post <row>/<window> (seq #<seq> by <who> · <ago>)`.
   - Interactive shortcut hints: **`p`** filter · **`f`** follow · **`z`** zoom/unzoom (hides Magazine Top & Roster to maximize Posts + Message) · **`enter`** hide/show message (plus `↑`/`↓` or `j`/`k` row navigation).

---

## 6. Right 40% Pure `#FFFFFF` Conversation Column

### 6.1 Layer 1 — `S2-D` Open Stream & 7×4 In-Place Lifecycle Matrix
- **Background**: Strictly `#FFFFFF`, `padding: 14px 24px 12px`, `gap: 8px`. **ZERO bubbles, cards, or grey boxes around messages or process traces.**
- **User Prompt Row**: `grid-template-columns: 14px minmax(0, 1fr) auto; gap: 7px`.
  - Prefix `❯` (`12.6px` mono bold `#5B4D96`), text (`12.8px` weight `630` `#2D235C`), timestamp (`10.4px` mono `#ADA8BC`).
  - Optional attachments render inline as a single-line whisper branch tree (`↳ <icon> filename · size`, `11.4px`, `#5D5775`).
- **1px Trace Rail**: `margin-left: 5px; padding-left: 13px; border-left: 1px solid #ECEAF4; gap: 3px–5px`.
- **Single-Line Non-Expandable Event Row**: `grid-template-columns: 14px minmax(0, 1fr); gap: 6px; font-size: 11.8px; white-space: nowrap; overflow: hidden`.
- **Every event updates strictly IN-PLACE by `eventId`** across 4 states:
  1. **Running (`running`)**: `12px` spinning twilight-indigo SVG arc (`1.2s linear infinite`), verb `#5B4D96` (`weight 620`), live `0.1s` mono timer `#5B4D96`, context text with `M1` shimmer sheen (`1.95s` slide).
  2. **Done (`done`)**: `7.5px` hollow ring (`○`) for `thought` or `5px` solid dot (`●`) for actions in `#9A96A8`, verb `#524E63`, ctx `#848094` (calm monochrome).
  3. **Waiting / Warn (`waiting`)**: `8.5px` half-filled circle (`◐`) in `#B47120`, verb `#824D10`, ctx `#8A7A65` (**ZERO amber box**).
  4. **Fault / Skipped (`failed`)**: `✕` glyph in `#B84A58`, verb `#8D323E`, ctx `#8E7579` (**ZERO crimson box**).

| # | Event `kind` | Running (`◔` Indigo + Shimmer) | Done (`○`/`●` Slate Mono) | Waiting (`◐` Amber) | Failed (`✕` Crimson) |
| --- | --- | --- | --- | --- | --- |
| 1 | `thought` | `◔ 正在思考 14.2s (实时思考摘要…)` | `○ 思考了 32.0s (最终结论摘要)` | `◐ 思考受阻 (缺基准原件)` | `✕ 思考已中断 (用户停止)` |
| 2 | `read` | `◔ 正在查阅文件 2.4s (补遗.pdf…)` | `● 查阅了 4 份文件 (摘要)` | `◐ 等待文件解密 (受密码保护)` | `✕ 跳过损坏扫描件 (无法 OCR)` |
| 3 | `spawn` | `◔ 正在派出 3 位专才 1.1s (角色…)` | `● 派出了 3 位专才 (角色…)` | `◐ 1 位专才排队中 (等待槽位)` | `✕ 专才启动失败 (已回退主引擎)` |
| 4 | `message_subagent` | `◔ 正在联络专才 0.8s (目标 · 指令…)` | `● 已联络 1 位专才 (目标 · 已送达)` | `◐ 等待专才读取 (指令已入队)` | `✕ 联络超时已重试 (转主引擎)` |
| 5 | `wait_subagent` | `◔ 正在等待 2 位回执 18.4s (列表…)` | `● 已收到 2 份回执 (汇总结论)` | `◐ 等待确认 (缺外部佐证)` | `✕ 1 份回执异常 (已采用部分结果)` |
| 6 | `canvas_focus` | `◔ 正在定位左侧预览 0.4s (《文件》)` | `● 已在左侧打开 《文件》 §4.2` | `◐ 目标文档同步中 (等待落盘)` | `✕ 左侧定位失败 (未完成索引)` |
| 7 | `cron` / `feedback` | `◔ 正在执行定时巡检 3.2s (内容…)` | `● 定时巡检通过 / 已提交改进反馈 (不含项目原文)` | `◐ 巡检检出临期项 (摘要)` | `✕ 本次巡检已跳过 (工作区锁定)` |

- **Open Pure-White Assistant Answer**: Directly on `#FFFFFF` (`12.6px`, `line-height: 1.56`, `#151320`), clean borderless `.open-table` (only bottom hairlines), optional `.open-pending` (`border-left: 2px solid #B47120; padding: 1px 0 1px 10px`).

### 6.2 Layer 2 — Heartbeat + `T1` Rotating Tip + `Q3` Queue / `R1` Inline Rating (Above `C3`)
- **Live Heartbeat + `T1` Vertical Roll-Up Rotating Tip** (Running mode ONLY; collapses smoothly to `max-height: 0; opacity: 0; margin-bottom: 0` in idle state):
  - Top line: `16px` Braille spinner (`85ms` frame tick: `☷ ⣷ ⣯ ⣟ ⡿ ⢿ ⣻ ⣽ ⣾`, `#5B4D96`) + `12.2px` bold status message + right tabular elapsed seconds (`#3D3073`).
  - Tip line: `└` (`#B47120`) + `18px` `overflow: hidden` viewport; rotates every `4500ms` via GPU `transform: translateY()` + `opacity` (`380ms–420ms` `cubic-bezier(0.22, 1, 0.36, 1)`); pauses on hover.
- **Founder-Locked `Q3` Queued Messages** (Running mode ONLY, strictly hidden when idle or queue empty):
  - `margin: 2px 0 8px 4px; padding: 1px 0 1px 11px; border-left: 2px dashed #ACA2D6; max-height: 82px; overflow-y: auto`.
  - Each row (`min-height: 22px`): left `❯` (`#A59BCE`) + single-line truncated message (`#3D3854`).
  - **ZERO `排队 1/2` counter text!**
  - Right controls — strictly 3 compact icons/actions:
    1. Paper-plane SVG + `立即` (`#6B5EA8`, hover `#F5F3FA` / `#3D3073`) — priority send immediately.
    2. Pencil SVG `✎` (`21×21`, `#938EA6`, hover indigo tint) — pull back into `C3` input for editing.
    3. Close SVG `×` (`21×21`, `#938EA6`, hover `rgba(180,68,85,0.10)` / `#9F2D42`) — remove from queue.
- **Founder-Locked `R1` Zero-Box Inline `1–5` Rating** (Idle post-milestone / post-delivery mode ONLY; **never overlaps Heartbeat or `Q3`**):
  - Pure `#FFFFFF`, `padding: 8px 2px 9px; border-top: 1px solid #EFEDF6`.
  - **Phase 1 (`ask`)**:
    - Row 1: `☆ 本次体验如何？直接输入 1–5 评分` | right cue `输入其他内容即忽略` (`11.2px`, `#9893AA`).
    - Row 2 (`padding-left: 16px`): clickable scale `1 很差 · 2 偏弱 · 3 一般 · 4 顺手 · 5 极佳` (digits bold mono `#3D3073`).
    - **Dual Input Capture**: Pressing Enter in `C3` with exact `/^[1-5]$/` OR clicking a digit transitions to Phase 2 **without posting anything to `S2-D`**.
    - **Auto-Dismiss Invariant**: Submitting ANY non-`1..5` text in `C3` **immediately collapses `R1` to `0px`** and submits the user's message normally into `S2-D ❯`. Pressing `Esc` silently dismisses `R1`.
  - **Phase 2 (`followup`)**:
    - Swaps in-place (`fadeSwap 0.2s`): `✓ 已记 N 分` (`#B47120` for `1–3`, `#247A5E` for `4–5`) + tailored suggestion prompt (`哪一块最不顺手？…` for `1–3`, `有什么建议或最满意的地方？…` for `4–5`) + `跳过` button.
    - `C3` pill switches to `.is-rating-followup` (`background: #FFFFFF; border-color: #C9C1E6`), placeholder `输入改进建议，或直接空回车跳过…`.
    - Submitting text (or empty Enter / `Esc` / `跳过`) calls `POST /api/feedback/rating` with `{ projectId, rating, comment, trigger }` — still zero pollution in `S2-D`!
  - **Phase 3 (`thanks`)**:
    - Swaps in-place to `✓ 感谢你的 N 分反馈[与建议]，已直达产品团队` (`#247A5E`) + `2.6s 后自动收起`, then smoothly collapses to `max-height: 0; opacity: 0` after `2600ms`.

### 6.3 `C3` Soft-Mist Pill Composer
- `background: #F5F4F9; border: 1px solid #E7E4F1; border-radius: 22px; min-height: 44px; padding: 6px 6px 6px 16px`.
- Focus-within: `background: #FFFFFF; border-color: #8879C2; box-shadow: 0 0 0 3px rgba(91, 77, 150, 0.10)`.
- **ZERO leading `+` button!** Left-to-right contents: transparent `<input>` (`13px`, placeholder `#858099`) + right ghost paperclip (`28×28`, `#827D96`) + `#1A1728` circular `32×32` upward-arrow send orb (hover `#5B4D96`).

### 6.4 Layer 3 — `A3-L1` All-Left Single-Line Live-Action Console (Below `C3`)
- **Fixed 4-Row Viewport**: `margin-top: 9px; height: 100px; overflow-y: auto; display: flex; flex-direction: column; gap: 1px` (`4 × 24px` rows + `3 × 1px` gaps = `99px` visible). Hover-only `3px` scrollbar.
- **All-Left Natural Flow**: `justify-content: flex-start; gap: 7px; height: 24px; padding: 0 7px; border-radius: 6px`. Zero wide right-aligned chasm.
- **Grammar**: `<6px dot> <Primitive>(<honest real name>) [<#F4F2FA model/clock chip>] <reassuring live verb> · <tabular clock>`
  - Allowed primitives: `Swarm(...)` (`d-ind`), `TeamWork(...)` (`d-cya`), `Agent(...)` (`d-ind`/`d-cya`/`d-amb`), `Cron(...)` (`d-pin`, chip = schedule time, status = `运行中` / `持续值守` in `#247A5E`).
  - Reassuring live verbs (4–7 chars): `思考推演中…`, `查阅文件中…`, `发送消息中…`, `等待回执中…`, `撰写修订中…`, `协同核验中…`, `讨论推进中`, `运行中`, `已完成`, `已收口`.
- **Strict Clickability Matrix**:
  - **`Swarm(...)`**: Whole row is `<button class="fn-row-click">` — hover `#F7F5FC`, active `#F3F0FA`, trailing `↗` (`margin-left: auto; color: #5B4D96`) reveals on hover/active; clicking focuses Left `60%` `专家白板` tab.
  - **`TeamWork(...)` / `Agent(...)` / `Cron(...)`**: Strictly non-clickable `<div class="fn-row-static">` (`cursor: default`). **ZERO `查看白板` button anywhere!**
- **Dynamic Non-Clickable Scroll Counter (`↓ N more`)**:
  - Sits directly below `.agent-viewport`: `height: 18px; padding: 2px 7px 0; font-family: var(--font-mono); font-size: 10.8px; color: #938EA6; pointer-events: none; user-select: none`.
  - Dynamic formula on scroll: `remaining = Math.max(0, totalItems - 4 - Math.round(viewport.scrollTop / 25))`. Hidden (`visibility: hidden`) whenever `remaining <= 0` (including `totalItems <= 4`).

---

## 7. Strict Bans Checklist (Hard Audit Gate — Zero Exceptions)

Every PR and visual audit MUST verify **ZERO** occurrences of all 15 prohibited anti-patterns:

1. **0 `backdrop-filter`** (`backdrop-filter` / `-webkit-backdrop-filter`) anywhere in CSS or inline styles.
2. **0 boxes/bubbles in `S2-D`**: No grey/tinted cards, borders, or message bubbles wrapping user prompts, process trace rows, warning/fault rows, or assistant answers.
3. **0 click-to-expand on process rows**: No `<details>`, `<summary>`, accordions, or row expansion on `S2-D` trace rows or `A3-L1` task rows.
4. **0 fake file cards in chat**: Never render redundant "定位/下载" file cards inside the right stream when the Agent updates or opens a document; use `container_canvas_focus` + 1 static `S2-D` trace row (`已在左侧打开 《...》`).
5. **0 leading `+` button in `C3`**: Attachment upload lives ONLY on the right-side ghost paperclip icon (plus drag-and-drop).
6. **0 Obsidian / dark-mode workroom panels**: The entire workroom (`Topbar`, `Left 60%`, `Right 40%`, `Swarm Board`, `A4`, `IdentityDialog`) is strictly light porcelain.
7. **0 hardcoded domain-only / bidding-only pills or fake personas**: Never hardcode `评分覆盖 98.4%`, `已核 356 份`, `专属顾问`, or bidding-specific KPI strips into shell chrome or universal `README.md`.
8. **0 `innerHTML` / `outerHTML` / `insertAdjacentHTML` XSS sinks**: Production web code MUST construct DOM nodes via `document.createElement` + `textContent` / safe structured renderers — never interpolate untrusted user, file, or agent strings into HTML strings.
9. **0 Topbar rating button**: Rating entry is exclusively the transient `R1` inline prompt above `C3`.
10. **0 `排队 1/2` text in `Q3`**: Only `2px dashed #ACA2D6` left border, `❯`, message text, and 3 controls (Paper-plane `立即`, Pencil `✎`, `×`).
11. **0 `查看白板` button & 0 click handlers on non-Swarm `A3-L1` rows or `↓ N more`**: Only `Swarm(...)` whole-row is clickable.
12. **0 internal jargon or secret/path leaks**: Never expose `沙箱`, `本单文件`, `中控台`, `container_*`, `prj_*`, `C:\`/`D:\`/`/Users/`, or tokens/keys to customer UI.
13. **0 native `window.confirm()` / `window.alert()` / `window.prompt()` or center-screen blocking destructive modals**: All destructive or version-restore confirmations use anchored porcelain micro-confirmation popovers (`.confirm-popover`) with zero `backdrop-filter`.
14. **0 noisy red numeric counter badges on the Topbar notification bell**: Unread cross-project activity is signaled exclusively by a quiet `6px` twilight-indigo (`#5B4D96`) dot.
15. **0 loud SaaS pricing badges, gold crowns, or blocking quota-exhausted red error modals**: Plans & Entitlements use serene porcelain sheets (`套餐与额度`), a quiet `11px` lock glyph on gated tabs, non-blocking `32px` top whisper strips, and in-place `◐` pause rows on the `S2-D` rail.

---

## 8. Supplemental Views & Production Edge-State Addenda (Design QA Gate)

`@supplemental-designer` and `@ux-edge-designer` jointly act as **Visual & Design QA Gatekeepers** on all Wave 2 frontend builds before merge. All secondary and edge-state surfaces inherit Sections 1–7 verbatim (0 `backdrop-filter`, 0 native `window.confirm()`, 0 Obsidian panels, 40%+ porcelain whitespace).

### 8.1 Addendum A — Non-Word File Previews, Version History, Delivery Close-Out & Account Popover (Verified @ `1440×900`)

> **Source Prototypes**: `art-supplemental-file-previews.html` (`?view=pdf|image|sheet|markdown|code`) & `art-supplemental-delivery-versions.html` (`?view=versions|delivery|account`).

1. **Shared `36px` Sticky Viewer Sub-Toolbar (`.viewer-bar`)**:
   - Sibling to the A4 zoom bar: `height: 36px; padding: 0 16px; background: #FAF9FC; border-bottom: 1px solid var(--line-hair)`.
   - Left: bold filename (`font-weight: 630; color: #151320`) + faint mono metadata (`10.3px`).
   - Right: live indicator + `#EFEBF6` `border-radius: 7px` zoom/mode pill container (`z-btn` `21px` height).
2. **PDF Preview (`previewKind: "pdf"`)**:
   - Rigid virtualized fixed-ratio stacked `794×1123` pages (identical `transform: scale(s)` engine to A4 Doc, `gap: 22px`, `padding: 20px 20px 44px`).
   - Left `34px` mono page-number gutter (`P.19`, active page `#5B4D96` bold); sticky `36px` zoom bar (`− / % / + / 适配宽度`) + scroll page indicator.
3. **Image / Scan Preview (`previewKind: "image"`)**:
   - Centered elevated `#FFFFFF` porcelain mat (`border: 1px solid #EAE7F3; border-radius: 10px; padding: 14px; box-shadow: 0 2px 6px rgba(21,19,32,0.04), 0 20px 44px -26px rgba(21,19,32,0.24)`) on `#F6F5F9` desk (`padding: 26px 28px 30px`).
   - Quiet `36px` toolbar: `− / % / + | 适配 | ↻ 旋转` (`90deg` CSS transform; ZERO bloated photo-editor chrome).
   - Whisper 1-line OCR caption below mat (`6px` `#247A5E` dot + collapsible `#FFFFFF` OCR text drawer).
   - When opened from `个人空间`, Topbar strictly hides project `导出` / `交付终稿` buttons.
4. **Excel / CSV Sheet Preview (`previewKind: "spreadsheet"`)**:
   - Zero green Excel-clone chrome! Single elevated `#FFFFFF` `.sheet-card` (`border: 1px solid #EAE7F3; border-radius: 10px`) inside `18px 20px 20px` `#F6F5F9` desk.
   - Dual sticky header rows: `24px` mono column letters (`A`–`G`, `#FAF9FC`, active column `#5B4D96` on `#F5F2FB`) + `34px` column headers (`#F8F7FC`, bottom `1.5px solid rgba(43,37,66,0.14)`).
   - `30px` mono row-number gutter (`#FAF9FC`), `36px` tabular-num data rows (`border: 1px solid rgba(43,37,66,0.055)`), Twilight Indigo focus cell (`#F6F3FC`, `inset 0 0 0 1.5px #5B4D96`, `#3D3073`), amber callout cell (`#FFFDF8` / `#8A500E`), total row (`#FAF9FC`, top `1.5px`).
   - `38px` bottom sheet-tab bar (`#FAF9FC`, active tab `#FFFFFF` with `border-top: 2px solid #5B4D96`) + right-aligned mono selection summary (`SUM` / `COUNT`).
5. **Markdown & Code Reader (`previewKind: "markdown" | "code"`)**:
   - `604px` `#FFFFFF` `.md-porcelain` / `.code-full-sheet` (`border-radius: 12px; padding: 26px 36px 30px`) on `#F6F5F9` desk.
   - Light porcelain code card (`.code-card`: `#FAF9FC` `31px` header with filename + ghost `复制` button, `#FFFFFF` body in `Cascadia Mono` `11.6px`, `38px` line-number gutter `#B4AFC4`, restrained light syntax tokens: keywords `#5B4D96`, strings `#1E7458`, numbers `#2E788A`, comments `#8F8AA3` italic).
6. **Non-Modal Version History & Diff (`版本记录`)**:
   - Triggered by clicking Topbar version tag (`v0.3`), doc subbar version chip, or `README.md` version link — auto-collapses repo tree rail and splits Left `60%` into:
     - Left `240px` timeline rail (`#FAF9FC`): vertical `1px` `#EAE7F3` spine, `7px` status dots (`#15803D` current, `#5B4D96` selected, hollow `#9893AA` past), mono version code + `+N/-M` diff stats (`#15803D` / `#9F2D42`).
     - Right diff stage (`#F6F5F9`): `42px` sticky diff bar (`v2.3 → v2.4`, `内联对比 | 逐行对比` switch, `恢复此版本` hairline pill) + `576px` porcelain diff sheet.
     - Diff tokens: deletions `#FDF1F3` / `#9F2D42` strikethrough (`2px` `#C6556A` left bar in line mode); additions `#ECF9F1` / `#12613A` bold (`2px` `#2A9261` left bar in line mode).
     - **Safe Non-Modal Inline 1-Click Restore Bar**: Clicking `恢复此版本` reveals an inline `#FFFFFF` strip (`border-left: 3px solid #5B4D96`) directly above the diff sheet (`确认恢复为 v2.5`, explicitly retaining `v2.4` immutably; ZERO `window.confirm()`!).
7. **Delivery Close-Out Sheet (`交付终稿` → `R1` Inline Rating Transition)**:
   - Clicking Topbar `交付终稿` opens a calm `594px` `#FFFFFF` `终稿交付确认单` inside Left `60%` (zero full-screen celebration confetti or blocking modal!).
   - Structure: green dot kicker (`交付就绪`) + `返回主文档` link, `21px` serif title, hairline-separated pre-delivery checklist (`✓` `#15803D` checks + `6.5px` `#B47120` amber pending notice), direct export file rows (`.docx` / `.pdf` / `.zip` with whisper `#5B4D96` download action), footer with `确认交付并归档` `#151320` pill.
   - Confirming delivery transitions session state to `已交付` (`#ECF9F1` / `#15803D` pill) and automatically reveals the founder-locked **`R1` inline `1–5` rating prompt above `C3`** (posting to `POST /api/feedback/rating` with `trigger: "delivery_closeout"`).
8. **Minimal Account Popover (Topbar `L` Monogram)**:
   - Fixed solid `#FFFFFF` popover (`top: 56px; right: 18px; width: 288px; border: 1px solid rgba(43,37,66,0.14); border-radius: 12px; box-shadow: 0 6px 16px -6px rgba(21,19,32,0.08), 0 22px 48px -20px rgba(21,19,32,0.24)` — **ZERO `backdrop-filter`**).
   - Active `L` trigger receives `#FFFFFF` fill + `#5B4D96` border + `0 0 0 3px rgba(91,77,150,0.14)` ring.
   - Sections separated by `1px solid #EFEBF5`:
     1. Identity header (`36px` monogram, display name, mono email, `5.5px` `#15803D` bound AgentRouter status dot).
     2. Plan & Swarm entitlement row (plan name + calm `#F3F0FA` `#3D3073` pill e.g. `专家团协同已开启`, zero spammy upsell banners).
     3. Quota section (`3px` hairline `#EFEDF6` bar with `#5B4D96` fill + mono usage readout + quiet billing link).
     4. Menu list (`32px` hover `#F5F3FA` rows + separator + `退出登录` hovering `#FDF1F3` / `#9F2D42`).

### 8.2 Addendum B — Production Edge-States & Resilience UX (`@ux-edge-designer`)

> **Source Prototype**: `D:\AgentTeam\.artifacts\workroom-design-lab-20261225\art-supplemental-edge-states.html` (verified across 7 scenes at `1440×900` and `1280×800`, 0 `backdrop-filter`, 0 native `window.confirm()`, 0 red counter badges).

- **Semantic Edge-State Tokens**:
  - Amber whisper / line: `--amber-whisper: #FCF9F2`, `--amber-line: rgba(180, 113, 32, 0.20)` (ink `#8A500E`, dot `#B47120`).
  - Emerald recovery soft fill: `--emerald-soft: #F2FAF6` (ink `#16805C`).
  - Muted crimson fault family: `--fault: #B84A58`, `--fault-ink: #8D323E`, `--fault-ctx: #8E7579`, `--fault-whisper: #FDF8F9`, `--fault-line: rgba(184, 74, 88, 0.20)`.

1. **Family 1 — Connection, Generation Control & Resilience (`?scene=resilience`)**:
   - **Whisper Top-of-Right-Column SSE Reconnect Strip (`.sse-whisper`)**:
     - Scoped strictly inside the Right `40%` column directly beneath the `38px` subbar — **never blocks or dims Left `60%` A4 reading**.
     - Dimensions & styling: `height: 30px; padding: 0 var(--stream-px); background: #FCF9F2; border-bottom: 1px solid rgba(180, 113, 32, 0.20); font-size: 11.4px; color: #8A500E`.
     - Contents: `6px` pulsing `#B47120` dot + `SSE 连接中断 · 正在重连 (2s)…` (tabular mono seconds) + whisper `#8A500E` `立即重连` link (`font-weight: 560`).
     - Recovery lifecycle: transitions to `.is-recovered` (`background: #F2FAF6; border-bottom-color: rgba(22, 128, 92, 0.18); color: #16805C`, `连接已恢复 · 已自动补齐断点事件流`) then collapses smoothly via `.is-collapsed` (`height: 0; opacity: 0; border-bottom-width: 0; transition: height 0.24s var(--ease), opacity 0.2s ease`).
   - **Zero-Jump `C3` Stop (`■`) ↔ Send/Queue (`↑`) Orb**:
     - Reuses the exact fixed `32×32` circular `.c3-orb` (`30×30` at `≤1340px`) with **0px horizontal or vertical layout shift**.
     - **Running + Empty Input (`.c3-orb.is-stop`)**: `background: #EFEBF6; border: 1px solid rgba(91, 77, 150, 0.24); color: #2A253D` containing a crisp `9.5×9.5` `border-radius: 2px` square (`■`). Hover shifts to `#FBECEF` / `rgba(184, 74, 88, 0.34)` / `#8D323E`; tooltip `停止本轮生成 (Esc)`.
     - **Running + Non-Empty Input (`value.trim().length > 0`)**: Morphs in-place to the standard `#1A1728` `↑` orb (hover `#5B4D96`) so the user seamlessly queues a follow-up into `Q3` without cancelling the running turn.
   - **Inline `S2-D` Fault Recovery Row (`.p-row.is-fault`)**:
     - Strictly borderless on the `1px #ECEAF4` trace rail (**zero red error boxes**): `✕` glyph (`#B84A58`) + verb (`#8D323E`, e.g. `本轮生成中断`) + `·` + inline `#5B4D96` `点击重试` link + muted context (`#8E7579`, e.g. `(上游连接超时，已保留前 2 步上下文)`).
   - **Long-Task Reassurance**:
     - Running row renders `◔ 深度校核中 46.2s` + `M1` shimmer + reassuring Layer-2 heartbeat & tip (`可放心浏览其他项目，完成后会在右上角静默提醒`).

2. **Family 2 — Partial Upload Failure Retry, Anchored Porcelain Micro-Confirmations & Empty Search (`?scene=upload`, `?scene=search`)**:
   - **Partial Batch Upload Failure Strip (`.upload-fault-strip`)**:
     - Sits cleanly inside the Personal Space porcelain memo: `background: #FDF8F9; border: 1px solid rgba(184, 74, 88, 0.20); border-left: 2.5px solid #B84A58; border-radius: 9px; padding: 13px 16px 12px`.
     - Header row: `✕ 18 份中 16 份已入库 · 2 份失败` (`#8D323E`) + right controls `全部重试` (`#5B4D96` subtle hairline pill) and `忽略` (`#848094`).
     - Per-file failure rows separated by `1px solid rgba(184, 74, 88, 0.12)`: filename + size (`mono`) on left, concise failure reason (`超过单文件上限 (50 MB)` / `网络中断`) + individual `重试` (`#5B4D96`) or `移除` (`#848094`) action on right.
     - Transitions to `.is-resolved` (`background: #F2FAF6; border-color: rgba(22, 128, 92, 0.20); border-left-color: #16805C; color: #16805C`) when all failed items are retried or removed.
     - Synchronized Left Rail cue (`.rail-fail-cue`): `✕ N 份上传未完成 | 处理`, and accurate rail counter (`个人空间 16` excluding failed files).
   - **Anchored Porcelain Micro-Confirmation Popover (`.confirm-popover`)**:
     - Replaces every `window.confirm()` and center-screen modal for destructive or restore actions (`删除文件`, `归档项目`, `恢复历史版本`).
     - Solid `#FFFFFF` card (`width: 246px`, or `186px` when anchored inside Left Rail), `border: 1px solid rgba(43, 37, 66, 0.14); border-radius: 10px; box-shadow: 0 14px 34px -14px rgba(21, 19, 32, 0.24); padding: 13px 15px 12px`, `8×8` `45deg` caret (`::before`), **ZERO `backdrop-filter`**.
     - Actions (`height: 26px`, `font-size: 11.4px`): ghost `取消` (`#76718B`) + either Danger Confirm (`background: #FDF3F5; border: 1px solid rgba(184, 74, 88, 0.30); color: #8D323E`, hover `#B84A58` / `#FFFFFF`) or Safe Restore Confirm (`background: #F5F3FA; border: 1px solid rgba(91, 77, 150, 0.26); color: #3D3073`, hover `#5B4D96` / `#FFFFFF`). Closes cleanly on `Esc`, outside click, or action completion.
   - **Calm Search & Zero-Match Empty State (`?scene=search`)**:
     - Whisper `27px` search input inside Left Rail (`.rail-search-input`, `border-radius: 7px; font-size: 11.6px`) with trailing `×` clear button.
     - Synchronized zero-match states: compact `.rail-empty-search` in Left Rail + centered `.empty-search-canvas` in Personal Space featuring a `32×32` line-art search glyph (`1.35px` stroke), `18px` serif title (`没有匹配「关键词」的原件`), active filter pill with `×`, and whisper action links (`清空关键词 · 在工程仓库中检索 → · 拖入相关原件`).

3. **Family 3 — `1280×800` Compact Laptop Responsive Spec (`@media (max-width: 1340px)`) (`?scene=compact`)**:
   - **Locked Compact Tokens (`≤ 1340px`)**:
     - `--rail-w: 196px` (from `212px`), `--stream-px: 18px` (from `24px`), Topbar `height: 48px; padding: 0 14px`, pane ribbon `height: 36px; padding: 0 12px`, A4 zoom bar `height: 34px`, `C3` pill `min-height: 41px`, `C3` orb `30×30`, `A3-L1` viewport `max-height: 108px`, `A3-L1` row height `21px` (`font-size: 11.3px`).
   - **Smart Rigid A4 Auto-Fit & Margin-Notes Folding**:
     - When `window.innerWidth <= 1340` AND Left Rail (`196px`) is open, `.a4-margin-col` (`140px`) folds automatically (`is-folded`) and surfaces a `22px` zoom-bar toggle button (`边注 · N`, `.a4-notes-toggle`) so the Rigid `794×1123` A4 paper renders crisply at **`69%`** without horizontal overflow.
     - Collapsing Left Rail (`收起导航`) automatically restores side-by-side Margin Notes (`140px`) alongside **`74%`** Rigid A4 paper (`avail = deskW - pad - (foldMargin ? 0 : 152)`, `scale = clamp(0.46, 1.0, avail / 794)`).
   - **Right `40%` (`512px`) Zero-Clip Guarantee**: All `Q3` rows (message text + all 3 controls: `立即`, `✎`, `×`) and all `A3-L1` rows (`Swarm`, `TeamWork`, `Agent`, `Cron`, `↓ N more`) remain 100% visible with zero horizontal clipping.

4. **Family 4 — Async Cross-Project Background Notification (`?scene=notify`)**:
   - **Topbar Whisper Bell (`.notify-bell-btn`)**:
     - `28×28` circular button placed directly left of User Monogram `L`. Unread state displays ONLY a `6px` `#5B4D96` dot (`border: 1.5px solid #FAF9FC`) at top-right (**ZERO red numeric counter badges**).
   - **Porcelain `跨项目动态` Popover (`.notify-popover`)**:
     - `width: 328px; top: calc(100% + 9px); right: -6px; background: #FFFFFF; border: 1px solid rgba(43, 37, 66, 0.13); border-radius: 11px; box-shadow: 0 18px 42px -18px rgba(21, 19, 32, 0.24)` with top-right caret (**ZERO `backdrop-filter`**).
     - Header (`跨项目动态` + `全部已读` whisper link), unread row soft tint `#FAF9FE` with `6px` `#5B4D96` dot, concise summary, and direct `查看初稿 →` project-switch link; footer reassurance (`仅在后台长任务完成或需确认时静默提醒，不打断当前输入`).
   - **Calm 4s Auto-Dismiss Porcelain Toast (`.cross-toast`)**:
     - Anchored inside Left `.main-viewport` over the `#F6F5F9` desk (`position: absolute; left: 18px; bottom: 18px; width: 348px; background: #FFFFFF; border: 1px solid rgba(43, 37, 66, 0.13); border-radius: 10px; box-shadow: 0 12px 32px -14px rgba(21, 19, 32, 0.22)` — **ZERO `backdrop-filter`**).
     - Left `7px` `#16805C` emerald dot + kicker (`<Project Name> · 后台完成`) + deliverable summary; right `查看 →` (`#5B4D96`) + `×` dismiss; bottom `2px` `#F2EFF9` track with `#5B4D96` `4000ms` auto-dismiss hairline (pauses on hover).
     - **Zero Focus-Steal Invariant**: Displaying or dismissing `.cross-toast` NEVER shifts keyboard focus, NEVER obscures Left Rail, and NEVER interrupts active user typing inside Right `C3`.

### 8.3 Addendum C — Modular Plans, Monthly Tiers & Entitlements (`套餐与额度`, `@supplemental-designer`)

> **Source Prototype**: `D:\AgentTeam\.artifacts\workroom-design-lab-20261225\art-supplemental-plans-entitlements.html` (verified across 4 `1440×900` PNGs: `supp-08-plans-and-quotas.png`, `supp-09-swarm-entitlement-gate.png`, `supp-10-quota-low-warning.png`, `supp-11-quota-exhausted-pause.png`; 0 `backdrop-filter`, 0 loud SaaS badges, 40%+ whitespace).

- **Modular Drop-In Config Architecture (`EntitlementConfig`)**:
  - Decouples app-level monthly tiers (`tiers[]`, `billingCycle: 'monthly' | 'annual'`, `currentTierId`) from unified `AgentRouter` shared credits (`usage.sharedBalanceCny`, `autoBalanceFallback`), allowing any future vertical Business Container App to plug in custom tier definitions without modifying layout chrome.
- **View 1 — Modular Plan & Quota Sheet (`套餐与额度`, `?scene=plans`, reachable from Account Popover `L`)**:
  - Auto-collapses the Left `212px` Rail so the elevated `#FFFFFF` `.plans-sheet` (`max-width: 786px; border: 1px solid #EAE7F3; border-radius: 12px; box-shadow: 0 16px 40px -28px rgba(21, 19, 32, 0.20); padding: 24px 30px`) breathes inside Left `60%` while the Right `40%` conversation stays live and untouched.
  - **Header**: Mono kicker (`PLANS & ENTITLEMENTS · AGENTROUTER UNIFIED BILLING`), `20.5px` serif title `套餐与额度`, segmented cycle pill (`.cycle-seg`, `#EFEBF6` track, `24px` buttons: `按月订阅 | 按年订阅 省 17%`), and whisper `← 返回文档` link.
  - **Current Plan & AgentRouter Shared Credits Ribbon (`.quota-ribbon`)**:
    - `#FAF9FC`, `1px solid #EAE7F3`, `border-radius: 10px`, `padding: 15px 18px`, `grid-template-columns: 1.25fr 1px 1fr; gap: 18px`.
    - Left column: active tier + `#F3F0FA` `#3D3073` pill (`专家团已解锁`), mono usage (`used / limit`), `3px` `#EAE7F3` track with `#5B4D96` fill, renewal date + `消耗明细 ↗`.
    - Right column: `AgentRouter 统一余额` (`17px` mono `¥ 248.60`) + cross-app shared caption + `账单与充值 ↗`.
  - **Serene 3-Tier Porcelain Grid (`.tier-grid`)**:
    - `grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px` (`基础版 ¥99/月`, `专业协同版 · Pro ¥299/月` unlocking Swarm 12 并发, `企业尊享版 ¥980/月`; annual equivalents `¥82 / ¥249 / ¥820`).
    - Active tier card (`.tier-card.is-current`): `border-color: rgba(91, 77, 150, 0.28); background: #FDFCFF; box-shadow: 0 10px 26px -22px rgba(91, 77, 150, 0.36)`.
    - Price display: `26px` weight `400` mono (`letter-spacing: -0.03em`); feature checklist uses crisp `✓` (`#247A5E` / `#5B4D96`) and muted `—` (`#CBC6D8`). `33px` pill CTAs (`is-outline`, `is-current-btn`, `is-solid` `#151320`).
  - **Auto-Fallback Switch Footer (`.plans-foot-row`)**:
    - Top hairline separator, copy `额度用尽时自动使用 AgentRouter 余额续接` + `34×19` `.calm-switch` (`#EAE7F3` off, `#5B4D96` on).
- **View 2 — Swarm Entitlement Calm Gate (`未开通 Swarm 档位态`, `?scene=swarm-gate`)**:
  - Subbar `专家白板` tab displays a subtle `11×11` hairline lock glyph (`.tab-lock-glyph`; **zero gold crowns or modal walls**).
  - Centered `.gate-sheet` (`max-width: 576px; padding: 28px 38px 34px; #FFFFFF; 1px solid #EAE7F3; border-radius: 12px`) inside Left `60%`: `176×56` minimalist hairline Swarm node SVG motif (`#5B4D96` coordinator node connected to 3 worker pills), `21px` serif title `开启专家团多角色并行协同`, 3 hairline capability rows (`96px 1fr`: `并行分工推进` / `白板全程透明` / `数据无损延续`), footer with quiet mono price (`¥ 299 / 月 · 含 25,000 额度`), `继续使用单 Agent 模式`, and `35px` `#151320` CTA pill `升级至专业协同版 →`.
- **View 3 & 4 — Graceful Quota Low Warning & Exhausted Calm Pause (`?scene=quota-low`, `?scene=quota-exhausted`)**:
  - **Top-of-Right-Column Whisper Quota Strip (`.quota-whisper-bar`, `height: 32px; padding: 0 18px`)**:
    - **Low Warning (`<= 10%` remaining)**: `#FCF9F2` fill, `border-bottom: 1px solid rgba(180, 113, 32, 0.26)`, `#8A500E` text, `6px` `#B47120` dot (`本月协同额度剩余 8%（2,000 / 25,000）`), right links `余额续接 · 查看套餐 ×`. Non-blocking to live `S2-D` stream and Left A4 reading.
    - **Exhausted (`.is-exhausted`)**: `#FDF8F9` fill, `border-bottom: 1px solid rgba(159, 45, 66, 0.24)`, `#9F2D42` text, `6px` `#9F2D42` dot (`本月套餐额度已用尽 · 上下文已完整保留`), right links `余额续接 (¥248.60) · 升级套餐`.
  - **In-Place `S2-D` Quota Pause Row (`.p-row.is-quota-pause`)**:
    - Strictly borderless on the `1px #ECEAF4` trace rail (**zero red error card**): `◐` amber half-moon (`#B47120`) + `额度已用尽` (`#8A500E`, weight `650`) + `上下文已完整保留，补充额度或开启余额续接后点击继续。` + inline actions `使用 AgentRouter 余额继续 →` (`#5B4D96`) and `查看套餐与额度`.
  - **Pure-White Above-`C3` Resume Slot (`.quota-resume-slot`, Twin of `R1` Slot)**:
    - `padding: 8px 2px 9px; border-top: 1px solid #EFEDF6`: `◐ 当前轮次已于断点静默暂停，未丢失任何已生成内容` + `24px` pill `余额续接并继续` (`#F3F0FA` / `#3D3073`, hover `#5B4D96` / `#FFFFFF`) + quiet `升级套餐`.
    - Right state chip softens to `已静默暂停` (`#FCF9F2` / `#8A500E`), `C3` pill shifts to `.is-paused-input` (`#FAF9FC` / `#ECEAF4`), send orb mutes to `#DCD8E8`, and `A3-L1` displays amber pause status (`已暂停 · 保留断点` / `等待续接`).

### 8.4 Addendum D — Personal Long-Term Preferences Doc (`偏好与规范.md`) & Read-Only Share Links (`/share/:token`) (`@ux-edge-designer`)

> **Source Prototype**: `D:\AgentTeam\.artifacts\workroom-design-lab-20261225\art-supplemental-memory-and-share.html` (verified across 4 `1440×900` PNGs: `memshare-01-personal-preferences.png`, `memshare-02-share-popover.png`, `memshare-03-public-share-a4.png`, `memshare-04-share-passcode.png`; 0 `backdrop-filter`, 0 `window.confirm()`, 40%+ breathing space, aligned 1:1 with `V5_MODULE_CONTRACTS.md` §7.1).

1. **`#3` Personal Long-Term Preferences Doc (`个人空间 · 偏好与规范.md`, `?scene=prefs`)**:
   - **Pinned Top Editorial Entry in `个人空间` Rail (`.rail-pinned-prefs`)**:
     - Sits directly at top of `个人空间` directory tree separated by a `1px` hairline rule above raw material groups: `#FFFFFF` (active `#F5F3FA`), `border: 1px solid rgba(91, 77, 150, 0.20)` (active `0.34`), `border-radius: 8px; padding: 8px 9px 7px`.
     - Displays document icon + `偏好与规范.md` (`#3D3073` bold) + mono `常驻` micro-pill (`9.2px`, `rgba(91,77,150,0.10)`) + sub-caption `新建项目自动遵循`.
   - **Minimalist Porcelain Markdown Reader / Editor (`.prefs-sheet`, ZERO complex Settings forms!)**:
     - Elevated `#FFFFFF` sheet (`max-width: 616px; border: 1px solid rgba(43, 37, 66, 0.085); border-radius: 12px; box-shadow: 0 14px 36px -28px rgba(21, 19, 32, 0.22); padding: 24px 36px 28px`) on `#F6F5F9` desk.
     - Top breadcrumb bar: `个人空间 / 偏好与规范.md` + emerald saved status (`● 已保存 · 刚刚`, `#16805C`) + right `21px` segmented pill (`排版预览 | 源码编辑`).
     - Header (`21px` serif `个人偏好与规范` + concise subtitle) + **3 Calm Starter Template Chips** (`26px` hairline `#FAF9FC` pills: `+ 文风与排版规范`, `+ 公司通用介绍`, `+ 合规与审批红线`).
     - Clean Markdown paper canvas (`min-height: 416px`): typographic preview (`##` muted hash headings + em-dash lists) or borderless plain `<textarea>` (`13.2px`, `line-height: 1.82`), footer `UTF-8 MARKDOWN · X KB / 100 KB | 新建工程仓库时自动写入 README.md 关联说明` wired to `GET/PUT /api/personal-space/preferences`.
     - Right `40%` stream supports natural conversational updates (`已同步个人偏好与规范`) so users can edit either directly or via chat.

2. **`#4A` Read-Only Share Micro-Popover (`Topbar 分享`, `?scene=share-popover`)**:
   - **Quiet Topbar Trigger (`.whisper-top-btn`)**: `30px` pill button (`分享` + hairline link icon) placed directly left of `导出` inside active Engineering Repos (hidden in Personal Space and Empty Workspace). Hover/open shifts to `#F5F3FA` / `rgba(91, 77, 150, 0.28)` / `#3D3073`.
   - **Pure Porcelain `312px` Share Popover (`.share-popover`)**:
     - `top: calc(100% + 9px); right: -12px; width: 312px; background: #FFFFFF; border: 1px solid rgba(43, 37, 66, 0.14); border-radius: 12px; box-shadow: 0 18px 44px -18px rgba(21, 19, 32, 0.25)` with `9×9` rotated caret (**ZERO `backdrop-filter`**).
     - Header: `只读分享链接` + mono pill `免登录只读` (`#F5F3FA` / `#5B4D96`).
     - Form controls:
       1. Scope segmented toggle (`当前文档` | `项目简报`) + `包含页边溯源批注（Margin Notes）` checkbox (`accent-color: #5B4D96`).
       2. Expiry 3-way segmented toggle (`24 小时` | `7 天` | `30 天`).
       3. Optional `4–8 位` passcode input (`height: 31px`, mono `letter-spacing: 0.08em`, placeholder `留空即公开只读浏览`).
       4. Full-width `34px` `#151320` CTA `复制只读链接` (flips to `#16805C` `✓ 已复制只读链接` on copy; calls `POST /api/projects/:id/shares`).
     - **Active Links Section (`.sp-active-sec`, `#FCFBFE`)**: Lists active shares (`GET /api/projects/:id/shares`) with optional mono `密码` tag, expiry + view count, and 1-click `复制` / `撤销` (`#8D323E`, calls `DELETE /api/projects/:id/shares/:shareId` immediately with zero `window.confirm()`).
     - Privacy footer: `仅开放所选文件只读视图，绝不暴露对话与草稿工作区。`

3. **`#4B` Standalone Public Read-Only A4 Viewer (`/share/:token`, `?scene=share-guest&pure=1`)**:
   - **100% Standalone Guest Shell (`.guest-shell`)**: NO Right `40%` chat column, NO Left navigation rail, NO login/signup bloat!
   - **Minimal `50px` Branded Header**: `序章` brand mark + document filename & version + quiet `#F5F3FA` pill (`● 只读分享 · 7 天内有效`) on left; right actions ONLY `隐藏边注` hairline pill and `#151320` `下载 .docx` primary pill (`GET /api/shares/:token/content?download=1`).
   - **Centered Sticky `36px` Zoom Bar (`.guest-zoom-inner`, `max-width: 960px`)**: filename, page/section indicator, and `− / % / + | 适配宽度 | 100%` controls.
   - **Exact Rigid Fixed-Size `794×1123` Stacked A4 Paper Sheets**: Vertical stack with `22px` gaps + synced `180px` wide Margin Notes column (`.a4-margin-col.is-wide`, toggleable via `隐藏边注`).

4. **`#4C` Passcode-Protected Unlock Card (`/share/:token`, `?scene=share-passcode&pure=1`)**:
   - Centered `.passcode-card` (`max-width: 392px; padding: 32px 32px 28px; #FFFFFF; border: 1px solid rgba(43, 37, 66, 0.12); border-radius: 14px; box-shadow: 0 22px 52px -26px rgba(21, 19, 32, 0.24)`) floating on `#F6F5F9` desk (70%+ calm whitespace).
   - Contents: `42×42` `#F5F3FA` lock emblem, mono kicker `READ-ONLY SHARE · PASSCODE`, `19px` serif document title + expiry metadata, hairline divider, `40px` mono passcode input (`letter-spacing: 0.18em`) with eye visibility toggle, inline `#8D323E` error line (**zero red alert box**), `41px` `#151320` submit button `验证并查看文档` (`POST /api/shares/:token/unlock`), and quiet footer `此链接仅开放文档只读预览与下载，无需注册或登录账号。`
