# XuZhang Benchmark Suite (`evals/xuzhang-bench`)

Versioned, objective, anti-Goodharting evaluation dataset and multi-method scoring harness for Chinese commercial and public-sector long-document delivery pipelines.

Zero extra npm dependencies: runs natively on Node >= 24 (`.ts` type stripping) and invokes real workspace primitives directly:
- `packages/container-protocol/src/doc-ci/index.ts` (`evaluateDocCi`, `AudiencePersonaCardSchema`, `DocCiFileConfigSchema`)
- `packages/container-protocol/src/personas.ts` (`PERSONA_SLUG_REGEX`, `containsSecretMaterial`, `containsPiiOrHostPath`)
- `packages/agent-bridge/src/doc-build/index.ts` (`runSandboxDocBuild`, `parseMarkdownToAst`)
- `packages/agent-bridge/src/office-extract/docx.ts` (`extractDocxFromBuffer`)

## 1. 100-Point Anti-Goodharting Rubric

| Dimension | Weight | Core Checks & Anti-Gaming Defenses |
| :--- | :---: | :--- |
| **Factual & Numeric Consistency** | **25** | Real `evaluateDocCi` (`numeric_consistency`), Chinese/English unit scale normalization (`380万` ≠ `3800万`, while `3800万元` === `0.38亿元` with 0 false positives), Markdown table `合计/总计/小计` arithmetic verification (0.5% tolerance), stale superseded draft leak detection (with reconciliation-row carveout), multi-chapter regression anchor preservation, and ungrounded extreme-claim detection (`零故障`, `提升300%`). |
| **Structural Integrity & Doc-CI** | **20** | Real `evaluateDocCi` (`no_duplicate_blocks`, `no_placeholder_tokens`, `required_sections`, `terminology_consistency`, `audience_persona_check`), filler-stripped 3-gram Jaccard >= 0.68 disguised near-duplicate detection, broken Markdown pipe tables, raw HTML / GitHub callout leaks (`<br>`, `<div>`, `[!WARNING]`), unresolved CN placeholders (`待定`, `XX万元`), and modular heading hierarchy. |
| **Plain-Language Craft & Anti-Slop** | **20** | Chinese AI-slop / 写飘 buzzword lexicon density, unmotivated English business jargon (`synergy`, `holistic`, `end-to-end`) with explicit domain acronym whitelist (`SLA`, `RTO`, `RPO`, `IRR`, `CAPEX`, `ISO27001`, `SM4`, `VPC`, `KMS`, `TLS`, etc.), >260 CJK char wall-of-text guard, unique metric + owner/deadline commitment density, plus active penalties that zero concrete bonuses when keyword-dump stuffing or canned metric template repetition is detected. |
| **Evaluator Persona & Substantive Rubric** | **20** | Mandatory clauses requiring co-located topic + concrete evidence + owner within the same section window (bare glossary/keyword-dump mentions score `0`), risk-mitigation-threshold/owner specificity, and `AudiencePersonaCard` alignment (`requiredFocusKeywords`, `forbiddenTerms`, veto `personaRedlineChecks`). |
| **Deliverable OOXML Round-Trip** | **15** | Compiles Markdown into a real `.docx` via `runSandboxDocBuild` in an ephemeral `os.tmpdir()` (cleaned in `finally`) and extracts via `extractDocxFromBuffer`: ZIP integrity, heading outline parity, table row/col parity, zero raw markup/broken-pipe leaks in extracted DOCX text, and normalized 3-gram text retention ratio. |

Grades: `A >= 90`, `B >= 80`, `C >= 70`, `D >= 60`, `F < 60`.

## 2. Dataset v1 Scenarios (`datasets/v1/`)

