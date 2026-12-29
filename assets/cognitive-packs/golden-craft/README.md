# Golden Craft Cognitive Pack（“说人话 / 反写飘”商业文书工艺语料与自检包）

本资产包提供一套版本化、完全脱敏的中文高价值商业文书工艺标准，覆盖 **5大核心政企与商业场景**、**15组 Bad vs Good 精标对照样本**、**7类缺陷分类法**、**32项AI套话人话改写对照表**、**14项合规专业术语白名单** 与 **5步交付前自检门禁**。

## 目录结构

| 文件路径 | 用途 |
| --- | --- |
| `schema.json` | JSON Schema (Draft 2020-12)，同时覆盖索引清单、自检包与领域对照语料结构校验 |
| `index.json` | 语料包主索引清单（`corpusVersion: "1.0.0"`），记录全部领域、角色映射、样本数与缺陷覆盖 |
| `self-audit-checklist.json` | 机器可读的7类缺陷分类、32项套话黑名单、14项专业术语白名单与5步自检门禁 |
| `self-audit-checklist.md` | 面向提示词注入与人工审稿的精简 Markdown 自检手册 |
| `domains/gov-bidding.json` | 政企招投标技术与商务应答（3组对照，对应 `gov-bid-evaluator`） |
| `domains/park-feasibility.json` | 发改委与园区项目可研报告（3组对照，对应 `ndrc-feasibility-reviewer`） |
| `domains/enterprise-digital-bp.json` | 企业数字化转型BP与立项（3组对照，对应 `industrial-dd-partner`） |
| `domains/legal-compliance-memo.json` | 集团法务与风控合规审查（3组对照，对应 `group-legal-risk-director`） |
| `domains/executive-decision-brief.json` | 大客户高层决策汇报与项目纠偏（3组对照，对应 `enterprise-decision-sponsor`） |

## 消费方式

### 1. 写作提示词（Authoring Prompt）动态装配
- **全局文风基线**：将 `self-audit-checklist.md` 中的“七类缺陷 + 改写铁律 + 专业术语白名单”注入写作系统提示词，避免模型出现空洞套话、中英夹杂腔或绝对化空头承诺。
- **按审稿人角色注入 Few-Shot 示例**：读取 `index.json`，根据当前项目的 `personaSlug` 匹配对应 `domains/*.json`，抽取 1–2 组 `projectFacts + badMarkdown + diagnostics + goodMarkdown` 作为对照样例，显著降低“写飘”和前后数字打架概率。

### 2. 交付前自检回路（Self-Audit Pass）
- 在调用 `doc-ci` 或交付正式文档前，按 `self-audit-checklist.json` 中的 `fiveStepAudit` 执行五步门禁：
  1. 事实与分项加总零误差核对；
  2. 扫描 `clicheRewrites`（32项黑名单）并豁免 `legitimateDomainTerms`（14项行业术语，核验参数绑定）；
  3. 补全“责任岗位 + 具体动作 + 截止时点 + 验收凭证”四要素；
  4. 清除机械重复、超长文字墙及 `<br>`/`[!WARNING]`/`{{...}}` 等格式泄漏；
  5. 代入 `personaSlug` 审稿人视角复核否决红线。

### 3. 评测基准校准（`evals/xuzhang-bench`）
- **词典与白名单复用**：`evals/xuzhang-bench` 可直接读取 `self-audit-checklist.json` 中的 `clicheRewrites` 与 `legitimateDomainTerms`，校准反空话打分器（Anti-Fluff & Plain-Chinese Scorer），确保对 `SLA/RTO/RPO/IRR/NPV/CAPEX/OPEX/ISO27001/API/ERP` 等合规术语零误判。
- **黄金校准集校验**：将 `domains/*.json` 中 15 组 `badMarkdown` 与 `goodMarkdown` 喂入评测管线作为回归锚点，验证每个样本均满足 `score(goodMarkdown) > score(badMarkdown)` 且 `diagnostics[].defectType` 与评测器扣分维度一致。

## 维护与合规铁律

1. **100% 虚构脱敏**：所有主体名称（如华东某市水务集团、星河智造示范园、远航精密装备、启明化工集团、澄海医疗科技等）均为虚构，严禁引入真实客户、个人隐私、邮箱、手机号、身份证号、密钥凭证或主机路径。
2. **可机检一致性**：每条 `diagnostics[].quotedSpan` 必须是对应 `badMarkdown` 的精确子串；每条 `goodMarkdown` 必须严格对齐 `projectFacts`、无黑名单套话且无格式标记泄漏。
3. **版本演进**：新增领域语料或扩充黑名单时，同步更新 `index.json` 的计数与 `corpusVersion`，并确保全部 JSON 文件通过 `schema.json` 及安全脱敏扫描校验。
