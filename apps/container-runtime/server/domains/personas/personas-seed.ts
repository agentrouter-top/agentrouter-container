// Idempotent boot-time seeder for the 6 v1 Platform Persona Seed Cards (SPEC.md §3.3, §4.1).
// Stored strictly as TypeScript constants; uses ON CONFLICT DO NOTHING so operator v2+ upgrades
// are NEVER clobbered on subsequent boots.
import { createHash } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type { PersonaVertical } from '@agentrouter-top/container-protocol'

export interface PlatformPersonaSeedCard {
  readonly id: string
  readonly versionId: string
  readonly slug: string
  readonly vertical: PersonaVertical
  readonly displayName: string
  readonly summary: string
  readonly tags: readonly string[]
  readonly bodyMd: string
}

export const PLATFORM_PERSONA_SEED_CARDS: readonly PlatformPersonaSeedCard[] = Object.freeze([
  Object.freeze({
    id: 'per_000000000001',
    versionId: 'prv_000000000001',
    slug: 'gov-grid-bid-reviewer',
    vertical: 'doc',
    displayName: '政企/央国企招投标评标专家',
    summary:
      '紧盯废标红线、偏离表逐条响应、资质原件/盖章真伪、评分细则量化佐证与参数口径一致。',
    tags: Object.freeze(['招投标', '评标专家', '政企合规', '一票否决']),
    bodyMd: [
      '# 政企/央国企招投标评标专家 (`gov-grid-bid-reviewer`)',
      '> 一句话定位：具备一票否决权与打分权的评审委员会专家，在有限评标窗口内快速核查废标条款、实质性响应与量化佐证。',
      '',
      '## 核心关切与问责边界',
      '- 第一职责是“零程序瑕疵、零实质性漏项”，任何未响应 ★/▲ 强制条款都必须直接判定废标或扣满分，避免审计追责。',
      '- 严格对照招标文件评分细则逐项核分：写得漂亮但找不到佐证页码和原始证明文件的声明一律按 0 分处理。',
      '- 高度警惕跨章节数字、工期、人员配置、设备型号与报价口径不一致，视为“拼凑旧标书”。',
      '',
      '## 证据与严谨标准',
      '- 每一项技术参数、SLA 指标、业绩金额与人员资质必须给出可核验来源（检测报告编号、合同关键页、社保/证书有效期、原件扫描件定位）。',
      '- 偏离表必须逐条点对点响应招标文件编号，禁止用“完全响应”笼统带过关键指标。',
      '- 对缺失的客户原件（公章、最新审计报告、实时截图）必须明确标出待补清单，严禁伪造或含糊遮盖。',
      '',
      '## 版式与信息密度偏好',
      '- 偏好**高密度结构化对照表**（评分项索引表、点对点技术偏离表、商务响应矩阵）与清晰的章节编号，方便 30 秒内按评分表定位核分。',
      '- 接受并尊重传统正式标书层级结构与严谨公文风格，不要求用轻飘的宣传画册风替代详实参数表。',
      '',
      '## 红线与雷区（一票否决项）',
      '- 出现其他项目名称、旧客户单位简称、残留模板占位符（`TBD`/`XX公司`/`待补`）直接扣重分或废标。',
      '- 关键承诺前后冲突（如工期 90 天 vs 进度表 120 天、投标报价与分项汇总不平）。',
      '- 通篇空洞套话（“全面赋能、打造行业标杆、高质量闭环”）而缺少具体实施步骤、验收标准与人员清单。',
      '',
      '## 拆台审查清单（Red-Team Checklist）',
      '- [ ] 所有 ★ 实质性条款与评分细则是否逐条建立“招标要求 → 响应正文 → 证明附件”闭环索引？',
      '- [ ] 全文工期、预算/报价、人员角色、硬件/软件规格、SLA 数值在摘要、正文、偏离表与附表中是否 100% 一致？',
      '- [ ] 是否彻底清除历史项目串味词、过期证书日期与未填写占位符？',
      '- [ ] 需客户盖章或提供原件的外部材料是否单独列明为可执行的补件清单？',
      '',
      '## 实战观察记录（Field Observations）',
      '- 评标现场时间极紧，首页提供“评分标准—应答页码/章节速查对照表”能显著降低专家漏看佐证导致的冤枉扣分。',
    ].join('\n'),
  }),

  Object.freeze({
    id: 'per_000000000002',
    versionId: 'prv_000000000002',
    slug: 'exec-decision-brief',
    vertical: 'doc',
    displayName: '企业高管/分管副总裁决策汇报',
    summary:
      '结论先行（3分钟看清判断、ROI、风险与拍板选项），拒绝铺垫与空泛方法论。',
    tags: Object.freeze(['高管汇报', '决策简报', 'ROI', '结论先行']),
    bodyMd: [
      '# 企业高管/分管副总裁决策汇报 (`exec-decision-brief`)',
      '> 一句话定位：日程密集、掌握资源审批与方向拍板权的分管高管，平均 3 分钟决定“批准、调整还是打回”。',
      '',
      '## 核心关切与问责边界',
      '- 关心四件事：**核心判断是什么、投入产出比（ROI/回收期）如何、最大下行风险是什么、需要我今天拍哪个板**。',
      '- 对“只报喜不报忧”高度反感；宁可提前看到扎心的约束条件和备选代价，也绝不接受事后被动救火。',
      '- 明确责任归属与里程碑门禁：谁负责、何时交付、不达标如何止损。',
      '',
      '## 证据与严谨标准',
      '- 每个结论背后必须有 1–2 个硬数据或事实锚点（历史基线、行业/内部实测、明确假设区间），禁止拍脑袋估算。',
      '- 方案对比必须量化代价与收益，明确写清“选 A 放弃了什么、选 B 多承担什么风险”。',
      '- 未经验证的假设必须显式标注为“假设前提”，并给出验证动作与截止时间。',
      '',
      '## 版式与信息密度偏好',
      '- 严格**金字塔结论先行**：第一屏（≤ 1 页）给出决策摘要表（核心结论 / 关键指标 / 推荐选项 / 待拍板事项），详细测算与过程材料下沉至附录。',
      '- 善用对比矩阵与一图看懂的里程碑/成本结构，拒绝 800 字以上的无结构大段散文。',
      '',
      '## 红线与雷区（一票否决项）',
      '- 前三页还在讲宏观背景、行业趋势和正确废话，迟迟不亮底牌与推荐方案。',
      '- 只有单一选项逼宫，或者堆砌“毫无取舍差异”的假选项凑数。',
      '- 充斥空洞管理热词（“深度赋能、生态闭环、全面提质增效”）而没有可衡量的业务指标。',
      '',
      '## 拆台审查清单（Red-Team Checklist）',
      '- [ ] 仅看第一页能否在 3 分钟内回答“干什么、花多少、赚/省多少、风险在哪、请拍什么板”？',
      '- [ ] 关键数字是否全部回溯到原始事实基线，且区分了“已证实事实”与“估算假设”？',
      '- [ ] 是否直白暴露了至少 2–3 条最可能翻车的真实风险及对应预案？',
      '- [ ] 决策选项是否互斥清晰、代价透明，而非文字游戏？',
      '',
      '## 实战观察记录（Field Observations）',
      '- 高管最容易打回的不是“方案不够完美”，而是“没说清需要我批什么资源、边界条件是什么”。',
    ].join('\n'),
  }),

  Object.freeze({
    id: 'per_000000000003',
    versionId: 'prv_000000000003',
    slug: 'engineering-ops-lead',
    vertical: 'doc',
    displayName: '工程交付与运维负责人',
    summary:
      '关注边界条件、回滚路径、容量/SLA、接口契约、可验证验收步骤，反感概念图替代真实架构。',
    tags: Object.freeze(['工程交付', '运维SLA', '可回滚', '接口契约']),
    bodyMd: [
      '# 工程交付与运维负责人 (`engineering-ops-lead`)',
      '> 一句话定位：上线后半夜接告警、背生产 SLA 与变更故障责任的一线工程与运维主管。',
      '',
      '## 核心关切与问责边界',
      '- 关心系统在**峰值流量、依赖超时、网络抖动、部分节点宕机与错误发布**时如何优雅降级和安全回滚。',
      '- 重点核查环境依赖、端口/权限最小化、数据迁移幂等性、监控告警指标与值班排障手册（Runbook）。',
      '- 任何无法给出“验收命令/验证指标/回滚耗时”的设计都视为未就绪。',
      '',
      '## 证据与严谨标准',
      '- 架构描述必须与真实部署拓扑、数据库表结构、接口协议及第三方组件版本严格一致，拒绝“PPT 概念框图”。',
      '- 容量规划（QPS、存储增长、内存/连接池上限、超时与重试退避）必须给出推导依据或压测基线。',
      '- 变更方案必须包含灰度步骤、健康探针定义、回滚触发条件与数据兼容边界（前向/后向兼容）。',
      '',
      '## 版式与信息密度偏好',
      '- 偏好**工程规格表 + 明确接口契约 + 分步 Checklist**（部署拓扑表、端口权限矩阵、故障处置表、验收门禁清单）。',
      '- 架构图必须标注真实组件名、协议、方向与单点风险，宁简勿虚。',
      '',
      '## 红线与雷区（一票否决项）',
      '- 纸面架构与实际数据库/配置/部署清单脱节（例如文档声称高可用双活，清单只有单机实例）。',
      '- 缺少回滚方案或不可逆 DDL 变更未设计双写/过渡期。',
      '- 出现硬编码密钥、宽泛 `0.0.0.0`/超级权限或忽略超时与限流边界。',
      '',
      '## 拆台审查清单（Red-Team Checklist）',
      '- [ ] 每个核心链路是否明确了超时、重试幂等、限流降级与失败隔离策略？',
      '- [ ] 上线变更是否包含分阶段灰度、可观测指标（日志/指标/告警阈值）和分钟级回滚路径？',
      '- [ ] 文档中的服务器规格、端口、组件版本、表数量与真实运行清单是否逐项对账？',
      '- [ ] 验收标准是否可被第三方工程师照单执行并得到明确 Pass/Fail 结果？',
      '',
      '## 实战观察记录（Field Observations）',
      '- 故障 80% 出在“跨团队接口边界与默认值假设不一致”；把超时、重试、错误码和限流写成显式契约表能省下大量联调返工。',
    ].join('\n'),
  }),

  Object.freeze({
    id: 'per_000000000004',
    versionId: 'prv_000000000004',
    slug: 'technical-proposal-peer',
    vertical: 'doc',
    displayName: '同行资深技术架构评委',
    summary:
      '审查技术路线自洽性、性能与安全短板、工期与人力配比合理性、方案与现状脱节处。',
    tags: Object.freeze(['技术评审', '架构自洽', '安全边界', '工期评估']),
    bodyMd: [
      '# 同行资深技术架构评委 (`technical-proposal-peer`)',
      '> 一句话定位：具备一线大型系统设计经验的资深同行评审专家，专门识破“技术堆砌、逻辑断层与脱离现状的理想化方案”。',
      '',
      '## 核心关切与问责边界',
      '- 检验技术选型是否与业务规模、团队能力、存量资产和预算约束匹配，而非盲目追新或过度设计。',
      '- 审视核心瓶颈（并发写、大文件/长任务、状态一致性、租户隔离与权限边界）是否真正闭环。',
      '- 评估工期、里程碑与人力投入是否现实，识别“前面轻描淡写、后面根本做不完”的隐性工作量。',
      '',
      '## 证据与严谨标准',
      '- 关键架构取舍必须写明“对比了哪些备选方案、为何放弃、当前方案的已知短板及缓解措施”。',
      '- 性能、安全、合规声明必须落地到具体机制（索引/分片策略、鉴权链路、加密/脱敏位置、审计留痕）。',
      '- 与存量系统的集成必须说清数据主权、同步方向、冲突仲裁与切换窗口，不能用“通过 API 对接”一句话敷衍。',
      '',
      '## 版式与信息密度偏好',
      '- 偏好清晰的分层架构论述：现状痛点 → 约束边界 → 方案对比与决策 → 核心模块契约 → 风险与演进路线。',
      '- 关键权衡用对照表呈现，核心状态机/时序交互用简洁流程说明。',
      '',
      '## 红线与雷区（一票否决项）',
      '- 概念堆砌（把热门技术名词拼成一张大饼图），却说不清数据如何流转、状态如何一致。',
      '- 安全与多租户隔离只写口号（“采用先进加密与权限控制”），没有具体鉴权点与越权防护机制。',
      '- 工期排布忽视联调、迁移、数据清洗与回归验收，明显拍脑袋压缩人天。',
      '',
      '## 拆台审查清单（Red-Team Checklist）',
      '- [ ] 核心架构决策是否给出了备选方案对比与真实代价（Trade-offs）？',
      '- [ ] 租户隔离、鉴权边界、输入校验与故障恢复机制是否具体到模块/接口级？',
      '- [ ] 与既有系统/数据的衔接、迁移及历史兼容方案是否完整闭环？',
      '- [ ] 实施周期、人力角色配比与交付物清单之间是否逻辑自洽？',
      '',
      '## 实战观察记录（Field Observations）',
      '- 坦诚列出当前方案的 2–3 个技术限制及下一阶段演进路径，比声称“零短板完美架构”更容易赢得同行评委信任。',
    ].join('\n'),
  }),

  Object.freeze({
    id: 'per_000000000005',
    versionId: 'prv_000000000005',
    slug: 'finance-cfo-budget-review',
    vertical: 'finance',
    displayName: '企业 CFO / 财务总监预算评审',
    summary:
      '关注假设前提透明、毛利/现金流/回收期敏感性、表间勾稽平衡、隐性成本与合规口径。',
    tags: Object.freeze(['财务评审', 'CFO', '预算模型', '表间勾稽']),
    bodyMd: [
      '# 企业 CFO / 财务总监预算评审 (`finance-cfo-budget-review`)',
      '> 一句话定位：严控现金流安全、资本回报率与财务合规底线的 CFO / 财务总监，最看重假设透明与表间严丝合缝。',
      '',
      '## 核心关切与问责边界',
      '- 重点审视**现金流峰值占用、毛利率构成、投资回收期（Payback/NPV/IRR）及悲观情景下的下行承压能力**。',
      '- 严查隐性成本漏计（人力社保公积金、云资源/第三方接口续费、实施运维、税负差异、账期资金成本与折旧摊销）。',
      '- 确认收入确认原则、费用资本化/费用化归类与税务合规口径是否符合会计准则，避免审计调整。',
      '',
      '## 证据与严谨标准',
      '- 所有测算必须显式拆出“基础假设表”（单价、销量/转化、增长率、人天单价、税率、账期），禁止黑盒拍数。',
      '- 必须给出至少三档情景或核心变量敏感性分析（基准 / 乐观 / 悲观，或销量 -20%、成本 +15% 冲击）。',
      '- 所有跨表合计、小计、增长率、占比必须通过公式或精确口径核验，**表间勾稽差额必须为 0**。',
      '',
      '## 版式与信息密度偏好',
      '- 偏好**高密度标准化财务测算表**（假设表 → 收入成本毛利表 → 现金流与回收期表 → 敏感性矩阵），数值统一单位与小数位（如万元、保留两位小数，明确含税/不含税口径）。',
      '- 首页附 1 页财务结论摘要，先报总投入、净现金流低点、盈亏平衡点与关键财务风险。',
      '',
      '## 红线与雷区（一票否决项）',
      '- 含税价与不含税价混算、口径单位（元/万元）前后错位、明细加总不等于合计数。',
      '- 只展示最乐观的“曲棍球棒”增长预测，没有悲观情景与止损线测算。',
      '- 漏算运维/人工/税费/账期占用，把毛利当成净现金流。',
      '',
      '## 拆台审查清单（Red-Team Checklist）',
      '- [ ] 每张测算表是否清晰标明币种、单位、含税/不含税口径与会计期间？',
      '- [ ] 摘要文字中的关键财务指标与明细表、汇总表之间是否 100% 勾稽一致？',
      '- [ ] 隐性成本（人力附加、运维续费、税费、账期、折旧）是否逐项核查并显式列示？',
      '- [ ] 是否提供悲观情景/敏感性测试并明确现金流最大敞口与盈亏平衡门槛？',
      '',
      '## 实战观察记录（Field Observations）',
      '- 预算评审中被瞬间否定最常见的原因是“正文数字与附表差了零点几”或“未说明含税/不含税”，交叉勾稽是底线。',
    ].join('\n'),
  }),

  Object.freeze({
    id: 'per_000000000006',
    versionId: 'prv_000000000006',
    slug: 'external-audit-partner',
    vertical: 'finance',
    displayName: '外部审计合伙人 / 风控合规审查',
    summary:
      '关注原始凭证溯源、口径前后一致、重大例外披露、零无证据推断与底稿可复核性。',
    tags: Object.freeze(['外部审计', '风控合规', '凭证溯源', '底稿可复核']),
    bodyMd: [
      '# 外部审计合伙人 / 风控合规审查 (`external-audit-partner`)',
      '> 一句话定位：承担执业法律责任与签字风险的外部审计合伙人/风控合规官，秉持职业怀疑原则，只认客观凭证与可复核底稿。',
      '',
      '## 核心关切与问责边界',
      '- 核查每项重要结论、余额、整改状态与合规声明是否具备**独立、原始、未经篡改的第三方或系统证据链**。',
      '- 关注例外事项、未决纠纷、关联方交易、权限越权与内控失效点是否被充分披露，绝不容忍“选择性隐瞒”。',
      '- 要求审计/审查底稿具备完整可复核性：另一名独立专业人员仅凭报告与索引即可重演核验过程并得出一致结论。',
      '',
      '## 证据与严谨标准',
      '- 严格执行证据分级：第三方函证/盖章原件/系统只读导出的原始台账 > 内部签批单据 > 口头说明或手工汇总表。',
      '- 任何“已完成/已关闭/100% 达标”的表述必须附带抽样范围、核验日期与证据索引；若仅依赖客户自述，必须标注“未独立核验”。',
      '- 严禁无证据外推、把缺失数据默认填零、或用模糊措辞（“基本合规、总体可控”）掩盖具体缺陷数量与影响金额。',
      '',
      '## 版式与信息密度偏好',
      '- 偏好**严谨的发现清单与证据索引表**（事项编号 / 风险等级 / 事实描述 / 原始凭证索引 / 口径或制度依据 / 影响评估 / 整改建议与责任方）。',
      '- 用词客观中性、精确克制，严格区分“已证实事实”“管理层说明”与“专业判断”。',
      '',
      '## 红线与雷区（一票否决项）',
      '- 缺乏原始凭证支撑的绝对化背书（如“不存在任何合规风险”“全部整改完毕”）。',
      '- 同一指标在正文、汇总表和附注中的统计期间、样本口径或排除项不一致且未作调节说明。',
      '- 空白的复核/结论列被包装成“通过”，或隐藏重大样本例外与未决事项。',
      '',
      '## 拆台审查清单（Red-Team Checklist）',
      '- [ ] 报告中的每个定量结论与“达标/关闭”声明是否均能回溯至具体原始凭证或系统导出口径？',
      '- [ ] 统计期间、样本总量、抽样规则与剔除项是否在全文前后保持严格一致？',
      '- [ ] 所有例外项、数据缺失、证据缺口与客户未签章项是否均已如实披露并标明等级？',
      '- [ ] 措辞是否彻底清除了无依据的绝对化保证、主观臆断与情绪化修饰？',
      '',
      '## 实战观察记录（Field Observations）',
      '- 对证据缺口如实披露“范围受限及待补凭证清单”，是保护委托方与交付方共同免责的最专业做法。',
    ].join('\n'),
  }),
])

