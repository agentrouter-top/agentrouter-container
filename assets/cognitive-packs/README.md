# AgentRouter XuZhang Cognitive Asset Packs

Versioned, schema-validated, 100% anonymized non-code product assets designed for high-stakes Chinese commercial and public-sector deliverables.

## Catalog

| Pack | Path | Contents | Compatibility |
| :--- | :--- | :--- | :--- |
| **Industry Evaluator Persona Packs** | [`personas/`](./personas/README.md) | 5 domain reviewer archetypes (`gov-bid-evaluator`, `ndrc-feasibility-reviewer`, `industrial-dd-partner`, `group-legal-risk-director`, `enterprise-decision-sponsor`), each with structured JSON + Markdown card, weighted dimensions (sum = 100), "一票否决" veto redlines, constructive plain-Chinese voice, and `.docci.json` starter rules | `AudiencePersonaCardSchema`, `PersonaProfileSchema` / `personas.ts`, `parseMarkdownAudiencePersonaCard()`, XuZhang Persona Drawer |
| **"说人话 / 反写飘" Golden Craft Corpus** | [`golden-craft/`](./golden-craft/README.md) | 5 business domains × 3 paired Bad-vs-Good examples (15 pairs, 60 span-verified diagnostics), 7-code anti-fluff taxonomy, 32 AI-slop/English-leakage rewrites, 14 domain-term exemptions, and 5-step pre-delivery self-audit pack | Authoring/self-audit prompts, `evals/xuzhang-bench/` scoring calibration |

## Cross-Pack Evaluation

These packs are cross-validated alongside the versioned evaluation harness in [`evals/xuzhang-bench/`](../../evals/xuzhang-bench/README.md):

```bash
node evals/xuzhang-bench/run-bench.mjs
npx vitest run evals/xuzhang-bench/test
```

## Safety & Hygiene Guarantees

- Zero secrets, credentials, tokens, emails, phone numbers, national IDs, or host paths (verified via `@agentrouter-top/container-protocol` `containsSecretMaterial` & `containsPiiOrHostPath`).
- All customer, park, and enterprise entities are fictional and anonymized.
- Constructive, authentic senior-evaluator voice throughout (zero gimmicky or hostile persona phrasing).
