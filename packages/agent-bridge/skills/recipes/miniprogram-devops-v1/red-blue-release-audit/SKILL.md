---
name: red-blue-release-audit
description: >-
  Intensive pre-launch QA mode for miniprogram-devops-v1 (小工坊): run an
  independent Red Team security, black-box UX, and infra readiness critique,
  drive Blue Team fixes to 0 P0 and 0 P1 with regression verification, and gate
  actual release behind an explicit human approval card and rollback command.
---
# Red-Blue Release Audit — 小工坊红蓝上线审计工作法

> **Core Mindset**: Treat every Web/H5, WeChat Mini-Program, WeChat Mini-Game,
> and Backend launch as production-critical. Run an uninvolved adversarial
> critique first, drive verified defects to **`0 P0 / 0 P1`** with empirical
> proof, and **never** execute an upload or server deployment without an
> approved human gate and a concrete rollback command.

## 1. Stage 1 — Freeze Release Scope & Read-Only Pre-Flight

1. **Inventory Exact Release Targets**: Pin every artifact shipping in this
   release — Web/H5 static/SSR bundle, WeChat Mini-Program or Mini-Game package
   (`projectType: 'miniProgram' | 'miniGame'`, version tag), and/or customer
   server units (`systemd`, `docker`, `compose`, `nginx`, `caddy`).
2. **Run Deterministic Local & Read-Only Pre-Checks**:
   - Execute full typecheck, automated test suites, and production build presets
     locally.
   - When server targets exist, run strictly read-only pre-flight checks via
     `container_ops_inspect` (`uptime`, `df_h`, `free_m`, `docker_ps`,
     `systemctl_status`, `nginx_test`, `http_health`, `tls_cert_expiry`) and
     bounded `container_ops_logs`, refreshing `deliverables/ops-decision.json`
     -> `serverHealth[]`.
3. **Zero Internal Jargon**: Present audit scorecards, fix tables, and approval
   cards in crisp plain Chinese — never expose internal tool IDs, prompt tags,
   or skill paths.

## 2. Stage 2 — Independent Red Team Audit (5-Domain Adversarial Rubric)

Dispatch an **uninvolved Red Team reviewer** (fresh isolated context with
`heavy`/`inherit` reasoning — never letting the feature author self-certify)
to audit from both an **attacker** and a **cold first-time user** lens across
**5 mandatory domains**:

1. **密钥与隐私隔离（Zero-Secret Hygiene）**: Scan source code, built bundles,
   `working/`, `deliverables/`, `ops/targets.example.json`, and logs for leaked
   SSH keys, WeChat upload keys, API tokens, DB passwords, internal endpoints,
   or raw PII.
2. **安全与输入边界（Security & Injection Hardening）**: Audit XSS / unsafe
   `.innerHTML`, preview URL validation (`https://` only — reject `javascript:`,
   `data:`, or credentials), auth & tenant isolation (IDOR), SSRF/path
   traversal, command/SQL injection, and headers (`CSP`, `noopener noreferrer`).
3. **端侧黑盒体验与平台合规（Black-Box UX & Platform Compliance）**: Verify
   mobile (`390×844`) & desktop layout, zero dead buttons or uncaught promise
   rejections, loading/empty/error states, WeChat Mini-Program/Mini-Game
   `projectType` & package size compliance, and valid request domain allowlists.
4. **基础设施与运行健康（Server & Infra Readiness）**: Verify disk/RAM
   headroom, TLS certificate expiry margin, reverse-proxy syntax (`nginx -t`),
   health endpoint latency/status, and container/systemd restart resilience.
5. **可逆性与回滚确定性（Rollback Determinism）**: Confirm `rollbackCommand`
   is concrete, copy-paste runnable, targets a pinned previous tag/symlink/
   config backup, and pairs with an explicit post-rollback verification check.

## 3. Severity Contract & Mandatory `0 P0 / 0 P1` Release Gate

Every finding MUST carry empirical evidence (`file:line`, command output, or
black-box repro steps) — zero vague complaints:

| 严重级 | 判定标准 | 放行门槛 |
| :--- | :--- | :--- |
| `P0` | 密钥泄露、高危漏洞、数据损毁风险、核心流程崩溃或高危变更缺回滚命令 | **必须清零 (`0 P0`)** |
| `P1` | 关键功能缺陷、权限/边界缺口、构建测试失败、移动端/微信端异常或依赖不健康 | **必须清零 (`0 P1`)** |
| `P2` | 非阻断体验打磨或次要边缘加固建议 | 透明记录，不阻断发布 |
| `待客户侧处理` | 客户自有域名 DNS、备案、微信后台合法域名白名单或外部证书续签 | 单列说明，避免无效死循环 |

## 4. Stage 3 — Blue Team Closure to `0 P0 / 0 P1` (Max 2 Rounds)

1. **Fix With Regression Proof**: Blue Team patches **100% of author-fixable
   `P0` and `P1` defects**, re-runs typecheck/tests/builds, and refreshes
   Web/QR previews (`webPreviews` / `container_mp_preview`) so the customer can
   inspect the hardened release candidate.
2. **Independent Red Re-Check**: Red Team verifies closure of every cited
   `P0`/`P1` ID and confirms zero regressions. Cap closure at **2 focused
   rounds**; never loop endlessly on `P2` polish.
3. **Hard Gate Invariant**: **NEVER** request production upload or deployment
   execution while any author-fixable `P0` or `P1` remains open (`0 P0 / 0 P1`
   mandatory!).

## 5. Stage 4 — Approval Gate Card & Controlled Execution

1. **Present Concise Audit Scorecard**: Show `P0 / P1 / P2` found vs closed
   (`0 P0 / 0 P1`), key security/UX fixes verified, any residual `P2` /
   `待客户侧处理` items, and refreshed preview link / QR.
2. **Mandatory Human Approval Card (`container_post_card`)**: Emit an
   `approval_gate` card explicitly listing:
   - Exact target(s), version tag, `projectType` (`miniProgram` / `miniGame`)
     or host/service unit.
   - Plain-Chinese change summary + audit status (`0 P0 / 0 P1`).
   - Exact executable **`rollbackCommand`** and **`rollbackNote`**.
3. **Execute Strictly After Customer Approval**:
   - Upon receiving the approved `approvalCardId`, execute
     `container_mp_upload` (passing `projectType`) and/or
     `container_ops_execute` (`approvalCardId`, `rollbackCommand`,
     `rollbackNote` with `preHealth -> action -> postHealth`).
   - Persist sanitized receipts into `deliverables/ops-decision.json` ->
     `deployReceipts[]` (`"recipeFamily": "miniprogram_devops"`) and confirm
     live post-release health.

## 6. Completion Checklist

- [ ] Read-only baseline & independent 5-domain Red Team audit completed with concrete proof.
- [ ] All author-fixable `P0` & `P1` findings closed (`0 P0 / 0 P1`) and independently verified.
- [ ] Human `approval_gate` card issued with version, scope, and runnable `rollbackCommand` before mutation.
- [ ] Post-approval execution verified via health probe; sanitized receipt recorded with zero secrets.
