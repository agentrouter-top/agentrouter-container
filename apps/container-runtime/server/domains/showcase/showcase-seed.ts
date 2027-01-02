// Built-in Official Curated Showcase Catalog Seeds (sanitized public templates only).
// ZERO private user spaces, chats, credentials, or secrets.
// Playable external preview URLs strictly target isolated external HTTPS sandbox origins.
// Seeds 2, 3, 4 ship genuine interactive zero-trust `deliverables/preview.html` + clean editable source files.
import type { Pool, PoolClient } from 'pg'
import type {
  SandboxArea,
  ShowcaseCategory,
  ShowcasePreviewMode,
} from '@agentrouter-top/container-protocol'
import {
  DATA_OPS_TOOLBOX_PREVIEW_HTML,
  EXECUTIVE_STRATEGY_DECK_PREVIEW_HTML,
  PRODUCT_LAUNCH_HUB_PREVIEW_HTML,
} from './showcase-seed-html.ts'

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
  quickPrompts: readonly string[]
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
      '- **克隆可改**：直接调整兵种攻防与造价源码，或让 AI 扩展双人遭遇战地图与战车工坊',
    ].join('\n'),
    starterPrompt:
      '基于「青铜帝国」RTS 原型继续扩展：帮我新增一个“战车工坊”建筑和轻型战车兵种，先给出与现有青铜步兵/弓箭手的克制关系与数值平衡表，再更新配置与源码。',
    quickPrompts: [
      '新增「战车工坊」建筑和轻型战车兵种，给出克制关系后直接更新代码',
      '调整商朝/罗马/埃及三文明的特色加成与前期经济平衡',
      '新增一张双河道渡口遭遇战地图，并强化 AI 中期兵营推进',
    ],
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
    tagline: '可运行的响应式单页 Web 应用，内置实时套餐计算器、能力对比矩阵与留资表单',
    description:
      '面向 SaaS、AI 工具与独立开发者的可运行产品上线启动包：克隆后即刻在「预览」Tab 体验实时席位/用量定价计算器、年付省额联动、三档能力对比表与留资校验状态机，一键改造为你自己的上线官网。',
    category: 'app',
    tags: ['交互应用', '定价计算器', '可运行预览', '响应式落地页'],
    coverImageUrl: null,
    previewUrl: null,
    previewMode: 'markdown',
    previewMarkdown: [
      '# 互动产品发布页与定价计算器',
      '',
      '## 克隆即可实时交互体验',
      '1. **首屏价值定位 + 动态试算快照**：随参数实时联动推荐最优档位',
      '2. **实时定价计算器**：按月 / 按年（省20%）切换 + 团队席位与月度额度双滑块联动',
      '3. **能力对比矩阵与折叠 FAQ**：三档权益清晰对照，桌面与移动端自适应',
      '4. **留资预约状态机**：邮箱格式校验、预选套餐透传与回执反馈',
    ].join('\n'),
    starterPrompt:
      '基于这个可运行的交互式产品发布页原型，帮我改成面向“AI 播客剪辑与多语种配音工具”的上线官网，更新 `deliverables/preview.html` 与 `data/pricing-tiers.json` 为按分钟计费的实时定价计算器。',
    quickPrompts: [
      '改成面向「AI 播客剪辑工具」的上线官网与按分钟定价计算器',
      '新增亮/暗双主题切换，并把主色系升级为深海蓝渐变风格',
      '在对比表下方补充 3 组客户评价卡片与预约演示回执增强',
    ],
    starterFiles: [
      {
        path: 'preview.html',
        area: 'deliverables',
        mimeType: 'text/html; charset=utf-8',
        summary: '完整可运行的互动产品发布页与实时定价计算器（零信任沙盒直接预览）',
        content: PRODUCT_LAUNCH_HUB_PREVIEW_HTML,
      },
      {
        path: 'README.md',
        area: 'inputs',
        mimeType: 'text/markdown; charset=utf-8',
        summary: '发布页结构总览与定制步骤',
        content: [
          '# 互动产品发布页与定价计算器',
          '',
          '本空间已内置完整可运行的 `deliverables/preview.html` 互动原型与结构化计费数据源，切换到顶部「预览」Tab 即可直接操作体验。',
          '',
          '## 包含文件',
          '- `deliverables/preview.html`：完整单页互动产品发布页 + 实时定价计算器',
          '- `specs/product-architecture.md`：页面模块、响应式断点与交互状态规范',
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
          '- 导航栏：品牌标识 + 核心锚点（定价 / 对比 / 常见问题）+ 预约演示 CTA',
          '- 首屏：6:4 非对称双栏，右侧实时展示当前参数下的最优套餐与年省金额',
          '- 定价计算器：支持「按月 / 按年（8折）」切换 + 团队席位与月度用量双滑块联动',
          '',
          '## 2. 状态覆盖要求',
          '- 套餐推荐高亮（自动标注当前用量下最具性价比的档位）',
          '- 邮箱格式校验错误态与成功回执完整呈现',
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
    tagline: '可运行的 CSV 自动清洗、口径校验、环比异常检测与交互式周报汇总效率工具',
    description:
      '开箱即用的运营与业务数据分析工具：克隆后立即在「预览」Tab 粘贴或编辑 CSV，实时体验去重清洗、负值拦截、异常跌幅阈值调节、分渠道对比与一键周报摘要生成。',
    category: 'tool',
    tags: ['效率工具', '数据清洗', 'KPI 看板', '可运行预览'],
    coverImageUrl: null,
    previewUrl: null,
    previewMode: 'markdown',
    previewMarkdown: [
      '# 多维数据清洗与指标看板工具',
      '',
      '## 克隆即可实时运行',
      '1. **口径校验与脏行清洗**：一键注入重复行/负值行，实时验证去重与异常清洗日志',
      '2. **可调阈值异常告警**：自由调节环比下跌告警阈值（默认 `15%`），即时高亮异常渠道',
      '3. **多维汇总与周报输出**：分渠道筛选、KPI 汇总卡片与 Markdown 管理层摘要自动生成',
    ].join('\n'),
    starterPrompt:
      '使用这套可运行的指标工具，帮我升级 `deliverables/preview.html`：新增渠道 ROI 投入产出比计算列，并支持把清洗后的干净 CSV 与周报摘要分别一键复制导出。',
    quickPrompts: [
      '分析样例渠道 CSV，标出转化下滑超 15% 的异常渠道并给出排查建议',
      '在看板中新增留存漏斗视图与渠道 ROI 投入产出模拟器',
      '增加一键导出清洗后 CSV 文本和周报 Markdown 摘要功能',
    ],
    starterFiles: [
      {
        path: 'preview.html',
        area: 'deliverables',
        mimeType: 'text/html; charset=utf-8',
        summary: '完整可运行的 CSV 清洗、KPI 计算与异常监测交互看板',
        content: DATA_OPS_TOOLBOX_PREVIEW_HTML,
      },
      {
        path: 'README.md',
        area: 'inputs',
        mimeType: 'text/markdown; charset=utf-8',
        summary: '数据处理流程与指标口径说明',
        content: [
          '# 多维数据清洗与指标看板工具',
          '',
          '本空间已内置完整可运行的 `deliverables/preview.html` CSV 清洗与 KPI 分析工具，以及标准指标口径配置与样例数据。',
          '',
          '## 包含文件',
          '- `deliverables/preview.html`：零依赖交互式 CSV 清洗与 KPI 异常看板',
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
    tagline: '可交互演示的多页高管汇报 Deck，内置 KPI 复盘、2×2 竞争矩阵与预算 ROI 模拟器',
    description:
      '基于金字塔原理打造的可交互高管汇报 Deck：克隆后即刻在「预览」Tab 翻页演示 6 页结论先行汇报（含演讲备注、可点选 2×2 竞品矩阵、实时预算 ROI 模拟器与拍板确认清单），并分离数据源便于一键改写。',
    category: 'deck',
    tags: ['方案汇报', '战略复盘', '可运行演示', '高管 Deck'],
    coverImageUrl: null,
    previewUrl: null,
    previewMode: 'markdown',
    previewMarkdown: [
      '# 季度经营复盘与战略汇报 Deck',
      '',
      '## 6 页可交互高管叙事演示',
      '- **P01 执行摘要**：一句话行动标题 + 3 枚北极星 KPI 大字卡片 + 本季核心结论',
      '- **P02 目标达成红绿灯**：4 项关键指标 Target vs Actual 达成进度可视化',
      '- **P03 增长引擎归因**：自然口碑 / 作品分享 / 社区 / 付费渠道贡献与留存拆解',
      '- **P04 交互式 2×2 竞争矩阵**：点击任意竞品节点切换差异化壁垒解读',
      '- **P05 预算与 ROI 实时模拟器**：现场拖动三战役预算滑块联动计算增量 ARR',
      '- **P06 90 天行动与拍板清单**：支持现场勾选决策确认与展开演讲备注',
    ].join('\n'),
    starterPrompt:
      '基于这套可交互高管汇报 Deck，帮我改写为“Q2 增长与新产品出海方案”，同步更新 `deliverables/preview.html` 与 `data/quarter-kpis.json`，并补充海外首站投入产出测算。',
    quickPrompts: [
      '把整套 6 页 Deck 改写为「Q2 出海增长战略」汇报并更新预算 ROI 模型',
      '新增第 7 页风险应对矩阵与分月度里程碑甘特视图',
      '强化执行摘要页 KPI 卡片，并生成 5 分钟高管口播逐字稿',
    ],
    starterFiles: [
      {
        path: 'preview.html',
        area: 'deliverables',
        mimeType: 'text/html; charset=utf-8',
        summary: '6 页可交互高管战略汇报演示 Deck（含演讲备注与预算模拟器）',
        content: EXECUTIVE_STRATEGY_DECK_PREVIEW_HTML,
      },
      {
        path: 'README.md',
        area: 'inputs',
        mimeType: 'text/markdown; charset=utf-8',
        summary: '汇报模板说明与数据驱动编写方式',
        content: [
          '# 季度经营复盘与战略汇报 Deck',
          '',
          '本空间包含可直接交互翻页的 `deliverables/preview.html` 6 页高管汇报 Deck，并将核心 KPI 数据源与大纲分离管理。',
          '',
          '## 包含文件',
          '- `deliverables/preview.html`：6 页可交互高管汇报演示（支持键盘 ←/→ 翻页、演讲备注与 ROI 模拟）',
          '- `outline/executive-deck.md`：结论先行汇报骨架与每页图表布局指引',
          '- `data/quarter-kpis.json`：季度经营核心指标、目标达成率与投入预算样例',
          '',
        ].join('\n'),
      },
      {
        path: 'outline/executive-deck.md',
        area: 'inputs',
        mimeType: 'text/markdown; charset=utf-8',
        summary: '结论先行汇报骨架与版式指引',
        content: [
          '# 季度经营复盘与战略汇报大纲（6 页核心版）',
          '',
          '## Slide 1 · 执行摘要（Executive Summary）',
          '- **行动标题**：核心收入环比增长 24%，自助转化成为第一增长引擎，下季聚焦海外验证与留存提效',
          '- **版式建议**：顶部 3 枚 KPI 大字卡片 + 下方 3 条关键决策结论',
          '',
          '## Slide 2 · 季度核心目标达成总览',
          '- **行动标题**：4 项北极星指标中 3 项超额达成，付费转化率成为下季度首要突破口',
          '',
          '## Slide 3 · 增长驱动拆解与瓶颈定位',
          '- **行动标题**：自然口碑与产品内分享贡献 68% 新增，付费投放需收窄高价值细分受众',
          '',
          '## Slide 4 · 竞争格局 2×2 能力矩阵',
          '- **行动标题**：以“可运行交付 + 一键克隆”占据右上角高地',
          '',
          '## Slide 5 · 下季度三大战略战役与预算模拟',
          '- **行动标题**：产品研发 ¥180万 + 作品增长 ¥95万 + 海外试点 ¥65万',
          '',
          '## Slide 6 · 90 天行动路线图与需拍板事项',
          '- **行动标题**：明确预算上限、关键里程碑与 4 周阶段性止损阈值',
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

export const OFFICIAL_SHOWCASE_SLUGS: ReadonlySet<string> = new Set(
  OFFICIAL_SHOWCASE_SEEDS.map((s) => s.slug),
)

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
    const b = i * 16
    valuesClauses.push(
      `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}::jsonb, $${b + 7}, $${b + 8}, $${b + 9}, $${b + 10}, $${b + 11}, $${b + 12}::jsonb, $${b + 13}::jsonb, $${b + 14}, $${b + 15}, $${b + 16}, TRUE, 0, NOW(), NOW())`,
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
      JSON.stringify(item.quickPrompts),
      item.authorLabel,
      item.featured,
      item.sortOrder,
    )
  }

  await queryable.query(
    `INSERT INTO showcase_items (
       slug, title, tagline, description, category, tags_json,
       cover_image_url, preview_url, preview_mode, preview_markdown,
       starter_prompt, starter_files_json, quick_prompts_json, author_label, featured, sort_order,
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
       quick_prompts_json = EXCLUDED.quick_prompts_json,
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
         OR showcase_items.quick_prompts_json IS DISTINCT FROM EXCLUDED.quick_prompts_json
         OR showcase_items.author_label IS DISTINCT FROM EXCLUDED.author_label
         OR showcase_items.featured IS DISTINCT FROM EXCLUDED.featured
         OR showcase_items.sort_order IS DISTINCT FROM EXCLUDED.sort_order
       )`,
    params,
  )
}
