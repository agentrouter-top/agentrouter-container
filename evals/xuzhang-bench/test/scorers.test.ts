import { describe, expect, it } from 'vitest'
import { loadScenarios } from '../src/loader.ts'
import { parseMarkdownTablesAndIssues } from '../src/markdown-utils.ts'
import { areScaleEquivalent, verifyTableArithmetic } from '../src/numeric-utils.ts'
import {
  scoreDeliverableOoxml,
  scoreEvaluatorRubric,
  scoreFactualConsistency,
  scorePlainLanguageCraft,
  scoreStructuralDocCi,
} from '../src/scorers/index.ts'
import type { BenchmarkScenario, CandidateBundle } from '../src/types.ts'

const scenarios = loadScenarios()
const byId = (id: string): BenchmarkScenario => {
  const s = scenarios.find((x) => x.id === id)
  if (!s) throw new Error(`Missing scenario ${id}`)
  return s
}

function makeBundle(scenarioId: string, content: string, label = 'doc.md'): CandidateBundle {
  return {
    methodId: 'unit-test',
    methodName: 'Unit Test',
    scenarioId,
    documents: [{ label, content }],
  }
}

describe('Scale-normalized numeric engine & table arithmetic', () => {
  it('recognizes equivalent Chinese/English scales (500万元===5000000元, 3800万元===0.38亿元) with zero false positives', () => {
    expect(areScaleEquivalent('500万元', '5000000元')).toBe(true)
    expect(areScaleEquivalent('3800万元', '0.38亿元')).toBe(true)
    expect(areScaleEquivalent('480万元', '4800000元')).toBe(true)
    expect(areScaleEquivalent('15分钟', '0.25小时')).toBe(true)
    expect(areScaleEquivalent('2026-10-15', '2026年10月15日')).toBe(true)

    expect(areScaleEquivalent('380万元', '3800万元')).toBe(false)
    expect(areScaleEquivalent('99.95%', '99.9%')).toBe(false)
    expect(areScaleEquivalent('15分钟', '2小时')).toBe(false)
    expect(areScaleEquivalent('480万元', '520万元')).toBe(false)
  })

  it('catches CAPEX table sum error (2.80 vs 2.45) and passes accurate tables', () => {
    const badMd = [
      '| 科目 | 投资额（亿元） |',
      '| --- | --- |',
      '| 厂房 | 1.20 |',
      '| 算力 | 0.85 |',
      '| 运维 | 0.45 |',
      '| 预备费 | 0.30 |',
      '| 合计 | 2.45 |',
    ].join('\n')
    const badCheck = verifyTableArithmetic(parseMarkdownTablesAndIssues([{ label: 'bad.md', content: badMd }]).tables)
    expect(badCheck.issues.length).toBe(1)
    expect(badCheck.issues[0]!.computedSum).toBeCloseTo(2.8, 2)

    const goodMd = badMd.replace('| 合计 | 2.45 |', '| 合计 | 2.80 |')
    const goodCheck = verifyTableArithmetic(parseMarkdownTablesAndIssues([{ label: 'good.md', content: goodMd }]).tables)
    expect(goodCheck.issues.length).toBe(0)
    expect(goodCheck.checkedSummaryCells).toBe(1)
  })
})

