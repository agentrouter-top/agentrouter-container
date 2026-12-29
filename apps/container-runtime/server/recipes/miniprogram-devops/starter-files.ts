// Deterministic starter workspace files for `miniprogram-devops-v1`.
// Strictly zero secrets: all AppIDs, hosts, and paths are safe example placeholders.

import type { SandboxArea } from '@agentrouter-top/container-protocol'

export interface MiniprogramStarterFileSpec {
  area: SandboxArea
  relativePath: string
  filename: string
  mimeType: string
  content: string
  isPrimaryArtifact: boolean
}

export const MINIPROGRAM_DEVOPS_STARTER_DATASET = {
  recipeId: 'miniprogram-devops-v1',
  recipeFamily: 'miniprogram_devops',
  defaultTitle: '文旅小程序研发与服务器运维工作区',
  primaryFilename: 'ops-decision.json',
  primaryPath: 'deliverables/ops-decision.json',
} as const

const STARTER_README_MD = `# 文旅小程序研发与服务器运维工作区

欢迎使用 **小程序研发与服务器运维工作台**。本工作区已预置文旅小程序起步骨架与客户服务器运维模板，开箱即可对齐需求并开始研发。

## 目录结构

- \`working/miniprogram/\` — 文旅小程序起步模板（默认提供原生 WXML 结构，同时兼容切换为 \`uni-app\` 或 \`Taro\`）
  - \`app.json\`：首页导览、景点列表、预约确认与个人中心 4 个基础页面路由
  - \`project.config.json\`：微信开发者工具 / \`miniprogram-ci\` 工程配置占位模板
- \`working/ops/\` — 客户自有服务器运维资料（**仅存放非敏感元数据**）
  - \`targets.example.json\`：主机地址、端口、服务名与健康检查路径示例
  - \`runbook.md\`：只读巡检清单、发布前检查项与回滚操作规范
- \`deliverables/ops-decision.json\` — 左侧画布总览看板（集中呈现体验版预览二维码、服务器健康状态与发布回执）

## 协作流程与安全边界

1. **先对齐、再编码**：在右侧对话说明您的景区/线路业务需求与框架偏好（原生 WXML / uni-app / Taro），团队将分步确认后开发。
2. **扫码实时验真**：页面完成后生成体验版预览二维码，直接在左侧画布扫码预览。
3. **只读巡检 vs 审批变更**：服务器状态与日志巡检随时可执行；小程序代码上传与服务器发布/重启/回滚均须您点击审批放行，并附带明确回滚方案。
4. **零密钥落盘**：本工作台不代办 ICP 备案与主机托管；请勿在此目录或对话中粘贴私钥、密码或 Token。
5. **反馈直达迭代**：如遇缺少工具或界面操作不便，请直接告诉助手，系统将通过反馈通道同步研发团队优化。
`

const STARTER_TARGETS_EXAMPLE_JSON = `${JSON.stringify(
  {
    schemaVersion: 1,
    notice: '仅填写主机与服务元数据；严禁在此文件写入 SSH 私钥、密码、上传密钥或任何 Token。',
    miniprogram: {
      framework: 'native',
      frameworkOptions: ['native', 'uni-app', 'taro'],
      appIdPlaceholder: 'wx0000000000000000',
      privateKeySource: '由运维环境安全注入（切勿提交至工作区或 Git）',
    },
    targets: [
      {
        id: 'prod-api-1',
        label: '文旅后端接口主机（示例）',
        host: 'api-host.example.com',
        port: 22,
        user: 'deploy',
        services: ['tourism-api.service'],
        containers: ['tourism-api', 'tourism-nginx'],
        healthUrl: 'https://api.your-tourism-domain.example/healthz',
        logPaths: ['/var/log/nginx/access.log'],
      },
    ],
  },
  null,
  2,
)}\n`

const STARTER_RUNBOOK_MD = `# 客户服务器只读巡检与审批运维手册

## 1. 日常只读巡检（无需审批，随时可执行）
- 主机负载与资源：\`uptime\`、\`df -h\`、\`free -m\`
- 服务与容器状态：\`docker ps\`、\`systemctl status <service>\`
- 证书与接口可用性：HTTPS TLS 证书剩余天数校验、\`healthUrl\` HTTP 探活
- 脱敏日志抽查：按服务名查看最近 \`<= 500\` 行日志（自动屏蔽密钥与凭据）

## 2. 受控变更与发布（必须人工审批 + 回滚方案）
每次执行部署、重启或小程序提审上传前，请先确认以下 4 项：
1. **目标明确**：确认目标主机/服务名或小程序版本号与变更摘要。
2. **前置健康检查通过**：目标实例磁盘余量充足、依赖服务正常。
3. **明确回滚命令**：填写可直接执行的 \`rollbackCommand\`（如切回上一镜像标签并重启服务）及验证方式。
4. **人工审批放行**：在审批卡确认放行后执行，执行完成后自动复核健康检查并沉淀审计回执。

## 3. 安全红线
- 严禁在手册、配置文件或对话中粘贴任何 SSH 私钥、服务器密码、微信小程序上传密钥或数据库密码。
- 平台不托管业务服务器，所有变更均仅作用于客户明确授权的目标实例。
`

