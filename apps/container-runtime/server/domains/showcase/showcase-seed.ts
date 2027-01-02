// Built-in Official Curated Showcase Catalog Seeds (sanitized public templates only).
// ZERO private user spaces, chats, credentials, or secrets.
// Playable external preview URLs strictly target isolated external HTTPS sandbox origins.
import type { Pool, PoolClient } from 'pg'
import type {
  SandboxArea,
  ShowcaseCategory,
  ShowcasePreviewMode,
} from '@agentrouter-top/container-protocol'

export interface ShowcaseSeedStarterFile {
  path: string
  area: SandboxArea
  mimeType: string
  summary: string
  content: string
}

export interface ShowcaseSeedItem {
  slug: string
  title: string
  tagline: string
  description: string
  category: ShowcaseCategory
  tags: readonly string[]
  coverImageUrl: string | null
  previewUrl: string | null
  previewMode: ShowcasePreviewMode
  previewMarkdown: string | null
  starterPrompt: string
  starterFiles: readonly ShowcaseSeedStarterFile[]
  authorLabel: string
  featured: boolean
  sortOrder: number
  updatedAt: string
}

export const OFFICIAL_SHOWCASE_SEEDS: readonly ShowcaseSeedItem[] = [
  {
    slug: 'bronze-empire-rts',
    title: '青铜帝国 · 实时策略小游戏',
    tagline: '纯前端 Canvas 即时战略原型，采集资源、建造兵营、指挥青铜军团实时对战',
    description:
      '基于经典古代 RTS 玩法打造的浏览器即时战略原型：支持框选编队、村民采集木材/青铜矿、建造城镇中心与兵营、时代演进及 AI 对抗。克隆到你的空间即可直接调整兵种数值、地图地形或扩展新建筑与科技树。',
    category: 'game',
    tags: ['Canvas RTS', '实时策略', '即点即玩', '数值可调'],
    coverImageUrl: null,
    previewUrl: 'https://dev-app-ad-aoe.agentrouter.art/',
    previewMode: 'iframe_sandbox',
    previewMarkdown: [
      '# 青铜帝国 · 实时策略小游戏 (Bronze Empire RTS)',
      '',
      '- **在线试玩地址**：独立沙盒预览环境，支持鼠标左键框选与右键移动/攻击/采集',
      '- **核心循环**：采集资源（木材 / 粮食 / 青铜）→ 建造兵营与靶场 → 训练军团 → 时代升级与攻城推进',
      '- **克隆可改**：直接调整 `config/units-and-tech.json` 的兵种攻防与造价，或让 AI 扩展双人遭遇战地图与战车工坊',
    ].join('\n'),
    starterPrompt:
      '基于「青铜帝国」RTS 原型继续扩展：帮我新增一个“战车工坊”建筑和轻型战车兵种，先给出与现有青铜步兵/弓箭手的克制关系与数值平衡表，再更新配置与设计文档。',
    starterFiles: [
      {
        path: 'README.md',
        area: 'inputs',
        mimeType: 'text/markdown; charset=utf-8',
        summary: '项目说明、玩法循环与 Remix 扩展入口',
        content: [
          '# 青铜帝国 · 实时策略小游戏 (Starter Workspace)',
          '',
          '本空间由官方精选作品 **青铜帝国 (Bronze Empire RTS)** 克隆生成，包含玩法设计说明与结构化兵种/科技数值表。',
          '',
          '## 空间文件结构',
          '- `design/game-mechanics.md`：核心 RTS 玩法循环、操作映射与 AI 状态机设计',
          '- `config/units-and-tech.json`：兵种属性、资源造价、科技时代与建筑解锁表',
          '',
          '## 推荐扩展方向',
          '1. 新增建筑与兵种（如战车工坊、攻城槌、祭司）并保持三资源平衡',
          '2. 设计多地形遭遇战地图（河谷渡口、双矿高地、围城防守）',
          '3. 升级 AI 行为树（前期快攻、中期经济运营、残血撤退）',
          '',
        ].join('\n'),
      },
      {
        path: 'design/game-mechanics.md',
        area: 'inputs',
        mimeType: 'text/markdown; charset=utf-8',
        summary: '核心玩法循环、框选控制与资源经济设计',
        content: [
          '# 核心玩法与系统架构',
          '',
          '## 1. 三资源经济闭环',
          '- **粮食 (Food)**：驱动村民与近战兵种持续产出',
          '- **木材 (Wood)**：建造民居、兵营、靶场与箭塔',
          '- **青铜 (Bronze)**：解锁精锐重步兵、时代升级与高阶科技',
          '',
          '## 2. 战斗克制关系',
          '- 长矛兵克制骑乘/战车单位，惧怕远程弓箭手集中火力',
          '- 弓箭手具备射程优势，但近身护甲薄弱，需要步兵前排掩护',
          '- 剑士综合属性均衡，适合中后期正面推进与拆毁建筑',
          '',
          '## 3. 时代演进节奏',
          '- **石器开局 (0–3 分钟)**：双线采集与侦察',
          '- **青铜时代 (3–8 分钟)**：兵营成型、争夺地图中立青铜矿',
          '- **铁器决战 (8 分钟+)**：高阶兵种配合攻城器械推平敌方主基地',
          '',
        ].join('\n'),
      },
      {
        path: 'config/units-and-tech.json',
        area: 'inputs',
        mimeType: 'application/json; charset=utf-8',
        summary: '兵种属性、资源造价与时代升级数值表',
        content: `${JSON.stringify(
          {
            version: '1.0.0',
            resources: ['food', 'wood', 'bronze'],
            ages: [
              { id: 'stone_age', label: '石器时代', cost: { food: 0, wood: 0, bronze: 0 } },
              { id: 'bronze_age', label: '青铜时代', cost: { food: 400, wood: 150, bronze: 100 } },
              { id: 'iron_age', label: '铁器时代', cost: { food: 800, wood: 300, bronze: 350 } },
            ],
            units: [
              {
                id: 'villager',
                label: '村民',
                hp: 40,
                attack: 4,
                armor: 0,
                speed: 1.1,
                cost: { food: 50, wood: 0, bronze: 0 },
                trainSeconds: 18,
              },
              {
                id: 'bronze_spearman',
                label: '青铜矛兵',
                hp: 85,
                attack: 10,
                armor: 2,
                speed: 1.05,
                cost: { food: 55, wood: 25, bronze: 15 },
                trainSeconds: 20,
              },
              {
                id: 'composite_archer',
                label: '复合弓手',
                hp: 55,
                attack: 11,
                armor: 1,
                range: 5,
                speed: 1.0,
                cost: { food: 35, wood: 45, bronze: 20 },
                trainSeconds: 22,
              },
              {
                id: 'hoplite_swordsman',
                label: '重装剑士',
                hp: 120,
                attack: 14,
                armor: 4,
                speed: 0.95,
                cost: { food: 65, wood: 0, bronze: 45 },
                trainSeconds: 26,
              },
            ],
          },
          null,
          2,
        )}\n`,
      },
    ],
    authorLabel: '官方精选',
    featured: true,
    sortOrder: 10,
    updatedAt: '2027-01-02T00:00:00.000Z',
  },
  {
    slug: 'interactive-product-launch-hub',
    title: '互动产品发布页与定价计算器',
    tagline: '响应式单页 Web 应用模板，内置实时套餐计算器、功能对比与留资表单',
    description:
      '面向 SaaS、AI 工具与独立开发者的产品上线启动包：涵盖首屏价值主张、交互式按量/席位定价计算器、竞品能力对比表与移动端适配规范。克隆后可一键替换为你自己的产品定位与计费公式。',
    category: 'app',
    tags: ['交互应用', '定价计算器', '响应式落地页'],
    coverImageUrl: null,
    previewUrl: null,
    previewMode: 'markdown',
    previewMarkdown: [
      '# 互动产品发布页与定价计算器',
      '',
      '## 核心页面模块',
      '1. **首屏 Hero 区**：一句话价值定位 + 主/次 CTA 按钮 + 动态产品演示槽位',
      '2. **实时定价计算器**：滑块切换团队人数与月度调用量，即时算出最优套餐与年付节省比例',
      '3. **能力对比矩阵**：清晰呈现 Free / Pro / Team 三档核心权益差异',
      '4. **常见问题与预约演示**：折叠 FAQ + 极简联系表单',
      '',
      '## 适用场景',
      '- AI 工具上线官网、内测预约页、SaaS 套餐对比与自助报价器',
    ].join('\n'),
    starterPrompt:
      '基于这个交互式产品发布页原型，帮我改成面向“AI 播客剪辑与多语种配音工具”的上线官网，包含按分钟计费的实时定价计算器和亮/暗双主题设计规范。',
    starterFiles: [
      {
        path: 'README.md',
        area: 'inputs',
        mimeType: 'text/markdown; charset=utf-8',
        summary: '发布页结构总览与定制步骤',
        content: [
          '# 互动产品发布页与定价计算器',
          '',
          '本空间包含产品发布页信息架构与结构化套餐计费配置，可直接让 AI 调整文案、视觉风格并输出可运行前端原型。',
          '',
          '## 包含文件',
          '- `specs/product-architecture.md`：页面模块、响应式断点与交互状态说明',
          '- `data/pricing-tiers.json`：套餐档位、按量单价与年付折扣配置',
          '',
        ].join('\n'),
      },
      {
        path: 'specs/product-architecture.md',
        area: 'inputs',
        mimeType: 'text/markdown; charset=utf-8',
        summary: '页面信息架构、交互计算逻辑与响应式断点',
        content: [
          '# 产品发布页信息架构',
          '',
          '## 1. 桌面端 (1440px) 与移动端 (390px) 布局',
          '- 导航栏：品牌标识 + 核心锚点（特性 / 定价 / 常见问题）+ 登录与立即试用 CTA',
          '- 首屏：单列聚焦或 6:4 非对称双栏，确保首屏 3 秒内看懂产品价值',
          '- 定价计算器：支持「按月 / 按年（8折）」切换 + 团队席位与月度用量双滑块联动',
          '',
          '## 2. 状态覆盖要求',
          '- 套餐推荐高亮（自动标注当前用量下最具性价比的档位）',
          '- 表单提交中 / 成功回执 / 邮箱格式校验错误态完整呈现',
          '',
        ].join('\n'),
      },
      {
        path: 'data/pricing-tiers.json',
        area: 'inputs',
        mimeType: 'application/json; charset=utf-8',
        summary: '三档套餐与实时计费公式参数',
        content: `${JSON.stringify(
          {
            currency: 'CNY',
            annualDiscountPct: 20,
            tiers: [
              {
                id: 'starter',
                name: '个人体验版',
                monthlyBaseYuan: 0,
                includedUnits: 60,
                overageYuanPerUnit: 0,
                highlights: ['每月 60 单位免费额度', '标准导出格式', '个人空间云端同步'],
              },
              {
                id: 'pro',
                name: '专业创作者版',
                monthlyBaseYuan: 99,
                includedUnits: 600,
                overageYuanPerUnit: 0.15,
                recommended: true,
                highlights: ['每月 600 单位额度', '高速优先处理通道', '品牌样式与模板复用'],
              },
              {
                id: 'team',
                name: '团队协作版',
                monthlyBaseYuan: 299,
                includedUnits: 2500,
                overageYuanPerUnit: 0.12,
                highlights: ['多人共享额度池', '成员限额与角色权限', '专属 SLA 与审计日志'],
              },
            ],
          },
          null,
          2,
        )}\n`,
      },
    ],
    authorLabel: '官方精选',
    featured: true,
    sortOrder: 20,
    updatedAt: '2027-01-02T00:00:00.000Z',
  },
  {
    slug: 'data-ops-toolbox',
    title: '多维数据清洗与指标看板工具',
    tagline: 'CSV/Excel 自动清洗、口径校验、异常检测与交互式周报汇总效率工具',
    description:
      '开箱即用的运营与业务数据分析工具模板：内置指标口径定义 Schema、样例渠道转化 CSV 与异常波动排查规则。上传你的原始数据表即可自动完成去重清洗、留存对比与管理层摘要输出。',
    category: 'tool',
    tags: ['效率工具', '数据清洗', 'KPI 看板', 'CSV/Excel'],
    coverImageUrl: null,
    previewUrl: null,
    previewMode: 'markdown',
    previewMarkdown: [
      '# 多维数据清洗与指标看板工具',
      '',
      '## 内置能力流程',
      '1. **口径校验**：检查日期格式、负值/空值字段、渠道命名归一化与重复主键',
      '2. **异常波动告警**：自动标记转化率或次日留存环比下跌超过 `15%` 的渠道与日期',
      '3. **多维汇总输出**：一键生成分渠道 ROI 汇总表、趋势结论与可执行优化建议',
      '',
      '## 样例指标字段',
      '`date`, `channel`, `visits`, `signups`, `paid_orders`, `revenue_cny`, `d7_retained`',
    ].join('\n'),
    starterPrompt:
      '使用这套指标工具模板，帮我分析空间里的样例渠道转化 CSV：清洗异常行、计算各渠道注册转化率/客单价/7日留存，并标出最需要优先排查的波动渠道与优化建议。',
    starterFiles: [
      {
        path: 'README.md',
        area: 'inputs',
        mimeType: 'text/markdown; charset=utf-8',
        summary: '数据处理流程与指标口径说明',
        content: [
          '# 多维数据清洗与指标看板工具',
          '',
          '本空间预置了一套结构化渠道指标口径与样例数据，支持直接替换为你的 CSV / Excel 文件进行自动化清洗与复盘。',
          '',
          '## 包含文件',
          '- `config/metrics-schema.json`：指标公式、字段类型校验与异常阈值规则',
          '- `samples/weekly-kpi-sample.csv`：一周多渠道转化与留存样例数据',
          '',
        ].join('\n'),
      },
      {
        path: 'config/metrics-schema.json',
        area: 'inputs',
        mimeType: 'application/json; charset=utf-8',
        summary: '字段校验规则、指标公式与异常预警阈值',
        content: `${JSON.stringify(
          {
            schemaVersion: '1.0',
            requiredColumns: [
              'date',
              'channel',
              'visits',
              'signups',
              'paid_orders',
              'revenue_cny',
              'd7_retained',
            ],
            derivedMetrics: [
              { id: 'signup_rate', formula: 'signups / visits', format: 'percent' },
              { id: 'pay_conversion', formula: 'paid_orders / signups', format: 'percent' },
              { id: 'aov_cny', formula: 'revenue_cny / paid_orders', format: 'currency_cny' },
              { id: 'd7_retention_rate', formula: 'd7_retained / signups', format: 'percent' },
            ],
            anomalyRules: {
              maxNegativeValue: false,
              wowDropWarnPct: 15,
              minDailyVisitsForAlert: 100,
            },
          },
          null,
          2,
        )}\n`,
      },
      {
        path: 'samples/weekly-kpi-sample.csv',
        area: 'inputs',
        mimeType: 'text/csv; charset=utf-8',
        summary: '样例多渠道获客与 7 日留存数据表',
        content: [
          'date,channel,visits,signups,paid_orders,revenue_cny,d7_retained',
          '2026-12-21,organic_search,1840,230,38,11362,108',
          '2026-12-21,community_referral,920,165,34,10166,94',
          '2026-12-21,paid_social,2450,196,19,5681,51',
          '2026-12-22,organic_search,1910,242,41,12259,115',
          '2026-12-22,community_referral,980,178,37,11063,102',
          '2026-12-22,paid_social,2600,156,12,3588,31',
          '2026-12-23,organic_search,2020,258,44,13156,123',
          '2026-12-23,community_referral,1040,192,41,12259,112',
          '2026-12-23,paid_social,2710,141,10,2990,26',
          '',
        ].join('\n'),
      },
    ],
    authorLabel: '官方精选',
    featured: false,
    sortOrder: 30,
    updatedAt: '2027-01-02T00:00:00.000Z',
  },
  {
    slug: 'executive-strategy-deck',
    title: '季度经营复盘与战略汇报 Deck',
    tagline: '结构化高管汇报框架，含核心 KPI 拆解、竞争格局矩阵、路线图与行动清单',
    description:
      '基于金字塔原理打造的高管汇报与季度复盘模板：分离核心经营指标 JSON 与 10 页结论先行大纲，确保汇报摘要、图表数据与行动路线图全口径一致，适合董事会汇报、季度 OKR 复盘与新业务立项。',
    category: 'deck',
    tags: ['方案汇报', '战略复盘', '金字塔结构', '高管 Deck'],
    coverImageUrl: null,
    previewUrl: null,
    previewMode: 'markdown',
    previewMarkdown: [
      '# 季度经营复盘与战略汇报 Deck',
      '',
      '## 10 页标准高管叙事骨架',
      '- **P01 执行摘要**：一句话核心结论 + 3 个最关键经营指标 + 本季最大胜负手',
      '- **P02 目标达成复盘**：收入 / 活跃用户 / 留存 / 利润率红绿灯总览',
      '- **P03–P04 增长引擎与瓶颈归因**：按产品线与渠道拆解增量来源与损耗环节',
      '- **P05 竞争格局与差异化壁垒**：2×2 能力矩阵与用户核心选择理由',
      '- **P06–P08 下季度三大战略战役**：目标、关键里程碑、资源投入与 ROI 测算',
      '- **P09 风险预案与决策需求**：需要管理层拍板的 3 个资源/优先级取舍',
      '- **P10 90 天行动路线图**：负责人、时间节点与周度检验口径',
    ].join('\n'),
    starterPrompt:
      '基于这份高管汇报框架，帮我把重点改写为“Q2 增长与新产品出海方案”，控制在 10 页以内，并在第 6 页补上一份投入产出测算表与风险应对矩阵。',
    starterFiles: [
      {
        path: 'README.md',
        area: 'inputs',
        mimeType: 'text/markdown; charset=utf-8',
        summary: '汇报模板说明与数据驱动编写方式',
        content: [
          '# 季度经营复盘与战略汇报 Deck',
          '',
          '本空间将 **核心经营指标数据源** 与 **汇报页面大纲** 分离管理，修改任何一项 KPI 或目标口径后均可让 AI 自动联动更新整套汇报文案与表格。',
          '',
          '## 包含文件',
          '- `outline/executive-deck.md`：10 页结论先行汇报骨架与每页图表布局建议',
          '- `data/quarter-kpis.json`：季度经营核心指标、目标达成率与投入预算样例',
          '',
        ].join('\n'),
      },
      {
        path: 'outline/executive-deck.md',
        area: 'inputs',
        mimeType: 'text/markdown; charset=utf-8',
        summary: '10 页结论先行汇报骨架与版式指引',
        content: [
          '# 季度经营复盘与战略汇报大纲（10 页）',
          '',
          '## Slide 1 · 执行摘要（Executive Summary）',
          '- **行动标题**：核心收入环比增长 24%，自助转化成为第一增长引擎，Q2 聚焦海外扩张与留存提效',
          '- **版式建议**：顶部 3 枚 KPI 大字卡片 + 下方 3 条关键决策建议',
          '',
          '## Slide 2 · 季度核心目标达成总览',
          '- **行动标题**：4 项北极星指标中 3 项超额达成，付费转化率成为下季度首要突破口',
          '- **版式建议**：目标 vs 实际达成率对照表（附红/黄/绿状态徽章）',
          '',
          '## Slide 3 · 增长驱动拆解与瓶颈定位',
          '- **行动标题**：自然口碑与产品内分享贡献 68% 新增，付费投放需收窄高价值细分受众',
          '',
          '## Slide 4 · 下季度三大核心战役与资源投入',
          '- **行动标题**：以“产品体验升级 + 自助增长漏斗 + 海外首站验证”构筑 Q2 增量闭环',
          '',
          '## Slide 5 · 风险清单与需拍板事项',
          '- **行动标题**：明确预算上限、关键岗位补齐节奏与 4 周阶段性止损阈值',
          '',
        ].join('\n'),
      },
      {
        path: 'data/quarter-kpis.json',
        area: 'inputs',
        mimeType: 'application/json; charset=utf-8',
        summary: '季度核心 KPI 与预算投入样例数据源',
        content: `${JSON.stringify(
          {
            quarter: '2026-Q4',
            currency: 'CNY',
            metrics: [
              { id: 'arr_wan', label: '年度经常性收入 (万元)', target: 1200, actual: 1340, qoqGrowthPct: 24 },
              { id: 'mau', label: '月活跃用户', target: 45000, actual: 48200, qoqGrowthPct: 19 },
              { id: 'net_retention_pct', label: '净收入留存率 (%)', target: 112, actual: 116, qoqGrowthPct: 4 },
              { id: 'paid_conv_pct', label: '自助付费转化率 (%)', target: 6.5, actual: 5.8, qoqGrowthPct: -0.4 },
            ],
            nextQuarterBudgetWan: {
              productAndEngineering: 180,
              growthAndCommunity: 95,
              internationalPilot: 65,
            },
          },
          null,
          2,
        )}\n`,
      },
    ],
    authorLabel: '官方精选',
    featured: false,
    sortOrder: 40,
    updatedAt: '2027-01-02T00:00:00.000Z',
  },
]