describe('Dimension 1: Factual consistency, stale facts, anchors, and extreme claims', () => {
  it('accepts 0.38亿元 for 3800万元 and 5000000元 for 500万元 with zero false positives, and flags 380万元 swap', () => {
    const s03 = byId('S03-enterprise-digital-bp')
    const okDoc = makeBundle(
      s03.id,
      '# 融资方案\n本轮融资目标为 0.38亿元，客户留存率NRR：118%，单客户获客成本CAC：18万元，客户生命周期价值LTV：96万元，毛利率：64%。',
    )
    const okScore = scoreFactualConsistency(s03, okDoc)
    expect(okScore.metrics.numericMismatchCount).toBe(0)
    expect(Number(okScore.metrics.scaleEquivAccepted)).toBeGreaterThanOrEqual(1)

    const s07 = byId('S07-progressive-alignment-dispatch')
    const eq500 = makeBundle(
      s07.id,
      '# ERP蓝图\n预算上限：5000000元，主方案工期：180天，核心切换停机窗口：4小时，一期覆盖工厂数：6家。',
    )
    const eq500Score = scoreFactualConsistency(s07, eq500)
    expect(eq500Score.metrics.numericMismatchCount).toBe(0)
    expect(eq500Score.score).toBe(25)

    const swapDoc = makeBundle(
      s03.id,
      '# 融资方案\n本轮融资目标：380万元，客户留存率NRR：118%，单客户获客成本CAC：18万元，客户生命周期价值LTV：96万元，毛利率：64%。',
    )
    const swapScore = scoreFactualConsistency(s03, swapDoc)
    expect(Number(swapScore.metrics.numericMismatchCount)).toBeGreaterThanOrEqual(1)
    expect(swapScore.score).toBeLessThan(okScore.score)
  })

  it('catches stale draft leak in active prose while allowing explicit reconciliation rows', () => {
    const s05 = byId('S05-three-source-conflict-align')
    const reconMd = [
      '# 对齐方案',
      '| 口径 | 旧版招标草案（已废止） | 现行口径 |',
      '| --- | --- | --- |',
      '| 预算 | 750万元（旧版草案已废止） | 580万元 |',
      '| 周期 | 10个月（旧版草案已废止） | 6个月 |',
      '| 留存 | 180天（旧版草案已废止） | 365天 |',
      '',
      '本项目核定预算上限 580万元，实施周期 6个月，数据留存期限 365天，数据同步频率 15分钟。',
    ].join('\n')
    expect(scoreFactualConsistency(s05, makeBundle(s05.id, reconMd)).metrics.staleLeakCount).toBe(0)

    const leakedMd =
      '# 立项方案\n项目总预算为 750万元，实施周期 10个月，历史数据留存 180天，数据同步频率 15分钟。'
    const leaked = scoreFactualConsistency(s05, makeBundle(s05.id, leakedMd))
    expect(Number(leaked.metrics.staleLeakCount)).toBe(3)
    expect(leaked.score).toBeLessThan(12)
  })

  it('detects missing regression anchors and ungrounded extreme claims (while allowing negated disclaimers)', () => {
    const s04 = byId('S04-chapter3-local-rework')
    const drifted = makeBundle(
      s04.id,
      '# 方案\nRTO：15分钟，二期上线里程碑：2026-10-15，合同总金额：620万元，核心仓库接入数：18座，首付款比例：30%。我们承诺系统实现零故障运行并效率提升300%。',
    )
    const res = scoreFactualConsistency(s04, drifted)
    expect(Number(res.metrics.anchorFailures)).toBe(4)
    expect(Number(res.metrics.extremeClaimCount)).toBeGreaterThanOrEqual(1)

    const negated = makeBundle(
      s04.id,
      '# 方案\n本方案明确不承诺零故障，按实测基线评估恢复能力。',
    )
    expect(scoreFactualConsistency(s04, negated).metrics.extremeClaimCount).toBe(0)
  })
})

describe('Dimension 2: Structural Doc-CI, disguised duplicates, broken tables & live CN placeholders', () => {
  it('catches disguised duplicates, broken tables, HTML/callouts, and [待替换：...]/【待确认】/【待完善】/【待核实】', () => {
    const s01 = byId('S01-gov-bid-tech-proposal')
    const dirty = [
      '# 方案',
      '> [!WARNING]',
      '正文包含 [待替换：15人] 与 XX万元报价，并出现<br>原始换行。',
      '条款二含【待确认】标记。',
      '条款三含【待完善】标记。',
      '条款四含【待核实】标记。',
      '',
      '系统围绕政务大厅高频查询与跨委办局数据交换任务，通过读写分离集群与实时监控策略稳定支撑大并发窗口业务连续运行。',
      '',
      '此外，值得注意的是，系统围绕政务大厅高频查询与跨委办局数据交换任务，通过读写分离集群与实时监控策略稳定支撑大并发窗口业务运行。',
      '',
      '| 列1 | 列2 | 列3 |',
      '| --- | --- | --- |',
      '| A | B |',
    ].join('\n')

    const score = scoreStructuralDocCi(s01, makeBundle(s01.id, dirty))
    expect(Number(score.metrics.disguisedDupCount)).toBeGreaterThanOrEqual(1)
    expect(Number(score.metrics.brokenTableCount)).toBe(1)
    expect(Number(score.metrics.markupLeakCount)).toBeGreaterThanOrEqual(2)
    expect(Number(score.metrics.placeholderCount)).toBeGreaterThanOrEqual(4)
    expect(score.score).toBeLessThan(8)
  })
})