const STARTER_MP_APP_JSON = `${JSON.stringify(
  {
    pages: [
      'pages/index/index',
      'pages/spots/list',
      'pages/booking/confirm',
      'pages/mine/index',
    ],
    window: {
      navigationBarBackgroundColor: '#0f766e',
      navigationBarTitleText: '文旅导览小程序',
      navigationBarTextStyle: 'white',
      backgroundColor: '#f8fafc',
      backgroundTextStyle: 'dark',
    },
    tabBar: {
      color: '#64748b',
      selectedColor: '#0f766e',
      backgroundColor: '#ffffff',
      borderStyle: 'black',
      list: [
        { pagePath: 'pages/index/index', text: '首页导览' },
        { pagePath: 'pages/spots/list', text: '精选景点' },
        { pagePath: 'pages/mine/index', text: '我的行程' },
      ],
    },
    style: 'v2',
    sitemapLocation: 'sitemap.json',
  },
  null,
  2,
)}\n`

const STARTER_MP_PROJECT_CONFIG_JSON = `${JSON.stringify(
  {
    description: '文旅小程序工程配置模板（原生 WXML 默认根目录 ./；如选 uni-app 可改为 dist/build/mp-weixin，Taro 可改为 dist/）',
    miniprogramRoot: './',
    compileType: 'miniprogram',
    setting: {
      es6: true,
      enhance: true,
      postcss: true,
      minified: true,
      urlCheck: true,
    },
    appid: 'wx0000000000000000',
    projectname: 'tourism-miniprogram-starter',
    libVersion: '3.4.0',
    condition: {},
  },
  null,
  2,
)}\n`

const STARTER_OPS_DECISION_JSON = `${JSON.stringify(
  {
    schemaVersion: 1,
    recipeFamily: MINIPROGRAM_DEVOPS_STARTER_DATASET.recipeFamily,
    title: '文旅小程序研发与服务器运维看板',
    summary: '起步骨架已就绪。先在右侧对齐业务需求与框架选型，完成首版页面后即可生成体验版预览二维码并接入客户服务器只读巡检。',
    framework: 'native',
    previewQr: null,
    serverHealth: [],
    deployReceipts: [],
    checklist: [
      { id: 'align_scope', label: '确认文旅小程序核心页面与开发框架（原生 WXML / uni-app / Taro）', status: 'pending' },
      { id: 'bind_mp_ci', label: '绑定自有小程序 AppID 与受保护上传密钥（服务端环境配置，勿落盘至工作区）', status: 'pending' },
      { id: 'verify_server', label: '填写非敏感服务器目标元数据并执行首次只读健康巡检', status: 'pending' },
    ],
  },
  null,
  2,
)}\n`

export function buildMiniprogramDevopsStarterFiles(): {
  files: MiniprogramStarterFileSpec[]
  openingMessage: string
} {
  const files: MiniprogramStarterFileSpec[] = [
    {
      area: 'working',
      relativePath: 'README.md',
      filename: 'README.md',
      mimeType: 'text/markdown; charset=utf-8',
      content: STARTER_README_MD,
      isPrimaryArtifact: false,
    },
    {
      area: 'working',
      relativePath: 'ops/targets.example.json',
      filename: 'targets.example.json',
      mimeType: 'application/json; charset=utf-8',
      content: STARTER_TARGETS_EXAMPLE_JSON,
      isPrimaryArtifact: false,
    },
    {
      area: 'working',
      relativePath: 'ops/runbook.md',
      filename: 'runbook.md',
      mimeType: 'text/markdown; charset=utf-8',
      content: STARTER_RUNBOOK_MD,
      isPrimaryArtifact: false,
    },
    {
      area: 'working',
      relativePath: 'miniprogram/app.json',
      filename: 'app.json',
      mimeType: 'application/json; charset=utf-8',
      content: STARTER_MP_APP_JSON,
      isPrimaryArtifact: false,
    },
    {
      area: 'working',
      relativePath: 'miniprogram/project.config.json',
      filename: 'project.config.json',
      mimeType: 'application/json; charset=utf-8',
      content: STARTER_MP_PROJECT_CONFIG_JSON,
      isPrimaryArtifact: false,
    },
    {
      area: 'deliverables',
      relativePath: 'ops-decision.json',
      filename: 'ops-decision.json',
      mimeType: 'application/json; charset=utf-8',
      content: STARTER_OPS_DECISION_JSON,
      isPrimaryArtifact: true,
    },
  ]

  const openingMessage = [
    '**文旅小程序研发与服务器运维工作区已就绪**：已为您初始化小程序起步骨架、只读巡检模板与交付看板（`deliverables/ops-decision.json`）。',
    '- **起步文件**：`working/README.md`、`working/miniprogram/app.json`、`working/miniprogram/project.config.json`、`working/ops/targets.example.json`（仅占位元数据，不含任何密钥）、`working/ops/runbook.md`。',
    '- **安全边界**：只读巡检随时可用；小程序版本上传与服务器部署/重启/回滚均须您审批确认并附回滚方案；请勿在对话或文件中粘贴密码与私钥。',
    '- **下一步（渐进对齐）**：请先告诉我（1）首期要做的文旅核心功能（如景区导览、门票预约、线路攻略）；（2）偏好框架（原生 WXML / uni-app / Taro）；（3）是否已有后端接口与服务器需要接入巡检。',
  ].join('\n')

  return { files, openingMessage }
}