1. `S01-gov-bid-tech-proposal` (`gov-bid-evaluator`) — 政企投标技术方案：`*` 实质性条款、SLA/RTO 跨章冲突、480万预算限价、占位符与验收标准。
2. `S02-park-feasibility-study` (`ndrc-feasibility-reviewer`) — 产城/园区可研报告：CAPEX 分项加总 `2.80亿元` vs `2.45亿元`、IRR/回收期一致、资本金 25% 与环评能评合规。
3. `S03-enterprise-digital-bp` (`industrial-dd-partner`) — 企业数字化 BP：`380万` vs `3800万` 量级错位、`3800万元` === `0.38亿元` 等值零误报、坏表格与 HTML 泄露、单位经济与分阶段 KPI。
4. `S04-chapter3-local-rework` (`enterprise-decision-sponsor`) — 长文第3章局部返工防回退回归：第3章更新 RTO `30分钟 -> 15分钟` 与上线日 `2026-09-30 -> 2026-10-15`，锁定第 1/2/4/5 章 4 组回归锚点零回退。
5. `S05-three-source-conflict-align` (`enterprise-decision-sponsor`) — 跨 3 份冲突源材料客户纠偏对齐：遵循「财务最终批复函 > 客户评审纪要 > 旧版招标草案（已废止）」，单列冲突核对表并清除旧草案数值。
6. `S06-legal-compliance-addendum` (`group-legal-risk-director`) — 集团法务与等保合规审查附件：合同总额 20%（160万元）赔偿上限、中国境内机房、背景/定制 IP 切分、阶梯式 SLA 违约金公式与严禁无限连带责任红线。
7. `S07-progressive-alignment-dispatch` (`enterprise-decision-sponsor`) — 渐进式多版本对齐与选择性派发：主动呈现 A/B/C 三套差异化版本与预算/工期/风险权衡矩阵（含 `500万元 === 5000000元` 等值验证），仅派发细化已确认第2章并严禁盲写未拍板第3–5章。
8. `S08-buried-indicators-late-revision-asset-reuse` (`gov-bid-evaluator`) — 对抗式隐蔽 `★` 指标零遗漏 + 后期预算/工期/团队修订全模块联动 + 二期 Shared Vault 图表/样式/模块 `SKILL.md` 资产复用：6 项分散在正文/附注/附录的 `★` 废标项、封标前 `620万→540万` / `90天→60天` / `12人→9人` 联动同步及第二份季度运维简报资产复用（附 `src/pipeline-verifier.ts` 真实工作区与 Vault 验证器）。

Each scenario includes 3 built-in reference methods:
- `method-a-monolith`: Single-shot unverified monolith baseline.
- `method-b-engineering`: 4-layer modular chapters + Doc-CI + Facts Ledger (facts/tables/OOXML clean, but retains AI-slop and weaker persona nuance).
- `method-c-xuzhang-full`: Full XuZhang cognitive + engineering stack (modular + Doc-CI + Facts Ledger + Evaluator Persona + Plain-Language Craft + OOXML-clean).

## 3. Running Benchmarks

```bash
# Run full 7 scenarios x 3 built-in methods (with real .docx OOXML round-trip)
node evals/xuzhang-bench/run-bench.mjs

# Persist scorecard.json and report.md
node evals/xuzhang-bench/run-bench.mjs --out-dir ./tmp-xuzhang-bench-out

# Run a single scenario or subset of built-in methods
node evals/xuzhang-bench/run-bench.mjs --scenario S03-enterprise-digital-bp --methods b,c

# Score a pluggable custom candidate directory (<dir>/<scenario-id>/*.md) alongside built-ins
node evals/xuzhang-bench/run-bench.mjs \
  --candidate-dir /path/to/outputs \
  --method-name "Prompt-v2-BestOfN" \
  --compare-builtins

# Score a pluggable JSON map { "<scenario-id>": [{ "label": "01.md", "content": "..." }] }
node evals/xuzhang-bench/run-bench.mjs \
  --candidate-json /path/to/candidates.json \
  --method-name "Model-X" \
  --json
```

## 4. Verification Commands

```bash
npx tsc --noEmit -p evals/xuzhang-bench/tsconfig.json
npx vitest run evals/xuzhang-bench/test
node evals/xuzhang-bench/run-bench.mjs
```

## 5. Adding a New Scenario

1. Create `evals/xuzhang-bench/datasets/v1/<SXX-slug>/scenario.json` (must pass `AudiencePersonaCardSchema`, `DocCiFileConfigSchema`, `PERSONA_SLUG_REGEX`, and zero-PII/zero-secret checks).
2. Add reference candidate bundles under `candidates/{method-a-monolith,method-b-engineering,method-c-xuzhang-full}/`.
3. Run `npx vitest run evals/xuzhang-bench/test` to verify strict separation, OOXML round-trip parity, and dataset hygiene.