/**
 * Idempotently upsert the curated official showcase catalog into `showcase_items`.
 * Preserves live `fork_count` and any operator `published = FALSE` overrides.
 * Dual-compatible with PostgreSQL 15+ and PGlite.
 */
export async function seedOfficialShowcaseItemsWithQueryable(
  queryable: Pool | PoolClient,
  seeds: readonly ShowcaseSeedItem[] = OFFICIAL_SHOWCASE_SEEDS,
): Promise<void> {
  if (seeds.length === 0) return

  const valuesClauses: string[] = []
  const params: unknown[] = []
  for (let i = 0; i < seeds.length; i += 1) {
    const item = seeds[i]!
    const b = i * 15
    valuesClauses.push(
      `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}::jsonb, $${b + 7}, $${b + 8}, $${b + 9}, $${b + 10}, $${b + 11}, $${b + 12}::jsonb, $${b + 13}, $${b + 14}, $${b + 15}, TRUE, 0, NOW(), NOW())`,
    )
    params.push(
      item.slug,
      item.title,
      item.tagline,
      item.description,
      item.category,
      JSON.stringify(item.tags),
      item.coverImageUrl,
      item.previewUrl,
      item.previewMode,
      item.previewMarkdown,
      item.starterPrompt,
      JSON.stringify(item.starterFiles),
      item.authorLabel,
      item.featured,
      item.sortOrder,
    )
  }

  await queryable.query(
    `INSERT INTO showcase_items (
       slug, title, tagline, description, category, tags_json,
       cover_image_url, preview_url, preview_mode, preview_markdown,
       starter_prompt, starter_files_json, author_label, featured, sort_order,
       published, fork_count, created_at, updated_at
     ) VALUES ${valuesClauses.join(', ')}
     ON CONFLICT (slug) DO UPDATE SET
       title = EXCLUDED.title,
       tagline = EXCLUDED.tagline,
       description = EXCLUDED.description,
       category = EXCLUDED.category,
       tags_json = EXCLUDED.tags_json,
       cover_image_url = EXCLUDED.cover_image_url,
       preview_url = EXCLUDED.preview_url,
       preview_mode = EXCLUDED.preview_mode,
       preview_markdown = EXCLUDED.preview_markdown,
       starter_prompt = EXCLUDED.starter_prompt,
       starter_files_json = EXCLUDED.starter_files_json,
       author_label = EXCLUDED.author_label,
       featured = EXCLUDED.featured,
       sort_order = EXCLUDED.sort_order,
       updated_at = NOW()
     WHERE showcase_items.published = TRUE
       AND (
         showcase_items.title IS DISTINCT FROM EXCLUDED.title
         OR showcase_items.tagline IS DISTINCT FROM EXCLUDED.tagline
         OR showcase_items.description IS DISTINCT FROM EXCLUDED.description
         OR showcase_items.category IS DISTINCT FROM EXCLUDED.category
         OR showcase_items.tags_json IS DISTINCT FROM EXCLUDED.tags_json
         OR showcase_items.cover_image_url IS DISTINCT FROM EXCLUDED.cover_image_url
         OR showcase_items.preview_url IS DISTINCT FROM EXCLUDED.preview_url
         OR showcase_items.preview_mode IS DISTINCT FROM EXCLUDED.preview_mode
         OR showcase_items.preview_markdown IS DISTINCT FROM EXCLUDED.preview_markdown
         OR showcase_items.starter_prompt IS DISTINCT FROM EXCLUDED.starter_prompt
         OR showcase_items.starter_files_json IS DISTINCT FROM EXCLUDED.starter_files_json
         OR showcase_items.author_label IS DISTINCT FROM EXCLUDED.author_label
         OR showcase_items.featured IS DISTINCT FROM EXCLUDED.featured
         OR showcase_items.sort_order IS DISTINCT FROM EXCLUDED.sort_order
       )`,
    params,
  )
}
