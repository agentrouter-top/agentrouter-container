# 行业决策与评委画像认知资产包 / Industry Evaluator Persona Packs

面向中国政企采购、园区立项、产业投资、集团法务与大客户商业方案等高价值交付场景的标准化评估专家画像资产包（`packVersion: 1.0.0`）。

Production-grade structured evaluator persona packs designed for high-stakes Chinese commercial and public-sector deliverables. Every pack is dual-compatible with **XuZhang Persona Drawer / Doc-CI (`AudiencePersonaCardSchema`)** and **XuZhang Persona Registry (`packages/container-protocol/src/personas.ts`)**.

---

## 目录清单 / Pack Catalog

| Slug | 角色名称 / Display Name | Vertical | 适用交付场景 / Recommended Scenarios | 文件 / Files |
| --- | --- | :---: | --- | --- |
| `gov-bid-evaluator` | 政企招投标评标专家 | `doc` | 政府采购投标书、央国企信息化与工程标书、封标前防废标预审 | `gov-bid-evaluator.json` / `.md` |
| `ndrc-feasibility-reviewer` | 发改委/园区可研审批专家 | `finance` | 发改立项可研报告、产业园区入园评估、专项债收益自平衡材料 | `ndrc-feasibility-reviewer.json` / `.md` |
| `industrial-dd-partner` | 产业投资人DD合伙人 | `finance` | 硬科技/先进制造融资BP、CVC战投备忘录、投委会前财务与业务DD预审 | `industrial-dd-partner.json` / `.md` |
| `group-legal-risk-director` | 集团法务与风控合规总监 | `legal` | 重大商事合同、软件定制与数据合作协议、国资/上市合规会签终审 | `group-legal-risk-director.json` / `.md` |
| `enterprise-decision-sponsor` | 大客户业务决策负责人 | `general` | 数字化转型立项方案、大客户商业提案、总裁办公会与预算会汇报材料 | `enterprise-decision-sponsor.json` / `.md` |

核心清单与校验文件：
- `index.json` — 版本化清单（含全部 5 套画像的元数据、推荐场景与 `.md` 文件精确 SHA-256 校验值）。
- `schema.json` — JSON Schema（Draft 2020-12），约束每个 `<slug>.json` 的字段边界、评分权重与 Doc-CI 规则结构。

---

## 使用方式 / How to Use

### 1. 加载到 XuZhang Persona Drawer（项目工作区）

将目标画像的 `.md`（或 `.json` 中的 `audiencePersona` 对象）物化至项目工作区标准路径即可自动生效：

- Markdown 卡片路径：`working/00-facts/audience-persona.md`（直接复制对应 `<slug>.md` 内容）
- JSON 卡片路径：`working/00-facts/audience-persona.json`（写入 `<slug>.json` 中的 `audiencePersona` 字段）

`parseMarkdownAudiencePersonaCard()` 会自动从 `<slug>.md` 提取 `targetAudience`、`evaluators`、`decisionCriteria`、`redLines`、`forbiddenTerms`、`requiredFocusKeywords` 与 `tone`。

### 2. 注册到 XuZhang Persona Registry（平台级画像库）

读取 `<slug>.json` 的 `registryMeta` 字段与同目录 `<slug>.md` 正文，通过 Persona Registry `upsert` 契约创建 `scope: "platform"` 平台画像，再按需绑定至项目（`relation: "primary_reviewer"` 或 `"secondary_reviewer"`）：

```json
{
  "mode": "create",
  "slug": "gov-bid-evaluator",
  "scope": "platform",
  "vertical": "doc",
  "displayName": "政企招投标评标专家",
  "summary": "资深政企采购与央国企综合评标专家...",
  "tags": ["招投标", "政府采购", "评标专家"],
  "bodyMd": "<content of gov-bid-evaluator.md>"
}
```

### 3. 接入项目级 `.docci.json`（自动化文档质检）

将 `<slug>.json` 中的 `starterDocCiRules` 复制到项目根目录 `.docci.json` 的 `rules` 数组，并指向已物化的画像文件：

```json
{
  "version": 1,
  "prePublishGate": true,
  "personaPath": "00-facts/audience-persona.md",
  "targets": ["01-executive-summary.md", "02-main-proposal.md"],
  "rules": [
    {
      "id": "gov-bid-persona-guard",
      "type": "audience_persona_check",
      "severity": "error",
      "enabled": true,
      "options": {
        "requirePersonaCard": true,
        "enforceForbiddenTerms": true,
        "enforceRequiredKeywords": true,
        "requireRedLines": true
      }
    }
  ]
}
```

---

## 质量与安全约束 / Quality & Safety Guarantees

- **权重闭合 / Weighted Rubrics**：每个画像的 `evaluationDimensions` 包含 5 个行业实务维度，权重合计严格等于 `100`。
- **建设性专家口吻 / Constructive Senior Voice**：坚持客观严谨、问题定位与可执行改法并重的专业预审风格，拒绝情绪化或噱头式话术。
- **零敏感信息与零主机路径 / Zero Secrets & PII**：全部 `.json` 与 `.md` 资产均通过 `containsSecretMaterial()` 与 `containsPiiOrHostPath()` 零告警校验。