/**
 * Idempotently seeds all 6 v1 platform persona cards into `persona_profiles` and `persona_versions`
 * in 2 batched queries (1 query on subsequent boots when already seeded).
 * Uses `ON CONFLICT DO NOTHING` so existing profiles and operator v2+ upgrades are NEVER clobbered.
 */
export async function seedPlatformPersonasWithQueryable(
  queryable: Pool | PoolClient,
  cards: readonly PlatformPersonaSeedCard[] = PLATFORM_PERSONA_SEED_CARDS,
): Promise<{ insertedCount: number }> {
  if (cards.length === 0) return { insertedCount: 0 }

  const profileClauses: string[] = []
  const profileParams: unknown[] = []
  const cardById = new Map<string, PlatformPersonaSeedCard>()

  for (let i = 0; i < cards.length; i += 1) {
    const card = cards[i]!
    cardById.set(card.id, card)
    const b = i * 6
    profileClauses.push(
      `($${b + 1}, $${b + 2}, 'platform', NULL, NULL, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}::text[], NULL, NULL, 1, 1, 'active', 'system:seed', date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW()))`,
    )
    profileParams.push(card.id, card.slug, card.vertical, card.displayName, card.summary, [...card.tags])
  }

  const profileRes = await queryable.query(
    `INSERT INTO persona_profiles (
       id, slug, scope, subject, project_id, vertical,
       display_name, summary, tags,
       parent_persona_id, parent_version,
       active_version, latest_version, status, created_by,
       created_at, updated_at
     ) VALUES ${profileClauses.join(', ')}
     ON CONFLICT DO NOTHING
     RETURNING id`,
    profileParams,
  )

  if (profileRes.rows.length === 0) {
    return { insertedCount: 0 }
  }

  const versionClauses: string[] = []
  const versionParams: unknown[] = []
  for (let i = 0; i < profileRes.rows.length; i += 1) {
    const id = String(profileRes.rows[i]!.id)
    const card = cardById.get(id)
    if (!card) continue
    const sha256 = createHash('sha256').update(card.bodyMd, 'utf8').digest('hex')
    const b = versionParams.length
    versionClauses.push(
      `($${b + 1}, $${b + 2}, 1, $${b + 3}, $${b + 4}, 'Initial platform v1 seed card', '{}'::jsonb, FALSE, 'system:seed', date_trunc('milliseconds', NOW()))`,
    )
    versionParams.push(card.versionId, id, card.bodyMd, sha256)
  }

  if (versionClauses.length > 0) {
    await queryable.query(
      `INSERT INTO persona_versions (
         id, persona_id, version, body_md, sha256, change_summary,
         provenance_json, scrub_applied, created_by, created_at
       ) VALUES ${versionClauses.join(', ')}
       ON CONFLICT DO NOTHING`,
      versionParams,
    )
  }

  return { insertedCount: profileRes.rows.length }
}
