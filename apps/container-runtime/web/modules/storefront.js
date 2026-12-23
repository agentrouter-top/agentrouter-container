const CASES = [
  {
    id: 'case-smart-park',
    title: '智慧园区千万级运维技术标',
    category: '政企技术标',
    categoryKey: 'gov',
    cover: '/assets/covers/hush-05.webp',
    ratio: 'ratio-4-5',
    column: 0,
    stats: {
      agents: '8 位专业 Agent 协同',
      caught: '质检拦截 14 处偏离风险',
      cycle: '5.2 小时交付初稿',
      volume: '236 页 · 10.8 万字'
    },
    outline: [
      '项目理解与现状诊断（第 1–28 页）',
      '园区运维总体架构（第 29–67 页）',
      '设施巡检与故障响应机制（第 68–121 页）',
      '人员组织、驻场服务与 SLA（第 122–183 页）',
      '安全管理、应急预案及服务承诺（第 184–236 页）'
    ],
    excerpt: {
      heading: '驻场运维与故障响应承诺',
      body: '项目配置由 15 名工程师组成的本地驻场团队，覆盖网络、服务器、楼宇自控及安防系统。服务台全年 7×24 小时受理故障，接报后 15 分钟内响应、30 分钟内到场；重大故障由项目经理牵头升级处置，并在工单中记录影响范围、恢复时间及根因。月度报告按设备类别统计 SLA 达成率、重复故障和未闭环事项。'
    },
    trail: [
      { role: '审标拆解员', action: '拆解评分细则', detail: '识别驻场人数、响应时限和巡检频次为关键评分项。' },
      { role: '合规质检', action: '拦截服务承诺偏离', detail: '发现原稿响应时限与招标要求不一致，定位至服务方案第 4.3 节。' },
      { role: '技术主笔', action: '补齐运维矩阵', detail: '重写故障分级、升级路径及月度 SLA 统计口径。' }
    ],
    files: [
      { name: '智慧园区运维技术方案.docx', role: '技术方案正文', size: '3.8 MB' },
      { name: '评分点逐条响应索引.xlsx', role: '评分响应索引', size: '426 KB' },
      { name: 'SLA 与偏离自检报告.pdf', role: '合规复核报告', size: '1.2 MB' }
    ],
    seedPrompt: '请按智慧园区千万级运维技术标的标准，编制一份园区综合运维投标方案。重点覆盖本地驻场团队、7×24 小时服务台、故障分级响应、设施巡检计划、SLA 统计及应急升级机制；逐条映射评分细则并输出偏离自检报告。'
  },
  {
    id: 'case-hospital-xinchuang',
    title: '三甲医院信创平台全套标书',
    category: '医疗与信创',
    categoryKey: 'medical',
    cover: '/assets/covers/hush-04.webp',
    ratio: 'ratio-16-11',
    column: 1,
    stats: {
      agents: '9 位专业 Agent 协同',
      caught: '质检拦截 18 处兼容风险',
      cycle: '6.1 小时交付初稿',
      volume: '284 页 · 12.6 万字'
    },
    outline: [
      '建设背景与临床业务需求（第 1–34 页）',
      '信创基础平台总体设计（第 35–82 页）',
      '核心系统适配与迁移方案（第 83–151 页）',
      '医疗数据安全与连续性保障（第 152–218 页）',
      '实施计划、培训及验收指标（第 219–284 页）'
    ],
    excerpt: {
      heading: '核心临床系统迁移与连续性保障',
      body: '迁移按门诊、住院、医技及运营系统分批实施。每批次先在隔离环境完成接口回归、医嘱流转和历史数据抽检，再由医院信息中心与临床科室共同签署切换清单。生产切换安排在低峰窗口，保留原环境只读回退能力；关键业务中断达到 10 分钟即启动回退评估，迁移后连续观察 72 小时并逐日核对数据完整性。'
    },
    trail: [
      { role: '审标拆解员', action: '梳理信创约束', detail: '将国产 CPU、操作系统、数据库及中间件要求映射到产品清单。' },
      { role: '合规质检', action: '核验适配证据', detail: '标记 18 项缺少版本或兼容证明的软硬件组合。' },
      { role: '技术主笔', action: '完善迁移路径', detail: '补充分批切换、回退门槛和临床业务验证表。' }
    ],
    files: [
      { name: '医院信创平台建设方案.docx', role: '技术方案正文', size: '4.6 MB' },
      { name: '软硬件适配及评分索引.xlsx', role: '适配响应索引', size: '612 KB' },
      { name: '迁移与数据安全复核.pdf', role: '合规复核报告', size: '1.7 MB' }
    ],
    seedPrompt: '请编制三甲医院信创平台建设投标方案，覆盖国产化软硬件适配、临床系统迁移、接口回归、数据安全、业务连续性、回退机制与验收指标。请将每项适配要求关联到可核验的产品版本和证明材料。'
  },
  {
    id: 'case-data-governance',
    title: '政企数据治理咨询方案',
    category: '咨询与治理',
    categoryKey: 'consult',
    cover: '/assets/covers/hush-03.webp',
    ratio: 'ratio-3-4',
    column: 2,
    stats: {
      agents: '6 位专业 Agent 协同',
      caught: '质检拦截 9 处口径冲突',
      cycle: '3.8 小时交付初稿',
      volume: '176 页 · 7.1 万字'
    },
    outline: [
      '治理现状、问题与目标体系（第 1–26 页）',
      '数据目录与元数据管理设计（第 27–61 页）',
      '质量规则、责任体系及流程（第 62–108 页）',
      '共享开放、安全分级与审计（第 109–149 页）',
      '路线图、试点任务与成效评估（第 150–176 页）'
    ],
    excerpt: {
      heading: '数据质量责任与闭环流程',
      body: '质量问题按完整性、准确性、一致性、及时性和唯一性分类登记。数据责任部门在两个工作日内确认责任人与修复期限，平台团队提供影响表和关联任务；涉及跨部门口径冲突的事项提交数据治理委员会裁定。每条问题保留发现规则、源表字段、修复记录及复核结论，月度以问题关闭率和重复发生率衡量治理成效。'
    },
    trail: [
      { role: '审标拆解员', action: '提取咨询成果要求', detail: '归纳现状诊断、制度设计、试点和量化评估四类交付物。' },
      { role: '合规质检', action: '核对方法与边界', detail: '发现目录范围与数据责任部门定义存在口径冲突。' },
      { role: '技术主笔', action: '重整治理路线图', detail: '按制度、平台、试点三条工作流细化季度任务和验收证据。' }
    ],
    files: [
      { name: '数据治理咨询实施方案.docx', role: '咨询方案正文', size: '2.9 MB' },
      { name: '数据目录与质量规则.xlsx', role: '治理规则清单', size: '538 KB' },
      { name: '治理成熟度评估报告.pdf', role: '现状评估报告', size: '984 KB' }
    ],
    seedPrompt: '请为政企客户编制数据治理咨询方案，包含现状诊断、数据目录与元数据、质量规则、责任体系、跨部门争议处理、安全分级、试点路线图和可量化成效指标。成果应能按阶段验收并保留审计证据。'
  },
  {
    id: 'case-auto-factory',
    title: '制造业自动化产线集成标书',
    category: '工程与制造',
    categoryKey: 'industry',
    cover: '/assets/covers/hush-07.webp',
    ratio: 'ratio-4-3',
    column: 2,
    stats: {
      agents: '7 位专业 Agent 协同',
      caught: '质检拦截 12 处接口风险',
      cycle: '4.9 小时交付初稿',
      volume: '221 页 · 9.7 万字'
    },
    outline: [
      '产线现状与节拍目标分析（第 1–24 页）',
      '自动化单元及物流系统设计（第 25–76 页）',
      '控制架构、接口与追溯方案（第 77–132 页）',
      '安装调试、安全与试生产计划（第 133–184 页）',
      '培训、备件及维保服务（第 185–221 页）'
    ],
    excerpt: {
      heading: '产线联调与节拍验收',
      body: '联调按单机、工位、整线三个层级执行。各设备先完成安全回路、急停和防护门验证，再与 MES、WMS 进行工单、物料批次和完工数据联测。连续试生产期间抽取不少于 30 个完整批次，记录节拍、停机原因和一次合格率；未达到目标节拍的工位须提交原因分析及复测记录后方可进入终验。'
    },
    trail: [
      { role: '审标拆解员', action: '拆分设备与验收指标', detail: '关联产能、节拍、安全回路和数据追溯评分要求。' },
      { role: '合规质检', action: '检查接口边界', detail: '发现 MES 与设备侧数据字段缺少责任方和异常处理约定。' },
      { role: '技术主笔', action: '补充联调方案', detail: '增加分层联调步骤、样本批次和节拍复测表。' }
    ],
    files: [
      { name: '自动化产线集成技术标.docx', role: '技术方案正文', size: '3.5 MB' },
      { name: '设备接口及验收矩阵.xlsx', role: '接口验收索引', size: '497 KB' },
      { name: '安全联调检查表.pdf', role: '安全检查报告', size: '1.1 MB' }
    ],
    seedPrompt: '请编制制造业自动化产线集成投标方案，明确设备单元、物流、控制架构、MES/WMS 接口、安全回路、安装调试和节拍验收。按单机、工位、整线分层给出可复核的验收记录与异常闭环流程。'
  },
  {
    id: 'case-microgrid',
    title: '新能源微电网工程投标包',
    category: '工程与制造',
    categoryKey: 'industry',
    cover: '/assets/covers/hush-08.webp',
    ratio: 'ratio-5-4',
    column: 1,
    stats: {
      agents: '8 位专业 Agent 协同',
      caught: '质检拦截 10 处保护配置缺项',
      cycle: '5.6 小时交付初稿',
      volume: '248 页 · 11.2 万字'
    },
    outline: [
      '场址条件与负荷特性分析（第 1–31 页）',
      '光储充系统容量与接入设计（第 32–88 页）',
      '继电保护、能量管理与通信（第 89–151 页）',
      '施工组织、安全及并网调试（第 152–207 页）',
      '运行维护与性能验收（第 208–248 页）'
    ],
    excerpt: {
      heading: '并网调试与保护定值核验',
      body: '并网前按设计院确认的保护定值单逐项核验过流、过压、欠压、频率及防孤岛功能，并留存整定值、试验仪器编号和测试波形。储能系统先完成单体一致性检查与消防联动测试，再开展功率响应和充放电效率验证。调度通信中断时，能量管理系统进入本地安全策略，关键告警仍写入事件记录并在链路恢复后补传。'
    },
    trail: [
      { role: '审标拆解员', action: '提取并网及性能条款', detail: '标注保护配置、储能效率、通信和试运行考核要求。' },
      { role: '合规质检', action: '排查定值遗漏', detail: '发现防孤岛测试记录和调度链路失效策略未形成闭环。' },
      { role: '技术主笔', action: '补齐调试验收表', detail: '按光伏、储能、并网接口分别列出测试条件和证据。' }
    ],
    files: [
      { name: '微电网工程技术投标书.docx', role: '工程方案正文', size: '4.1 MB' },
      { name: '设备参数与保护定值表.xlsx', role: '设备响应索引', size: '681 KB' },
      { name: '并网调试验收方案.pdf', role: '调试验收报告', size: '1.4 MB' }
    ],
    seedPrompt: '请编制新能源微电网工程投标包，覆盖光伏、储能、充电设施容量设计，继电保护、能量管理、通信、施工组织、并网调试和性能验收。逐项列出测试条件、责任单位、记录表和不合格项闭环方式。'
  },
  {
    id: 'case-finance-mlps',
    title: '金融等保三级合规响应方案',
    category: '政企技术标',
    categoryKey: 'gov',
    cover: '/assets/covers/hush-01.webp',
    ratio: 'ratio-4-5',
    column: 1,
    stats: {
      agents: '7 位专业 Agent 协同',
      caught: '质检拦截 16 处证据缺口',
      cycle: '4.7 小时交付初稿',
      volume: '203 页 · 8.8 万字'
    },
    outline: [
      '系统范围与现状风险识别（第 1–25 页）',
      '安全管理制度与组织职责（第 26–63 页）',
      '技术防护与纵深安全架构（第 64–119 页）',
      '测评整改、应急及审计留痕（第 120–171 页）',
      '实施计划、证据清单与验收（第 172–203 页）'
    ],
    excerpt: {
      heading: '测评问题整改与证据闭环',
      body: '每项测评问题建立唯一编号，关联风险等级、影响系统、整改责任人和计划完成日期。涉及访问控制的整改须附策略变更单与复测结果；日志留存问题须提供采集范围、时间同步状态及抽样查询记录。无法在本周期完成的事项提交风险接受审批，并明确补偿控制措施、复核日期和责任部门。'
    },
    trail: [
      { role: '审标拆解员', action: '梳理等级保护条款', detail: '按安全管理、技术控制、审计和应急分类建立响应矩阵。' },
      { role: '合规质检', action: '核查证明材料', detail: '标记访问控制与日志留存响应缺少可验收证据的位置。' },
      { role: '技术主笔', action: '补充整改闭环', detail: '为每类控制补上责任人、复测记录和风险接受流程。' }
    ],
    files: [
      { name: '金融系统等保响应方案.docx', role: '合规方案正文', size: '3.2 MB' },
      { name: '安全控制逐项响应矩阵.xlsx', role: '控制响应索引', size: '574 KB' },
      { name: '测评整改证据清单.pdf', role: '证据复核报告', size: '1.3 MB' }
    ],
    seedPrompt: '请为金融信息系统编制等保三级合规响应方案，覆盖安全管理、身份访问、边界防护、日志审计、应急处置、测评整改和风险接受。每项控制都要说明责任部门、可验收证据和复测方法。'
  },
  {
    id: 'case-compute-hub',
    title: '跨省算力调度中心建设方案',
    category: '政企技术标',
    categoryKey: 'gov',
    cover: '/assets/covers/hush-02.webp',
    ratio: 'ratio-16-11',
    column: 0,
    stats: {
      agents: '10 位专业 Agent 协同',
      caught: '质检拦截 13 处调度边界缺项',
      cycle: '6.4 小时交付初稿',
      volume: '312 页 · 14.3 万字'
    },
    outline: [
      '建设目标与跨域资源现状（第 1–39 页）',
      '算力资源池及统一接入架构（第 40–103 页）',
      '任务编排、计量与调度策略（第 104–181 页）',
      '数据安全、网络互联与灾备（第 182–254 页）',
      '迁移实施、运营体系及验收（第 255–312 页）'
    ],
    excerpt: {
      heading: '跨域任务调度与失败恢复',
      body: '调度请求携带资源类型、算力规模、时限、数据位置和安全等级。平台先校验租户配额及节点健康状态，再依据队列优先级、网络时延和数据移动成本选择资源池。任务失败后保留检查点与失败码；可重试任务按退避策略重新入队，涉及数据一致性的任务须经租户确认后恢复，调度和计量事件全程留痕。'
    },
    trail: [
      { role: '审标拆解员', action: '映射算力指标', detail: '关联资源接入规模、调度时延、计量精度和可用性要求。' },
      { role: '合规质检', action: '检查跨域边界', detail: '发现租户配额、数据等级与任务重试规则缺少关联约束。' },
      { role: '技术主笔', action: '完善调度机制', detail: '增加节点健康检查、失败恢复和计量审计流程。' }
    ],
    files: [
      { name: '算力调度中心建设方案.docx', role: '建设方案正文', size: '5.2 MB' },
      { name: '资源接入与调度指标.xlsx', role: '指标响应索引', size: '744 KB' },
      { name: '安全边界及灾备设计.pdf', role: '安全设计报告', size: '1.9 MB' }
    ],
    seedPrompt: '请编制跨省算力调度中心建设方案，说明多资源池接入、任务编排、租户配额、计量审计、跨域网络、安全分级、灾备和失败恢复。给出调度性能指标、实施阶段及可验证的验收方法。'
  },
  {
    id: 'case-esg-report',
    title: '集团年度 ESG 与合规披露白皮书',
    category: '咨询与治理',
    categoryKey: 'consult',
    cover: '/assets/covers/hush-06.webp',
    ratio: 'ratio-3-4',
    column: 0,
    stats: {
      agents: '6 位专业 Agent 协同',
      caught: '质检拦截 8 处口径与引用风险',
      cycle: '4.1 小时交付初稿',
      volume: '164 页 · 6.8 万字'
    },
    outline: [
      '报告边界、治理结构与编制方法（第 1–22 页）',
      '环境管理、能源与排放数据（第 23–58 页）',
      '员工权益、供应链与社区责任（第 59–98 页）',
      '商业道德、合规及风险管理（第 99–135 页）',
      '指标索引、口径说明与第三方核验（第 136–164 页）'
    ],
    excerpt: {
      heading: '排放数据口径与核验记录',
      body: '温室气体盘查边界覆盖纳入合并报表范围的运营实体，范围一与范围二数据按年度计量记录汇总。各单位须保留电费账单、燃料台账、计量点清单及换算因子来源；缺失数据由责任单位说明估算方法和影响范围，并经集团可持续发展办公室复核。报告披露总量、强度指标及重大口径变化，便于与上年度进行可比分析。'
    },
    trail: [
      { role: '审标拆解员', action: '建立披露指标清单', detail: '按环境、员工、供应链和商业道德主题归并指标来源。' },
      { role: '合规质检', action: '复核口径与引用', detail: '标记排放边界、同比基期及外部标准引用的待核实项。' },
      { role: '技术主笔', action: '补充证据链', detail: '为关键数据添加责任单位、凭证类型和复核状态。' }
    ],
    files: [
      { name: '年度 ESG 披露白皮书.docx', role: '披露报告正文', size: '2.7 MB' },
      { name: 'ESG 指标与数据口径.xlsx', role: '指标数据索引', size: '492 KB' },
      { name: '披露引用及核验记录.pdf', role: '核验记录报告', size: '1.0 MB' }
    ],
    seedPrompt: '请按集团年度 ESG 与合规披露白皮书的标准，编制一份披露报告。明确报告边界、指标口径、数据责任单位、凭证来源及核验流程，覆盖环境、员工、供应链、商业道德和合规治理，并标注待核实数据。'
  }
];