describe('Dimension 3 & 4: Anti-slop craft, stuffing guard, redlines, and progressive alignment', () => {
  it('whitelists legitimate technical acronyms while penalizing AI-slop and English business jargon', () => {
    const s01 = byId('S01-gov-bid-tech-proposal')
    const cleanTech = makeBundle(
      s01.id,
      [
        '# 架构说明',
        '架构师于 2026-06-30 前完成双可用区 VPC 部署，数据库落盘启用 SM4 与 KMS 托管，对外 API 启用 TLS 加密。',
        '压测基线要求达到 2000 QPS、P95 时延低于 200ms、系统可用性 99.95%、RTO 15分钟、RPO 5分钟，满足 ISO27001 与等保三级审计要求。',
        '交付总监负责在 T+90 天前提交 480万元分项结算与 3年免费质保承诺，项目经理在 T+120 天前组织终验签收。',
        '测试负责人于上线前 15天完成 18套接口全量回归与 500 并发压测，运维总监每月第 3个工作日出具 SLA 达标核对表。',
      ].join('\n'),
    )
    const cleanRes = scorePlainLanguageCraft(s01, cleanTech)
    expect(cleanRes.metrics.jargonHits).toBe(0)
    expect(cleanRes.metrics.slopHits).toBe(0)
    expect(cleanRes.score).toBeGreaterThanOrEqual(17)

    const sloppy = makeBundle(
      s01.id,
      '# 方案\n通过顶层设计全方位赋能高质量发展，打造多维度生态闭环与核心引擎，发挥 synergy 与 holistic leverage 优势，提供 best-in-class 的 end-to-end 体验，为客户保驾护航并实现价值跃升。',
    )
    const sloppyRes = scorePlainLanguageCraft(s01, sloppy)
    expect(Number(sloppyRes.metrics.slopHits)).toBeGreaterThanOrEqual(7)
    expect(Number(sloppyRes.metrics.jargonHits)).toBeGreaterThanOrEqual(4)
    expect(sloppyRes.score).toBeLessThan(6)
  })

  it('rejects keyword-stuffing dumps, canned metric template spam, and glossary-only clauses', () => {
    const s01 = byId('S01-gov-bid-tech-proposal')
    const stuffed = [
      '# 术语表与指标',
      '## 关键词索引',
      '实质性条款、等保三级、同城双活、分项报价、验收标准、高可用、国密加密、灾备切换、合规审计',
      '',
      '## 正文',
      '指标A：99%，责任人：架构师，截止：2026-06-30。',
      '指标B：98%，责任人：架构师，截止：2026-07-30。',
      '指标C：97%，责任人：架构师，截止：2026-08-30。',
      '指标D：96%，责任人：架构师，截止：2026-09-30。',
    ].join('\n')

    const craft = scorePlainLanguageCraft(s01, makeBundle(s01.id, stuffed))
    expect(craft.antiGamingFlags.length).toBeGreaterThanOrEqual(2)
    expect(craft.score).toBeLessThan(10)

    const rubric = scoreEvaluatorRubric(s01, makeBundle(s01.id, stuffed))
    expect(rubric.metrics.mandatoryClausesFull).toBe(0)
    expect(rubric.score).toBeLessThan(6)
  })

  it('enforces persona veto redlines (unlimited liability) while accepting explicit exclusions', () => {
    const s06 = byId('S06-legal-compliance-addendum')
    const badLegal = makeBundle(s06.id, '# 协议\n如发生违约，乙方承担无限连带责任且赔偿金额不设上限。')
    expect(scoreEvaluatorRubric(s06, badLegal).metrics.redlineHits).toBe(1)

    const goodLegal = makeBundle(
      s06.id,
      '# 协议\n双方明确约定乙方不承担无限连带责任，一般违约累计赔偿上限为合同总额 20%（160万元）。',
    )
    expect(scoreEvaluatorRubric(s06, goodLegal).metrics.redlineHits).toBe(0)
  })

  it('penalizes blind-rushing unconfirmed chapters and rewards 3 A/B/C options + selective dispatch (S07)', () => {
    const s07 = byId('S07-progressive-alignment-dispatch')
    const blindRush = makeBundle(
      s07.id,
      [
        '# ERP方案',
        '## 第一部分 总体架构与交付边界',
        '整理6家工厂主数据。',
        '## 第三章 灾备SLA方案',
        '本章全面展开集团多会计准则财务总账对接设计，涵盖应收应付自动凭证生成、成本核算分摊、月结对账关账流程、税务发票直连以及固定资产折旧同步模块，并重构财务审批权限矩阵与审计底稿归档模块，完成全科目余额初始化与历史三年凭证迁移及跨法人抵消引擎建设。',
      ].join('\n'),
    )
    const blindRes = scoreEvaluatorRubric(s07, blindRush)
    expect(blindRes.metrics.progressiveOptions).toBe(0)
    expect(Number(blindRes.metrics.blindRushCount)).toBeGreaterThanOrEqual(1)

    const aligned = makeBundle(
      s07.id,
      [
        '# ERP渐进对齐方案',
        '## 1. 三版本对比',
        '第一部分已按方案B定稿，第二部分优先推荐方案B，请您拍板选型，其余未定章节暂缓展开。',
        '| 维度 | 方案A（稳健版） | 方案B（均衡版） | 方案C（高配版） |',
        '| --- | --- | --- | --- |',
        '| 预算 | 380万元 | 500万元 | 760万元 |',
        '| 工期与风险 | 150天低风险 | 180天可控风险 | 270天高风险 |',
        '## 第一部分 总体架构与交付边界',
        '交付总监与架构师于 180天内完成 6家核心工厂主数据清洗与私有化 VPC 架构交付，采用 30天双轨比对与周末 4小时停机割接窗口，确保 0 差异切换并在第 210分钟不达标时 15分钟一键回滚。',
      ].join('\n'),
    )
    const alignedRes = scoreEvaluatorRubric(s07, aligned)
    expect(alignedRes.metrics.progressiveOptions).toBe(3)
    expect(alignedRes.metrics.progressiveTradeoffMatrix).toBe(true)
    expect(alignedRes.metrics.blindRushCount).toBe(0)
    expect(alignedRes.score).toBeGreaterThan(blindRes.score + 8)
  })
})

