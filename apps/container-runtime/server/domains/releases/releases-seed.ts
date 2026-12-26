// Verified Day-1 public-safe product releases for XuZhang V5 standalone `/changelog`.
// Strictly public copy: ZERO customer names, ZERO private user/project/feedback/signal IDs.
// Aligned with `v5-changelog-standalone-lab` and the shared JSON contract (PRs #78, #80, #81, #82).
import type { Pool, PoolClient } from 'pg'
import type { ReleaseItem } from '../../release-notes-parser.ts'

export interface SeedPlatformRelease {
  id: string
  versionTag: string
  publishedAt: string
  title: string
  summary: string
  prNumber: number
  buildHash: string
  status: 'published'
  items: readonly ReleaseItem[]
}

export const seededReleasePools = new WeakSet<Pool>()

export async function seedDay1ReleasesWithQueryable(queryable: Pool | PoolClient): Promise<void> {
  for (const rel of DAY1_SEED_RELEASES) {
    await queryable.query(
      `INSERT INTO platform_releases (
         id, version_tag, title, summary, published_at, pr_number, build_hash,
         items_json, status, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5::timestamptz, $6, $7,
         $8::jsonb, $9, $5::timestamptz, $5::timestamptz
       )
       ON CONFLICT (id) DO NOTHING`,
      [
        rel.id,
        rel.versionTag,
        rel.title,
        rel.summary,
        rel.publishedAt,
        rel.prNumber,
        rel.buildHash,
        JSON.stringify(rel.items),
        rel.status,
      ],
    )
  }
}

export const DAY1_SEED_RELEASES: readonly SeedPlatformRelease[] = [
  {
    id: 'rel_20261226_pr82',
    versionTag: 'v2026.12.26 · 20:18',
    publishedAt: '2026-12-26T12:18:00.000Z',
    title: '60fps 秒切文档与多文件极速响应',
    summary:
      '重构工作台多文档切换与长文排版管线，工程目录内热切换文档进入毫秒级瞬时响应，连续审阅标书与宽表全程顺滑跟手。',
    prNumber: 82,
    buildHash: 'b3d6f39b0fba9163',
    status: 'published',
    items: [
      {
        anchorId: 'rel-82-switch',
        category: 'improvement',
        title: '多文档热切换进入 5–16ms 级瞬时响应',
        summary:
          '切换工程目录内不同文档时不再重复挂载旧视图，大幅减少长篇 Markdown 与复杂文档的重复排版计算，带来接近 60fps 的顺滑切换体验。',
      },
      {
        anchorId: 'rel-82-cache',
        category: 'improvement',
        title: '文档指纹增量协商（ETag/304）与全链路压缩传输',
        summary:
          '同一份长方案或宽表格反复查阅时直接复用本地校验缓存，大幅降低等待耗时，在普通办公网络环境下同样轻快。',
      },
      {
        anchorId: 'rel-82-layout',
        category: 'fix',
        title: '消除长文档切换偶发重绘抖动与滚动条跳动',
        summary:
          '统一精简 Markdown 排版链路，修复切换章节时版面微闪与锚点位移问题，长时间阅读更安定。',
      },
    ],
  },
  {
    id: 'rel_20261226_pr81',
    versionTag: 'v2026.12.26 · 19:44',
    publishedAt: '2026-12-26T11:44:00.000Z',
    title: '全屏与新标签页预览、表格拖拽缩放与平台联络升级',
    summary:
      '围绕宽表格与长文档审阅场景释放更大视野，同时上线轻量化斜杠指令面板与定框平台联络单，让文档操作与问题协作保持同一节奏。',
    prNumber: 81,
    buildHash: '63396d3',
    status: 'published',
    items: [
      {
        anchorId: 'rel-81-fullscreen',
        category: 'feature',
        title: '文档与表格支持全屏专注预览与新标签页打开',
        summary:
          '预览区右上角新增「全屏查看」与「新标签页打开」快捷入口，核对长篇方案或超宽数据表时可一键舒展视野。',
      },
      {
        anchorId: 'rel-81-excel',
        category: 'feature',
        title: 'Excel 宽表预览支持拖拽列宽与 75%–150% 缩放调节',
        summary:
          '宽表格不再挤成一团，支持直接拖动表头分隔线、双击自动适配列宽，并提供平滑比例缩放以精细核对指标数据。',
      },
      {
        anchorId: 'rel-81-comms',
        category: 'feature',
        title: '轻量化 S-D 斜杠指令面板与定框平台联络单上线',
        summary:
          '协作输入框键入 / 即可呼出极简指令菜单；问题反馈、进度回执与验收操作统一收纳在零跳动定框平台联络浮窗内。',
      },
      {
        anchorId: 'rel-81-lifecycle',
        category: 'improvement',
        title: '多项目工程目录连续同步与阅读位置保持',
        summary:
          '切换不同工程空间时自动保留当前打开的文档节点与对话进度，多任务并行推进更省心。',
      },
    ],
  },
  {
    id: 'rel_20261226_pr80',
    versionTag: 'v2026.12.26 · 19:07',
    publishedAt: '2026-12-26T11:07:00.000Z',
    title: '新一代成熟文档渲染引擎上线',
    summary:
      '全面升级 Word、PDF、演示文稿与长篇 Markdown 的版式还原能力，确保复杂合并表格、横向附表与分页留白所见即所得。',
    prNumber: 80,
    buildHash: '25b67a5',
    status: 'published',
    items: [
      {
        anchorId: 'rel-80-office',
        category: 'feature',
        title: 'Word 与横向宽表高保真版式渲染管线',
        summary:
          '引入成熟文档渲染引擎，精准还原复杂标书的多级编号、合并单元格、页眉页脚与横向宽表结构，预览效果与正式导出高度一致。',
      },
      {
        anchorId: 'rel-80-md',
        category: 'fix',
        title: '修复长篇 Markdown 复杂表格折行与分页截断',
        summary:
          '优化 A4 纸面模式下的跨页表格承接与底边安全留白，解决超长台账表末行偶发被裁切的问题。',
      },
      {
        anchorId: 'rel-80-xlsx-cols',
        category: 'fix',
        title: '解除超大工作表宽列上限截断并优化多 Sheet 切换',
        summary:
          '支持完整呈现 40 列以上的宽幅指标偏离表与多工作表切换，财务与技术评分数据均可一览无遗。',
      },
    ],
  },
  {
    id: 'rel_20261226_pr78',
    versionTag: 'v2026.12.26 · 17:23',
    publishedAt: '2026-12-26T09:23:00.000Z',
    title: '首屏加载提速与旧版浏览器 PPTX 兼容保障',
    summary:
      '优化工作台首次进入的资源加载节奏，并针对政企常见旧版内核浏览器补齐演示文稿预览兼容能力。',
    prNumber: 78,
    buildHash: 'a197b49',
    status: 'published',
    items: [
      {
        anchorId: 'rel-78-boot',
        category: 'improvement',
        title: '工作台首屏渲染与渲染器按需加载提速',
        summary:
          '拆分非首屏文档渲染依赖并优化初始化顺序，打开项目工作区更快呈现左侧工程树与协作流。',
      },
      {
        anchorId: 'rel-78-pptx',
        category: 'fix',
        title: '完善旧版浏览器内核的演示文稿（PPTX）预览兼容',
        summary:
          '修复部分旧版 Chromium 及政企内网浏览器打开 PPTX 时偶发白屏或样式回退的问题，保障汇报页稳定渲染。',
      },
    ],
  },
]