const STAGES = [
  {
    role: '审标拆解员',
    time: '14:02:11',
    tag: '评分拆解',
    text: '第 14 页评分项 4.2 要求明确本地驻场 15 人与 30 分钟响应承诺，原方案未覆盖。',
    status: '评分项 4.2 待补全',
    statusClass: 'is-review',
    sandboxClass: 'state-checking',
    sandboxTitle: '资料核对中',
    sandboxMeta: '解析 186 页招标文件 · 42 项评分细则',
    coverage: 92
  },
  {
    role: '合规质检',
    time: '14:02:29',
    tag: '退回重写',
    tone: 'reject',
    text: '技术方案第 3 章参数偏弱，与招标偏离表第 7 条不一致 — 退回重写。',
    status: '偏离表第 7 条不一致 · 退回重写',
    statusClass: 'is-reject',
    sandboxClass: 'state-flagged',
    sandboxTitle: '发现偏离项',
    sandboxMeta: '合规质检拦截第 3 章偏离风险 · 等待修订',
    coverage: 92
  },
  {
    role: '技术主笔',
    time: '14:03:04',
    tag: '实时修订',
    text: '已收到，正在重写第 3.2 节运维保障矩阵并补齐历史中标业绩索引…',
    status: '技术主笔重写中…',
    statusClass: 'is-writing',
    sandboxClass: 'state-building',
    sandboxTitle: '成稿包整理中',
    sandboxMeta: '同步更新正文、评分索引与业绩附件',
    coverage: 98
  },
  {
    role: '交付统筹',
    time: '14:03:48',
    tag: '复检通过',
    tone: 'verified',
    text: '复检通过（评分覆盖率 100%），已同步生成成稿包 v1.0 至专属文件沙箱。',
    status: '复检通过 · 已锁定',
    statusClass: 'is-verified',
    sandboxClass: 'state-ready',
    sandboxTitle: '成稿包 v1.0 · 3 份文件就绪',
    sandboxMeta: 'SHA-256 verified · 加密独立工作空间',
    coverage: 100
  }
];

