// Deterministic starter workspace files for 小工坊 (`miniprogram-devops-v1`).
// Supports Web/H5 + WeChat Mini-Program + WeChat Mini-Game + Customer-Server Ops in one workspace.
// Strictly zero secrets: all AppIDs, hosts, URLs, and paths are safe example placeholders.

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
  brandName: '小工坊',
  defaultTitle: '小工坊 · 应用研发与运维工作区',
  primaryFilename: 'ops-decision.json',
  primaryPath: 'deliverables/ops-decision.json',
} as const

const STARTER_README_MD = `# 小工坊 · 多端应用研发与服务器运维工作区

欢迎使用 **小工坊 · 应用研发与运维工作台**。本工作区支持 **网页/H5、微信小程序、微信小游戏** 与 **后端/API 服务器运维**（单项目可按需多端共存），开箱即可渐进对齐需求并启动开发。

## 目录结构

- \`working/miniprogram/\` — 微信小程序 / 小游戏起步配置模板（默认原生 WXML 骨架，兼容 \`uni-app\`、\`Taro\` 或切换 \`working/minigame/\` 开发微信小游戏）
  - \`app.json\`：首页展示、列表详情、交互确认与个人中心 4 个基础页面路由
  - \`project.config.json\`：微信开发者工具 / \`miniprogram-ci\` 工程配置占位模板（支持 \`miniProgram\` 与 \`miniGame\`）
- \`working/web/\`（按需新建）— 网页/H5 工程目录（支持原生 HTML/CSS/JS、Vite、Vue、React/Next）
- \`working/ops/\` — 客户自有服务器运维资料（**仅存放非敏感元数据**）
  - \`targets.example.json\`：主机地址、端口、反代/静态站点与 API 服务名、健康检查路径示例
  - \`runbook.md\`：只读巡检清单、多端发布前检查项、回滚操作规范与反馈通道说明
- \`deliverables/ops-decision.json\` — 左侧「小工坊」画布总览看板（集中呈现 Web/H5 预览链接、小程序/小游戏体验版二维码、服务器健康状态与发布回执）

## 协作流程与安全边界

1. **先对齐目标形态、再编码**：首轮先明确本次要做 **网页/H5、微信小程序、微信小游戏、后端/API** 中的哪几种组合及框架偏好，确认范围后再动工。
2. **多端实时验真**：Web/H5 输出 \`https://\` 预览链接写入看板 \`webPreviews\`；微信小程序/小游戏生成体验版二维码写入 \`previewQr\`（标注 \`miniProgram\` / \`miniGame\`），在左侧画布即时查看。
3. **只读巡检 vs 审批变更**：服务器状态、反代与脱敏日志巡检随时可执行；小程序/小游戏代码上传与服务器发布/重启/回滚均须您点击审批放行，并附带明确回滚命令。
4. **零密钥落盘**：小工坊不代办 ICP 备案与主机托管；请勿在此目录或对话中粘贴私钥、密码或 Token。
5. **内置反馈闭环 (Signal Bus)**：如遇构建工具缺口、预览异常或工作台交互不便，请直接告诉助手，系统将通过 \`user.feedback\` 反馈通道同步研发团队持续迭代。
`

const STARTER_TARGETS_EXAMPLE_JSON = `${JSON.stringify(
  {
    schemaVersion: 1,
    notice: '仅填写多端工程与主机服务元数据；严禁在此文件写入 SSH 私钥、服务器密码、微信上传密钥或任何 Token。',
    web: {
      frameworkOptions: ['html', 'vite', 'vue', 'react', 'next'],
      buildPresets: ['npm:build', 'vite:build', 'next:build'],
      previewUrlPlaceholder: 'https://preview.your-domain.example',
    },
    miniprogram: {
      projectType: 'miniProgram',
      projectTypeOptions: ['miniProgram', 'miniGame'],
      framework: 'native',
      frameworkOptions: ['native', 'uni-app', 'taro', 'minigame'],
      appIdPlaceholder: 'wx0000000000000000',
      privateKeySource: '由受保护运维环境安全注入（切勿提交至工作区或 Git）',
    },
    targets: [
      {
        id: 'prod-web-api-1',
        label: '应用站点与后端接口主机（示例）',
        host: 'app-host.example.com',
        port: 22,
        user: 'deploy',
        services: ['app-api.service', 'nginx.service'],
        containers: ['app-api', 'app-nginx'],
        healthUrl: 'https://api.your-domain.example/healthz',
        logPaths: ['/var/log/nginx/access.log'],
      },
    ],
  },
  null,
  2,
)}\n`

