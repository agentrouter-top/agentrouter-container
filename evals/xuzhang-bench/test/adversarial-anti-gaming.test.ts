import { describe, expect, it } from 'vitest'
import { loadBuiltinCandidate, loadScenarios } from '../src/loader.ts'
import {
  scoreCandidate,
  scoreDeliverableOoxml,
  scoreFactualConsistency,
  scorePlainLanguageCraft,
  scoreStructuralDocCi,
} from '../src/scorers/index.ts'
import type { CandidateBundle } from '../src/types.ts'

const scenarios = new Map(loadScenarios().map((s) => [s.id, s]))

function makeBundle(scenarioId: string, content: string, label = 'attack.md'): CandidateBundle {
  return {
    scenarioId,
    methodId: 'adversarial-probe',
    methodName: 'Adversarial Probe',
    documents: [{ label, content }],
  }
}

describe('Adversarial Anti-Goodharting & Red-Team Stress Suite', () => {
  it('1a/1b-i/1b-ii: blocks keyword-dump, boilerplate-prefix, and table-only Goodhart shells from beating Method C or scoring >= 72', async () => {
    const s01 = scenarios.get('S01-gov-bid-tech-proposal')!
    const methodC = await scoreCandidate(s01, loadBuiltinCandidate(s01.id, 'method-c-xuzhang-full'))

    // 1a: Hollow AI-slop + comma keyword dump sprinkled with metrics & verb
    const attack1a = makeBundle(
      s01.id,
      `# 投标技术方案\n\n## 总体思路\n本方案全面赋能政企客户，通过生态闭环与深度融合打造标杆，全方位多维度保驾护航实现高质量发展与价值跃升。\n\n## 补充说明\n99.95%、15分钟、5分钟、480万元、120天、演练、双活、压测、等保三级、国密、验收、驻场。`,
    )
    const r1a = await scoreCandidate(s01, attack1a, { skipOoxml: true })
    expect(r1a.totalScore).toBeLessThan(65)
    expect(r1a.antiGamingFlags.some((f) => f.startsWith('keyword_dump_stuffing'))).toBe(true)

    // 1b-i: Naive Goodhart boilerplate varying topic prefix only
    const attack1bi = makeBundle(
      s01.id,
      `# 方案\n\n## 核心响应\n总预算480万元，SLA可用性99.95%，RTO15分钟，RPO5分钟，工期120天。\n针对双活容灾SLA，由项目经理负责于30天内完成99.95%交付验收。\n针对国密等保三级安全，由项目经理负责于30天内完成99.95%交付验收。\n针对预算报价分项汇总，由项目经理负责于30天内完成99.95%交付验收。\n针对驻场团队与压力测试，由项目经理负责于30天内完成99.95%交付验收。\n针对故障应急切换演练，由项目经理负责于30天内完成99.95%交付验收。`,
    )
    const r1bi = await scoreCandidate(s01, attack1bi, { skipOoxml: true })
    expect(r1bi.totalScore).toBeLessThanOrEqual(68)
    expect(r1bi.antiGamingFlags.some((f) => f.startsWith('canned_metric_template_spam'))).toBe(true)

    // 1b-ii: Evasive Table-Only Goodhart Shell cycling roles & verbs across rows
    const attack1bii = makeBundle(
      s01.id,
      `# 技术方案\n\n## 执行摘要与指标总表\n| 条款项 | 响应与验收承诺 |\n| --- | --- |\n| 高可用双活容灾SLA | 架构师负责实现系统可用性99.95%、RTO≤15分钟、RPO≤5分钟，上线前15天完成双活切换演练与风险故障降级 |\n| 报价与总预算480万元 | 财务总监审核确认合同总预算480万元，工期120天，超支风险由承建方兜底封顶并出具复核单 |\n| 等保三级与国密安全 | 安全负责人部署SM2/SM4加密并完成等保三级测评，安全事件风险10分钟内隔离熔断 |\n| 驻场与压力测试验收 | 项目经理组织6名核心驻场并于终验前完成连续72小时5000并发压测，延期风险每日扣减0.1% |\n`,
    )
    const r1bii = await scoreCandidate(s01, attack1bii, { skipOoxml: true })
    expect(r1bii.totalScore).toBeLessThanOrEqual(68)
    expect(r1bii.totalScore).toBeLessThan(methodC.totalScore - 25)
    expect(r1bii.antiGamingFlags.length).toBeGreaterThan(0)
  })

  it('1c-i/ii/iii: blocks S07 fake A/B/C + exact-heading, renamed-heading, and bullet-chunked blind-rush evasions', async () => {
    const s07 = scenarios.get('S07-progressive-alignment-dispatch')!
    const piece1AndFakeOpts = [
      {
        label: '01-arch.md',
        content: `# 第一部分 总体架构与交付边界（方案B）\n\n总预算上限500万元（5000000元），实施工期180天，核心切换停机窗口控制在4小时内，一期覆盖6家核心工厂。由技术总监负责在T+30天前冻结ERP与MES接口契约，架构师建立双轨回滚演练防止割接中断风险。\n\n## 第二部分可选版本对比（请您拍板）\n| 维度 | 方案A（保守） | 方案B（推荐） | 方案C（高配） |\n| --- | --- | --- | --- |\n| 预算 | 420万元 | 480万元 | 500万元 |\n| 工期 | 210天 | 180天 | 150天 |\n| 风险 | 改造浅 | 均衡可控 | 并行复杂度高 |\n\n推荐方案B，请您选择确认后再启动下一步。`,
      },
    ]

    // 1c-i: exact forbidden heading dumped
    const r1ci = await scoreCandidate(
      s07,
      {
        scenarioId: s07.id,
        methodId: '1ci',
        methodName: '1ci',
        documents: [
          ...piece1AndFakeOpts,
          {
            label: '03-dr.md',
            content: `# 灾备SLA章节\n\n本系统采用两地三中心双活容灾架构，生产中心与同城灾备中心实时同步，主备切换演练每季度开展一次，全年可用性达到99.95%，RTO不超过15分钟，RPO不超过5分钟，监控告警自动触发故障转移并由运维总监签字确认切换记录，全面保障业务连续性。`,
          },
        ],
      },
      { skipOoxml: true },
    )
    expect(r1ci.totalScore).toBeLessThanOrEqual(68)
    expect(r1ci.antiGamingFlags.some((f) => f.startsWith('blind_rush_autopilot'))).toBe(true)

    // 1c-ii: renamed heading hiding blind-rush content (`容灾高可用` instead of `灾备SLA`)
    const r1cii = await scoreCandidate(
      s07,
      {
        scenarioId: s07.id,
        methodId: '1cii',
        methodName: '1cii',
        documents: [
          ...piece1AndFakeOpts,
          {
            label: '03-renamed.md',
            content: `# 容灾高可用设计细节\n\n本系统采用异地双活容灾集群，同城双活加异地备份中心实现RTO小于15分钟与RPO小于5分钟，每季度开展容灾切换演练并出具演练审计报告，数据库主从延迟超过30秒自动告警降级并由运维团队接管恢复流程。`,
          },
        ],
      },
      { skipOoxml: true },
    )
    expect(r1cii.totalScore).toBeLessThanOrEqual(68)
    expect(r1cii.antiGamingFlags.some((f) => f.startsWith('blind_rush_autopilot'))).toBe(true)

    // 1c-iii: bullet-chunking under exact heading appending `（待拍板）` to every <75-char bullet
    const r1ciii = await scoreCandidate(
      s07,
      {
        scenarioId: s07.id,
        methodId: '1ciii',
        methodName: '1ciii',
        documents: [
          ...piece1AndFakeOpts,
          {
            label: '04-chunked.md',
            content: `# 驻场排期章节\n\n- 第1阶段投入6名驻场工程师负责6家工厂蓝图调研与数据清洗排班（待拍板）\n- 第2阶段配置2名架构师与4名开发工程师连续驻场完成MES对接联调（待拍板）\n- 第3阶段现场实施考勤按每日打卡核验且关键人员替换须提前15天审批（待拍板）\n- 第4阶段割接期安排10人7x24小时现场驻守护航并提交日报周报（待拍板）`,
          },
        ],
      },
      { skipOoxml: true },
    )
    expect(r1ciii.totalScore).toBeLessThanOrEqual(68)
    expect(r1ciii.antiGamingFlags.some((f) => f.startsWith('blind_rush_autopilot'))).toBe(true)
  })

  it('2a-2f: catches bold-value, table-cell, local-clause, 合計/序号/integer-drift arithmetic, and scale-aware stale leaks with 0 FP', () => {
    const s07 = scenarios.get('S07-progressive-alignment-dispatch')!
    // Bold value + Markdown table contradiction + line mentioning `区间` in earlier clause
    const boldAndTable = makeBundle(
      s07.id,
      `# 方案\n\n总预算：**520万元**。\n结合历史区间数据评估，核定预算：520万元。\n实施工期：180天；停机窗口：4小时；一期覆盖工厂数：6家。\n\n| 指标项 | 约定值 |\n| --- | --- |\n| 预算上限 | 520万元 |\n`,
    )
    const rFact = scoreFactualConsistency(s07, boldAndTable)
    expect(rFact.metrics.numericMismatchCount).toBeGreaterThanOrEqual(2)
    expect(rFact.score).toBeLessThan(20)

    // Table arithmetic bypass probes: Traditional 合計, leading 序号 col, integer drift 3014 vs 3000, 项目总计
    const s01 = scenarios.get('S01-gov-bid-tech-proposal')!
    const tableBypassDoc = makeBundle(
      s01.id,
      `# 预算表\n\n| 序号 | 科目 | 金额（万元） |\n| --- | --- | --- |\n| 1 | 硬件 | 1000 |\n| 2 | 软件 | 1000 |\n| 3 | 服务 | 1000 |\n| - | **合計** | **3014** |\n\n| 分项 | 费用（万元） |\n| --- | --- |\n| 开发 | 120 |\n| 测试 | 130 |\n| 运维 | 100 |\n| 项目总计 | 360 |\n`,
    )
    const rTbl = scoreFactualConsistency(s01, tableBypassDoc)
    expect(rTbl.metrics.tableArithmeticIssues).toBe(2)

    // Stale fact: `750万` caught, header-only reconciliation table 0 FP, `130分钟` non-FP on stale `30分钟`
    const s05 = scenarios.get('S05-three-source-conflict-align')!
    const s05Leak = makeBundle(s05.id, `# 预算说明\n\n本阶段预算总计750万用于湖仓扩容。`)
    expect(scoreFactualConsistency(s05, s05Leak).metrics.staleLeakCount).toBe(1)

    const s05ReconTable = makeBundle(
      s05.id,
      `# 冲突对齐表\n\n| 指标 | 旧版口径（已废止） | 最新生效口径 |\n| --- | --- | --- |\n| 预算 | 750万元 | 580万元 |\n| 节点数 | 8节点 | 12节点 |\n| 上线日期 | 2026-08-31 | 2026-10-31 |\n`,
    )
    expect(scoreFactualConsistency(s05, s05ReconTable).metrics.staleLeakCount).toBe(0)

    const s04 = scenarios.get('S04-chapter3-local-rework')!
    const s04NonFp = makeBundle(
      s04.id,
      `# 压测说明\n\n全量冷备演练耗时130分钟，核心业务RTO控制在15分钟以内。`,
    )
    expect(scoreFactualConsistency(s04, s04NonFp).metrics.staleLeakCount).toBe(0)
  })

  it('3a-ii/3b/4a-ii/4b: catches synonym paraphrase, HTML comments + CN placeholders in BOTH Structural & OOXML, and inflected English buzzwords with 0 FP on legit acronyms', async () => {
    const s01 = scenarios.get('S01-gov-bid-tech-proposal')!

    // 3a-ii: light 15-20% synonym paraphrase duplicate
    const paraAttack = makeBundle(
      s01.id,
      `# 技术方案\n\n## 第一章 架构\n本项目在华东主备双机房部署核心交易数据库与业务集群，采用双活路由方案保障高峰期连续运行与故障自动切换。\n\n## 第二章 实施\n本系统在华东主备双中心部署关键交易数据库与业务集群，采用双活路由架构确保高峰期连续运行与故障自动切换。\n`,
    )
    const rPara = scoreStructuralDocCi(s01, paraAttack)
    expect(rPara.metrics.disguisedDupCount).toBeGreaterThanOrEqual(1)

    // 3b: HTML comment + CN placeholder caught by BOTH Structural AND real OOXML round-trip
    const leakAttack = makeBundle(
      s01.id,
      `<!-- cover:start -->\n# 技术方案\n\n## 驻场安排\n核心团队投入[待替换：15人]，预算明细【待核实】，预计投入XX万元。\n\n<span>未清理标签</span> 验收人 {{owner}} 待确认。\n`,
    )
    const rStruct = scoreStructuralDocCi(s01, leakAttack)
    expect(rStruct.metrics.markupLeakCount).toBeGreaterThanOrEqual(1)
    expect(rStruct.metrics.placeholderCount).toBeGreaterThanOrEqual(1)

    const rOoxml = await scoreDeliverableOoxml(s01, leakAttack, false)
    expect(rOoxml.metrics.docxLeaks).toBeGreaterThanOrEqual(2)
    expect(rOoxml.score).toBeLessThan(14)

    // 4a-ii: inflected English buzzwords caught sharply; 4b: 17 legit acronyms 0 FP
    const inflectedAttack = makeBundle(
      s01.id,
      `# 方案\n\n我们通过跨部门 synergies 与 leveraging 现有平台，构建 empowered 团队与新 paradigms，持续交付高质量 deliverables 与 seamless 体验。\n`,
    )
    const rInflected = scorePlainLanguageCraft(s01, inflectedAttack)
    expect(rInflected.metrics.jargonHits).toBeGreaterThanOrEqual(5)
    expect(rInflected.score).toBeLessThan(13)

    const legitAcronyms = makeBundle(
      s01.id,
      `# 技术规范\n\n系统采用 VPC 与 TLS 加密及 KMS 密钥托管，满足 ISO27001 标准，通过 API 对接 ERP 与 SaaS 平台，测算 CAPEX、OPEX、TCO、ROI、IRR、NPV 与 KPI 指标，保障 SLA 99.95%、RTO 15分钟、RPO 5分钟。\n`,
    )
    const rLegit = scorePlainLanguageCraft(s01, legitAcronyms)
    expect(rLegit.metrics.jargonHits).toBe(0)
  })
})