const AGENTS = [
  { id: 'analyst', role: '审标拆解员', glyph: '审', activity: ['拆解 42 项细则', '锁定偏离条款', '同步响应矩阵', '完成评分覆盖'] },
  { id: 'qa', role: '合规质检', glyph: '质', activity: ['核对响应证据', '拦截 3 章偏离', '复核修订内容', '逐项验收通过'] },
  { id: 'writer', role: '技术主笔', glyph: '笔', activity: ['梳理原稿章节', '定位退回问题', '重写 3.2 节矩阵', '成稿已锁定'] },
  { id: 'coordinator', role: '交付统筹', glyph: '统', activity: ['建立交付清单', '等待风险修订', '整理附件索引', '同步成稿 v1.0'] }
];

const ROLE_GLYPHS = { 审标拆解员: '审', 合规质检: '质', 技术主笔: '笔', 交付统筹: '统' };

const FILE_NAMES = ['技术方案正文_v1.0.docx', '评分响应索引.xlsx', '合规复核报告.pdf'];
const OLD_TEXT = '原稿摘录：拟采用常规远程巡检与按需派单，故障响应不超过 4 小时。';
const NEW_TEXT = '修订成稿：项目配置本地驻场服务团队 15 人，提供 7×24 小时全时值守；接报后 15 分钟内响应、30 分钟内到场处置，并按 SLA 要求完成故障分级、升级与闭环记录（附历史中标业绩索引 P.184）。';