const STARTER_RUNBOOK_MD = `# 小工坊 · 多端发布与客户服务器运维手册

## 1. 日常只读巡检（无需审批，随时可执行）
- 主机负载与资源：\`uptime\`、\`df -h\`、\`free -m\`
- Web 反代与后端服务状态：\`docker ps\`、\`systemctl status <service>\`
- 证书与接口可用性：HTTPS TLS 证书剩余天数校验、\`healthUrl\` HTTP 探活
- 脱敏日志抽查：按服务名查看最近 \`<= 500\` 行日志（自动屏蔽密钥与凭据）

## 2. 多端预览与受控发布（变更必须人工审批 + 回滚方案）
- **网页/H5 预览与发布**：先完成 \`npm:build\` / \`vite:build\` / \`next:build\` 校验并更新看板 \`webPreviews\`；线上静态目录或反向代理切换须人工审批并附带回滚命令。
- **微信小程序 / 微信小游戏预览与上传**：体验版扫码预览随时可用（显式区分 \`projectType: 'miniProgram' | 'miniGame'\`）；正式提审上传须经审批卡确认版本号与变更说明。
- **每次变更发布前必查 4 项**：
  1. **目标明确**：确认目标端（Web / 小程序 / 小游戏 / 后端服务）、主机服务名或版本号与变更摘要。
  2. **前置健康检查通过**：目标实例磁盘余量充足、依赖服务与上游反代正常。
  3. **明确回滚命令**：填写可直接执行的 \`rollbackCommand\`（如切回上一镜像标签或静态发布软链并重载服务）及验证方式。
  4. **人工审批放行**：审批通过后受控执行，执行前后自动复核健康状态并沉淀脱敏审计回执至 \`deliverables/ops-decision.json\`。

## 3. 安全红线与迭代反馈闭环
- 严禁在手册、配置文件或对话中粘贴任何 SSH 私钥、服务器密码、微信上传密钥或数据库凭据。
- 平台不托管业务服务器，所有操作均仅作用于客户明确授权的目标实例。
- 使用中如发现多端构建、预览或巡检能力缺口，随时告知助手通过内置 Signal Bus (\`user.feedback\`) 上报研发团队迭代。
`

const STARTER_MP_APP_JSON = `${JSON.stringify(
  {
    pages: [
      'pages/index/index',
      'pages/catalog/list',
      'pages/action/confirm',
      'pages/mine/index',
    ],
    window: {
      navigationBarBackgroundColor: '#0f766e',
      navigationBarTitleText: '小工坊示例小程序',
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
        { pagePath: 'pages/index/index', text: '首页' },
        { pagePath: 'pages/catalog/list', text: '精选' },
        { pagePath: 'pages/mine/index', text: '我的' },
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
    description:
      '小工坊微信端工程配置模板（原生小程序默认 ./；uni-app 为 dist/build/mp-weixin，Taro 为 dist/；小游戏请设 compileType 为 game 并配合 projectType: miniGame）',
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
    projectname: 'xiaogongfang-starter',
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
    title: '小工坊 · 多端应用研发与服务器运维看板',
    summary:
      '工作区起步骨架已就绪。先在右侧对齐目标形态组合（网页/H5、微信小程序、微信小游戏、后端/API），完成首版后即可在此查看 Web 预览链接、扫码预览二维码与服务器健康状态。',
    targetModes: ['web', 'miniProgram', 'miniGame', 'server_ops'],
    framework: 'native',
    webPreviews: [],
    previewQr: null,
    serverHealth: [],
    deployReceipts: [],
    checklist: [
      { id: 'align_targets', label: '确认目标形态组合（网页/H5、微信小程序、微信小游戏、后端/API，支持单项目多端共存）与技术栈', status: 'pending' },
      { id: 'bind_targets', label: '在受保护运行环境绑定自有域名、AppID 或微信上传密钥（切勿写入工作区）', status: 'pending' },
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
    '**小工坊工作区已就绪**：已为您初始化多端起步配置、只读巡检模板与交付看板（`deliverables/ops-decision.json`）。',
    '- **起步文件**：`working/README.md`、`working/miniprogram/app.json`、`working/miniprogram/project.config.json`、`working/ops/targets.example.json`（仅占位元数据，不含任何密钥）、`working/ops/runbook.md`。',
    '- **安全边界**：只读巡检随时可用；小程序/小游戏版本上传与服务器部署/重启/回滚均须您审批确认并附回滚方案；请勿在对话或文件中粘贴密码与私钥。',
    '- **下一步（渐进对齐）**：请先告诉我（1）本次要做的**目标形态组合**（网页/H5、微信小程序、微信小游戏、后端/API，支持单项目多端共存）；（2）核心业务功能与偏好框架；（3）是否已有域名、AppID 或自有服务器需要接入预览与巡检。',
  ].join('\n')

  return { files, openingMessage }
}
