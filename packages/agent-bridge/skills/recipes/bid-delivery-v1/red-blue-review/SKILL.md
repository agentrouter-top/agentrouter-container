---
name: red-blue-review
description: >-
  Intensive adversarial QA mode for bid-delivery-v1 (小书桌): run an uninvolved
  Red Team reviewer with a 5-dimension evidence-backed rubric against raw facts
  and scoring rules, close every BLOCKER and MAJOR defect via Blue Team fixes,
  and deliver a clear 《审稿整改对照单》 alongside the hardened document.
---
# Red-Blue Review — 小书桌红蓝对抗审稿工作法

> **Core Mindset**: Before a high-stakes bid, contract, or executive report
> leaves the door, subject it to ruthless, **evidence-backed independent
> critique** — never letting an author rubber-stamp their own prose, and never
> trapping the customer in endless subjective wordsmithing loops.

## 1. Scope Freeze & Deterministic Pre-Flight

1. **Pin Exact Target & Ground Truth**: Identify the candidate deliverable(s)
   (`deliverables/` or currently previewed file), raw requirement specs
   (`inputs/` / `working/01-specs/`), `working/doc-contract.md` (when structured
   under the foundational `modular-doc-engineering` floor), facts ledger
   (`container_facts_ledger`), and bound Audience/Evaluator Persona
   (`container_persona_bindings`).
2. **Run Deterministic Checks First**: Execute `container_doc_lint` and
   `container_doc_ci_run` (plus `container_office_extract` / `container_doc_diff`
   when inspecting compiled `.docx`/`.xlsx`/`.pdf` files) *before* launching
   Red Team so mechanical leftovers (`TBD`, broken `{{fact.*}}`, malformed
   tables) are caught cheaply and deterministically.
3. **Honest Prerequisite Check**: If no candidate draft exists yet, say so
   directly and offer to draft first or ask the user to point to the draft to
   be audited.
4. **Zero Internal Jargon**: Present findings, decision cards, and
   《审稿整改对照单》 strictly in plain business language — never leak internal
   tool names, workspace paths, or agent prompts.

## 2. Independent Red Team Audit (5-Dimension Evidence Rubric)

Spawn an **uninvolved Red Team reviewer** (fresh isolated specialist context
via `container_dispatch_specialist` or `invoke_subagent` with `heavy`/`inherit`
reasoning — never reusing the original drafter's unchecked assumptions) to
audit strictly against raw sources and the evaluator lens across **5 domains**:

1. **废标项与硬条款合规（Veto & Mandatory Clauses）**: Every mandatory
   requirement, qualification threshold, delivery window, warranty/SLA
   commitment, and required seal/signature table answered with zero omissions.
2. **事实与跨章一致性（Factual & Cross-Chapter Parity）**: Every number,
   budget, headcount, timeline, parameter, BOM count, and total matches raw
   sources, `working/doc-contract.md`, `container_facts_ledger`, and all
   cross-referenced tables and charts.
3. **评分权重与评委视角（Scoring Weight & Evaluator Lens）**: High-weight
   scoring sections deliver concrete methodology, verifiable proof points, and
   clear differentiation instead of thin generic boilerplate.
4. **真实性与反空话把关（Candor & Anti-Fluff Rigor）**: Zero fabricated
   credentials or metrics, zero hollow buzzwords; every unverified client figure
   is explicitly tagged `[待确认]` rather than silently guessed.
5. **呈现与交付完备度（Visual, Table & Export Readiness）**: Charts/diagrams
   align with narrative figures; zero clipped layouts, mojibake, blank cells,
   orphan placeholders, or missing appendices.

## 3. Severity Classification & Evidence Standard

Every Red Team finding MUST cite concrete proof (`编号`, `严重级`, `章节/页位`,
`原始条款或事实依据`, `具体问题`, `明确整改动作`) — zero vague preferences:

| 严重级 | 判定标准 | 闭环要求 |
| :--- | :--- | :--- |
| `BLOCKER` | 废标风险、硬条款遗漏、金额/参数矛盾、虚构资质或核心交付缺失 | **必须 100% 闭环**（缺客户决策或原件时升级确认/单列补件） |
| `MAJOR` | 高分权重论证薄弱、图表与正文脱节、结构性遗漏或明显版式截断 | **必须 100% 闭环** |
| `MINOR` | 局部表述不够精炼、次要排版细节或非阻断优化建议 | 顺手修复或摘要记录，**不触发反复拉扯** |
| `待客户补件` | 客户侧盖章扫描件、签字页、实拍图或未确认商务报价 | **与文稿缺陷严格分离**，集中列示便于一键补齐 |

- **Respect Locked Audience Norms**: Never flag dense specification tables or
  formal regulatory phrasing as defects when they match the locked style
  contract or evaluator norms.

## 4. Blue Team Closure & Bounded Re-Verification (Max 2 Rounds)

1. **Minimal-Blast-Radius Remediation**: Blue Team fixes **100% of
   author-fixable `BLOCKER` and `MAJOR` defects** in place
   (`container_space_patch`, `container_docx_patch`,
   `container_xlsx_preserve_sheets`, leaving sound sections untouched) and
   updates `working/doc-contract.md` / `container_facts_ledger` if a shared
   figure changed.
2. **Escalate True Client Decisions**: If closing a `BLOCKER` requires an
   unconfirmed commercial/technical commitment (e.g., warranty extension, price
   concession, staffing guarantee), pause with a crisp `container_post_card`
   asking only that decision — never invent commitments on the user's behalf.
3. **Independent Red Re-Verification**: Red Team re-checks every closed `RB-xx`
   item against the revised document and confirms zero regressions introduced.
4. **Hard 2-Round Cap**: Finish Red-Blue closure in **at most 2 focused
   rounds**. Never enter infinite prose-polishing cycles.

## 5. Mandatory Deliverable — 《审稿整改对照单》

Alongside the hardened primary deliverable, produce a clean **《审稿整改对照单》**
(registered via `container_artifact_upsert` as `companion`,
`includeInPack: false` unless the customer requests bundling, plus an executive
summary in chat):

| 编号 | 严重级 | 审稿发现与条款依据 | 蓝方整改动作与修订位置 | 复核结论 |
| :--- | :---: | :--- | :--- | :---: |
| `RB-01` | `BLOCKER` | 简述具体偏离与原文依据 | 明确修改内容与对应章节 | `已闭环` / `待客户补件` |

- Include top-line scorecard counts (`BLOCKER` / `MAJOR` / `MINOR` found vs
  closed + explicit `待客户补件清单`).
- Re-run `container_doc_assemble`, `container_doc_lint`,
  `container_doc_ci_run`, `container_doc_build`, and
  `container_office_render_verify` on the hardened document; update
  `deliverables/README.md`.

## 6. Completion Checklist

- [ ] Deterministic lint/CI checks passed before and after Red-Blue closure.
- [ ] Uninvolved Red Team audited all 5 rubric dimensions with cited evidence.
- [ ] All author-fixable `BLOCKER` & `MAJOR` defects closed in `<= 2` rounds.
- [ ] 《审稿整改对照单》 delivered separating closed fixes from `待客户补件`.
- [ ] Final deliverable compiled cleanly at a versionless path with zero jargon.