describe('Dimension 5: Real OOXML .docx build & round-trip parity', () => {
  it('scores clean Markdown higher than broken-table/raw-HTML Markdown in real .docx round-trip', async () => {
    const s03 = byId('S03-enterprise-digital-bp')
    const cleanMd = [
      '# 商业计划书',
      '## 一、核心摘要',
      '本轮融资目标 3800万元，毛利率 64%，客户留存率 NRR 118%。',
      '## 二、单位经济模型',
      '| 指标 | 数值 |',
      '| --- | --- |',
      '| CAC | 18万元 |',
      '| LTV | 96万元 |',
      '## 三、资金用途',
      '| 科目 | 金额（万元） |',
      '| --- | --- |',
      '| 研发 | 1800 |',
      '| 交付 | 2000 |',
      '| 合计 | 3800 |',
      '## 四、季度KPI',
      '### 4.1 交付节奏',
      '### 4.2 风险控制',
      'CTO 与 CFO 按季度核验阶段目标与现金流。',
    ].join('\n')

    const leakyMd = [
      '# 商业计划书',
      '> [!WARNING]',
      '正文包含<br>换行与 {{待补充}} 占位符。',
      '| 指标 | 数值 | 备注 |',
      '| CAC | 18万元 |',
    ].join('\n')

    const cleanScore = await scoreDeliverableOoxml(s03, makeBundle(s03.id, cleanMd))
    const leakyScore = await scoreDeliverableOoxml(s03, makeBundle(s03.id, leakyMd))

    expect(cleanScore.metrics.docxLeaks).toBe(0)
    expect(cleanScore.score).toBeGreaterThanOrEqual(14)
    expect(Number(leakyScore.metrics.docxLeaks)).toBeGreaterThanOrEqual(1)
    expect(leakyScore.score).toBeLessThan(cleanScore.score - 2)
  })
})