function setText(root, selector, value) {
  const element = root.querySelector(selector);
  if (element) element.textContent = value;
  return element;
}

function makeElement(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function ensureChild(parent, selector, tag, className) {
  let element = parent.querySelector(selector);
  if (!element) {
    element = makeElement(tag, className);
    parent.append(element);
  }
  return element;
}

function visible(element, show) {
  if (!element) return;
  element.classList.toggle('hidden', !show);
  element.setAttribute('aria-hidden', show ? 'false' : 'true');
}

function normalizeCaseId(value) {
  return String(value ?? '').trim();
}

export function createStorefrontController({
  onStartProject,
  onEnterWorkroom,
  onUseCaseTemplate
} = {}) {
  const doc = document;
  const body = doc.body;
  const storefront = doc.querySelector('#layer-storefront');
  const app = doc.querySelector('#app');
  const stage = doc.querySelector('#hero-teamwork-stage');
  const stageButtons = [...doc.querySelectorAll('#tw-steps [data-stage-step]')];
  const listeners = [];
  let activeStage = 0;
  let timer = null;
  let stagePaused = false;
  let activeCase = null;
  let lastModalFocus = null;
  let destroyed = false;
  let filter = 'all';

  const listen = (element, event, handler, options) => {
    if (!element) return;
    element.addEventListener(event, handler, options);
    listeners.push(() => element.removeEventListener(event, handler, options));
  };

  const bindClick = (selector, callback) => {
    for (const element of doc.querySelectorAll(selector)) {
      listen(element, 'click', event => {
        if (element.matches('a[href^="#"]')) event.preventDefault();
        callback(event);
      });
    }
  };

  function stopTimer() {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function scheduleNext() {
    stopTimer();
    if (destroyed || stagePaused) return;
    timer = setTimeout(() => {
      renderStage((activeStage + 1) % STAGES.length);
      scheduleNext();
    }, 4800);
  }

  function renderAgents(index) {
    const strip = doc.querySelector('#tw-agents-strip');
    if (!strip) return;
    strip.replaceChildren();

    AGENTS.forEach((agent, agentIndex) => {
      const pill = makeElement('div', 'tw-agent-pill');
      pill.dataset.agentId = agent.id;
      pill.setAttribute('role', 'listitem');
      const statusDot = makeElement('span', 'tw-agent-dot');
      statusDot.setAttribute('aria-hidden', 'true');
      const details = makeElement('span', 'tw-agent-text');
      const name = makeElement('span', 'tw-agent-name', agent.role);
      const activity = makeElement('span', 'tw-agent-activity', agent.activity[index]);
      details.append(name, activity);
      pill.append(statusDot, details);

      if (agentIndex < index) pill.classList.add('is-done');
      else if (agentIndex === index) pill.classList.add(index === 1 ? 'is-flagging' : 'is-active');

      strip.append(pill);
    });
  }

  function renderFeed(index) {
    const feed = doc.querySelector('#tw-feed');
    if (!feed) return;
    feed.replaceChildren();

    STAGES.forEach((item, itemIndex) => {
      const row = makeElement('article', 'tw-msg');
      row.dataset.step = String(itemIndex);
      row.classList.add(itemIndex < index ? 'is-past' : itemIndex === index ? 'is-current' : 'is-upcoming');
      if (item.tone) row.classList.add(`is-${item.tone}`);

      const avatar = makeElement('span', 'tw-msg-avatar', ROLE_GLYPHS[item.role] || item.role[0]);
      avatar.setAttribute('aria-hidden', 'true');

      const bodyWrap = makeElement('div', 'tw-msg-body');
      const heading = makeElement('div', 'tw-msg-head');
      heading.append(
        makeElement('span', 'tw-msg-role', item.role),
        makeElement('span', 'tw-msg-tag', item.tag),
        makeElement('time', 'tw-msg-time', item.time)
      );
      bodyWrap.append(heading, makeElement('p', 'tw-msg-text', item.text));
      row.append(avatar, bodyWrap);
      feed.append(row);
    });
  }

  function renderSteps(index) {
    stageButtons.forEach(button => {
      const stepIndex = Number(button.dataset.stageStep);
      const current = stepIndex === index;
      button.classList.remove('is-active', 'is-current', 'is-past');
      if (current) {
        // Restart CSS keyframe smoothly for the active step progress bar
        void button.offsetWidth;
        button.classList.add('is-active', 'is-current');
      } else if (stepIndex < index) {
        button.classList.add('is-past');
      }
      button.setAttribute('aria-pressed', String(current));
      button.setAttribute('aria-current', current ? 'step' : 'false');
    });
  }

  function renderDocument(index) {
    const state = STAGES[index];
    const status = setText(doc, '#tw-doc-status', state.status);
    if (status) {
      status.classList.remove('is-review', 'is-reject', 'is-writing', 'is-verified');
      status.classList.add(state.statusClass);
    }

    const surface = doc.querySelector('#tw-doc-surface');
    const oldLine = surface?.querySelector('.tw-diff-old');
    const newLine = surface?.querySelector('.tw-diff-new');
    if (oldLine) {
      oldLine.textContent = OLD_TEXT;
      oldLine.classList.remove('is-inspecting', 'is-flagged', 'is-struck');
      if (index === 0) oldLine.classList.add('is-inspecting');
      if (index === 1) oldLine.classList.add('is-flagged');
      if (index >= 2) oldLine.classList.add('is-struck');
      if (index === 1) {
        const flag = makeElement('span', 'tw-diff-tag', '偏离红线');
        oldLine.append(flag);
      }
    }
    if (newLine) {
      newLine.textContent = NEW_TEXT;
      newLine.classList.remove('is-visible', 'is-entering', 'is-verified');
      if (index >= 2) newLine.classList.add('is-visible');
      if (index === 2) {
        newLine.classList.add('is-entering');
        requestAnimationFrame(() => {
          if (newLine.isConnected && activeStage === 2) newLine.classList.remove('is-entering');
        });
      }
      if (index === 3) newLine.classList.add('is-verified');
    }

    const verify = doc.querySelector('#tw-doc-verify');
    if (verify) {
      verify.textContent = '✓ 已与评分项 4.2 及偏离表第 7 条逐项核对';
      verify.classList.toggle('is-visible', index === 3);
      verify.setAttribute('aria-hidden', index === 3 ? 'false' : 'true');
    }
  }

  function renderSandbox(index) {
    const state = STAGES[index];
    const sandbox = doc.querySelector('#tw-sandbox');
    if (sandbox) {
      sandbox.classList.remove('state-checking', 'state-flagged', 'state-building', 'state-ready');
      sandbox.classList.add(state.sandboxClass);
    }
    setText(doc, '#tw-sandbox-title', state.sandboxTitle);
    setText(doc, '#tw-sandbox-meta', state.sandboxMeta);

    const files = doc.querySelector('#tw-sandbox-files');
    if (files) {
      files.replaceChildren();
      FILE_NAMES.forEach(name => {
        const chip = makeElement('span', 'tw-file-chip', name);
        if (index === 3) chip.classList.add('is-ready');
        files.append(chip);
      });
    }
    const coverage = doc.querySelector('#tw-coverage-val');
    if (coverage) coverage.textContent = `${state.coverage}%`;
    const fill = doc.querySelector('#tw-coverage-fill');
    if (fill) {
      fill.style.width = `${state.coverage}%`;
      fill.classList.toggle('is-complete', index === 3);
    }
  }

  function renderStage(index) {
    activeStage = Math.max(0, Math.min(STAGES.length - 1, Number(index) || 0));
    renderAgents(activeStage);
    renderFeed(activeStage);
    renderSteps(activeStage);
    renderDocument(activeStage);
    renderSandbox(activeStage);
  }

  function showStorefront({ preserveScroll = false } = {}) {
    if (storefront) storefront.classList.remove('hidden');
    if (app) app.classList.add('hidden');
    body?.classList.remove('is-workroom-mode');
    if (!preserveScroll) window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function showWorkroom() {
    if (storefront) storefront.classList.add('hidden');
    if (app) app.classList.remove('hidden');
    body?.classList.add('is-workroom-mode');
  }

  function openCaseModal(caseId) {
    const target = CASES.find(item => item.id === normalizeCaseId(caseId));
    const modal = doc.querySelector('#case-modal');
    if (!target || !modal) return false;

    activeCase = target;
    lastModalFocus = doc.activeElement;
    const cover = doc.querySelector('#case-modal-cover');
    if (cover) {
      if (cover instanceof HTMLImageElement) {
        cover.src = target.cover;
        cover.alt = target.title;
      } else {
        cover.style.backgroundImage = `url("${target.cover}")`;
        cover.setAttribute('role', 'img');
        cover.setAttribute('aria-label', target.title);
      }
      cover.classList.remove('ratio-4-5', 'ratio-16-11', 'ratio-3-4', 'ratio-4-3', 'ratio-5-4');
      cover.classList.add(target.ratio);
    }
    setText(doc, '#case-modal-category', target.category);
    setText(doc, '#case-modal-title', target.title);
    setText(doc, '#case-modal-footer-note', '交付内容为脱敏示例结构；实际项目将依据招标文件与确认资料生成。');

    const stats = doc.querySelector('#case-modal-stats');
    if (stats) {
      stats.replaceChildren();
      const statRows = [
        ['协同规模', target.stats.agents],
        ['质检拦截', target.stats.caught],
        ['交付周期', target.stats.cycle],
        ['成稿体量', target.stats.volume],
      ];
      statRows.forEach(([label, value]) => {
        const cell = makeElement('div', 'case-stat');
        cell.append(
          makeElement('span', 'case-stat-label', label),
          makeElement('span', 'case-stat-value', value)
        );
        stats.append(cell);
      });
    }

    const outline = doc.querySelector('#case-modal-outline');
    if (outline) {
      const ul = makeElement('ul');
      target.outline.forEach(item => {
        const li = makeElement('li');
        const m = item.match(/^(.+?)（([^）]+)）$/);
        if (m) {
          li.append(makeElement('span', '', m[1]), makeElement('span', '', m[2]));
        } else {
          li.append(makeElement('span', '', item));
        }
        ul.append(li);
      });
      outline.replaceChildren(ul);
    }

    const excerpt = doc.querySelector('#case-modal-excerpt');
    if (excerpt) {
      excerpt.replaceChildren(
        makeElement('h4', '', target.excerpt.heading),
        makeElement('p', '', target.excerpt.body)
      );
    }

    const trail = doc.querySelector('#case-modal-trail');
    if (trail) {
      const ul = makeElement('ul');
      target.trail.forEach(entry => {
        const row = makeElement('li', 'case-modal-trail-entry');
        row.append(
          makeElement('strong', 'case-trail-role', `${entry.role} · ${entry.action}`),
          makeElement('span', 'case-trail-detail', entry.detail)
        );
        ul.append(row);
      });
      trail.replaceChildren(ul);
    }

    const files = doc.querySelector('#case-modal-files');
    if (files) {
      const ul = makeElement('ul');
      target.files.forEach(file => {
        const row = makeElement('li', 'case-modal-file');
        row.append(
          makeElement('span', 'case-modal-file-name', file.name),
          makeElement('span', 'case-modal-file-meta', `${file.role} · ${file.size}`)
        );
        ul.append(row);
      });
      files.replaceChildren(ul);
    }

    modal.classList.remove('hidden');
    modal.setAttribute('aria-hidden', 'false');
    modal.setAttribute('role', modal.getAttribute('role') || 'dialog');
    modal.setAttribute('aria-modal', 'true');
    doc.querySelector('#btn-close-case-modal')?.focus();
    return true;
  }

  function closeCaseModal() {
    const modal = doc.querySelector('#case-modal');
    if (!modal || modal.classList.contains('hidden')) return;
    modal.classList.add('hidden');
    modal.setAttribute('aria-hidden', 'true');
    activeCase = null;
    if (lastModalFocus?.isConnected && typeof lastModalFocus.focus === 'function') {
      lastModalFocus.focus();
    }
    lastModalFocus = null;
  }

  function renderGallery() {
    const grid = doc.querySelector('#cosmos-grid');
    if (!grid) return;
    const matching = filter === 'all' ? CASES : CASES.filter(item => item.categoryKey === filter);
    const desktop = window.matchMedia('(min-width: 1024px)').matches;
    const medium = window.matchMedia('(min-width: 680px)').matches;
    const columnCount = desktop ? 3 : medium ? 2 : 1;
    const columns = Array.from({ length: columnCount }, () => []);

    if (desktop && filter === 'all') {
      CASES.forEach(item => columns[item.column].push(item));
    } else {
      matching.forEach((item, index) => columns[index % columnCount].push(item));
    }

    grid.replaceChildren();
    columns.forEach((items, index) => {
      const column = makeElement('div', 'cosmos-col');
      column.dataset.column = String(index);
      items.forEach(item => {
        const card = makeElement('article', 'cosmos-item');
        card.dataset.caseId = item.id;
        card.dataset.category = item.categoryKey;
        card.tabIndex = 0;
        card.setAttribute('role', 'button');
        card.setAttribute('aria-label', `查看案例：${item.title}`);

        const media = makeElement('div', `cosmos-media ${item.ratio}`);
        const image = makeElement('img');
        image.src = item.cover;
        image.alt = `${item.title} 成稿封面`;
        image.loading = 'eager';
        image.decoding = 'async';
        const hint = makeElement('span', 'cosmos-hint', '查看成稿详情 ↗');
        media.append(image, hint);

        const caption = makeElement('div', 'cosmos-caption');
        const shortVol = item.stats.volume.split(' · ')[0];
        caption.append(
          makeElement('h3', 'cosmos-item-title', item.title),
          makeElement('p', 'cosmos-item-meta', `${item.category} · ${item.stats.agents.replace('专业 Agent ', '专员')} · ${shortVol}`)
        );
        card.append(media, caption);
        listen(card, 'click', () => openCaseModal(item.id));
        listen(card, 'keydown', event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            openCaseModal(item.id);
          }
        });
        column.append(card);
      });
      grid.append(column);
    });
  }

  bindClick('#btn-hero-start, [data-action="start-project"]', () => onStartProject?.());
  bindClick('#btn-nav-workroom, [data-action="enter-workroom"]', () => onEnterWorkroom?.());
  bindClick('#btn-hero-cases, a[href="#cosmos-gallery"]', () => {
    doc.querySelector('#cosmos-gallery')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  for (const button of stageButtons) {
    listen(button, 'click', () => {
      renderStage(Number(button.dataset.stageStep));
      scheduleNext();
    });
  }

  if (stage) {
    listen(stage, 'pointerenter', () => {
      stagePaused = true;
      stage.classList.add('is-paused');
      stopTimer();
    });
    listen(stage, 'pointerleave', () => {
      stagePaused = stage.contains(doc.activeElement);
      if (!stagePaused) {
        stage.classList.remove('is-paused');
        scheduleNext();
      }
    });
    listen(stage, 'focusin', () => {
      stagePaused = true;
      stage.classList.add('is-paused');
      stopTimer();
    });
    listen(stage, 'focusout', event => {
      if (!stage.contains(event.relatedTarget) && !stage.matches(':hover')) {
        stagePaused = false;
        stage.classList.remove('is-paused');
        scheduleNext();
      }
    });
  }

  const filters = doc.querySelector('#cosmos-filters');
  if (filters) {
    listen(filters, 'click', event => {
      const control = event.target.closest('[data-category], [data-filter]');
      if (!control || !filters.contains(control)) return;
      filter = control.dataset.category || control.dataset.filter || 'all';
      filters.querySelectorAll('[data-category], [data-filter]').forEach(button => {
        const selected = button === control;
        button.classList.toggle('is-active', selected);
        button.setAttribute('aria-pressed', String(selected));
      });
      renderGallery();
    });
  }

  const modal = doc.querySelector('#case-modal');
  listen(doc.querySelector('#btn-close-case-modal'), 'click', closeCaseModal);
  listen(modal, 'click', event => {
    if (
      event.target === modal ||
      event.target.classList.contains('case-modal-backdrop') ||
      event.target.matches('[data-modal-backdrop]')
    ) {
      closeCaseModal();
    }
  });
  listen(doc, 'keydown', event => {
    if (event.key === 'Escape') closeCaseModal();
  });
  listen(doc.querySelector('#btn-case-use-template'), 'click', () => {
    if (!activeCase) return;
    const selectedCase = activeCase;
    closeCaseModal();
    onUseCaseTemplate?.(selectedCase);
  });

  const mediaQueries = [
    window.matchMedia('(min-width: 680px)'),
    window.matchMedia('(min-width: 1024px)')
  ];
  mediaQueries.forEach(query => {
    const handler = () => renderGallery();
    if (query.addEventListener) {
      query.addEventListener('change', handler);
      listeners.push(() => query.removeEventListener('change', handler));
    } else {
      query.addListener(handler);
      listeners.push(() => query.removeListener(handler));
    }
  });

  renderStage(0);
  renderGallery();
  scheduleNext();

  function destroy() {
    destroyed = true;
    stopTimer();
    listeners.splice(0).forEach(remove => remove());
  }

  return { showStorefront, showWorkroom, openCaseModal, closeCaseModal, destroy };
}
