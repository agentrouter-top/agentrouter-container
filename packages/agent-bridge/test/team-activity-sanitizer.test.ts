import { describe, expect, it } from 'vitest'
import { PostAgentEventInputSchema, type PostAgentEventInput } from '@agentrouter-top/container-protocol'
import type { SubagentTreeSnapshot } from '../src/edge-filter.ts'
import {
  emitTeamworkSubagentMilestones,
  formatSwarmAgentLabel,
  isPureEnglishInternalText,
  normalizeHarshInternalRoleLabel,
  sanitizeSwarmPostText,
  truncateAtCleanBoundary,
} from '../src/watch/swarm-board-relay.ts'
import type { SwarmBoardRelayEvent } from '../src/watch/swarm-relay/types.ts'

describe('team_activity customer-safe sanitizer (live evidence prj_8b829145-6c2)', () => {
  it('maps harsh internal CJK and English codenames to calm enterprise role titles while preserving normal labels', () => {
    expect(formatSwarmAgentLabel('红队拆台破坏官')).toBe('质量复核专员')
    expect(formatSwarmAgentLabel('红队挑战官')).toBe('质量复核专员')
    expect(formatSwarmAgentLabel('拆台官')).toBe('质量复核专员')
    expect(formatSwarmAgentLabel('蓝队文档修改官')).toBe('文档精修专员')
    expect(formatSwarmAgentLabel('文档修改官')).toBe('文档精修专员')
    expect(formatSwarmAgentLabel('独立文档审核官')).toBe('质量核验专员')
    expect(formatSwarmAgentLabel('文档核验官')).toBe('质量核验专员')
    expect(formatSwarmAgentLabel('red-team-breaker')).toBe('质量复核专员')
    expect(formatSwarmAgentLabel('blue_team_patcher')).toBe('文档精修专员')
    expect(normalizeHarshInternalRoleLabel('red-team-breaker')).toBe('质量复核专员')
    expect(normalizeHarshInternalRoleLabel('blue_team_patcher')).toBe('文档精修专员')

    // Preserve configured specialist labels & neutral CJK titles
    expect(formatSwarmAgentLabel('compliance_qa', [{ id: 'compliance_qa', label: '合规复核官' }])).toBe(
      '合规复核官',
    )
    expect(formatSwarmAgentLabel('主笔专员')).toBe('主笔专员')
    expect(normalizeHarshInternalRoleLabel('主笔专员')).toBeNull()
  })

  it('detects pure-English internal reasoning (>=70% ASCII letters, 0 CJK) without false-positiving CJK prose', () => {
    expect(
      isPureEnglishInternalText(
        'Verification confirms all merged cell boundaries and header alignments are intact.',
      ),
    ).toBe(true)
    expect(
      isPureEnglishInternalText('Step 1: Checked 12 tables and removed ghost items cleanly.'),
    ).toBe(true)
    expect(isPureEnglishInternalText('已完成表格合并单元格核查，确认 SLA 99.9% 口径一致')).toBe(
      false,
    )
    expect(isPureEnglishInternalText('12345 / 67890')).toBe(false)
    expect(isPureEnglishInternalText('')).toBe(false)
  })

  it('truncates strictly at clean word/punctuation boundaries without ever slicing mid-ASCII-word', () => {
    const sample1 = '已完成文档核查，确认 boundaries of merged cells 全部正常'
    const cut1 = truncateAtCleanBoundary(sample1, 27)
    expect(Array.from(cut1).length).toBeLessThanOrEqual(27)
    expect(cut1).toBe('已完成文档核查，确认 boundaries of…')
    expect(cut1).not.toMatch(/\bmer…$/)

    const sample2 = '已完成清理 removed ghost images 后输出终稿'
    const cut2 = truncateAtCleanBoundary(sample2, 22)
    expect(Array.from(cut2).length).toBeLessThanOrEqual(22)
    expect(cut2).toBe('已完成清理 removed ghost…')
    expect(cut2).not.toMatch(/\bi…$/)

    // Normal CJK prose preserves normal words like "破坏原有格式" without false role replacement
    const cleanProse = sanitizeSwarmPostText(
      '由红队拆台破坏官复核确认，修订方案未破坏原有表格格式，并交由蓝队文档修改官同步更新。',
      { maxChars: 120 },
    )
    expect(cleanProse).toContain('质量复核专员')
    expect(cleanProse).toContain('文档精修专员')
    expect(cleanProse).toContain('未破坏原有表格格式')
    expect(cleanProse).not.toContain('红队')
    expect(cleanProse).not.toContain('拆台')
    expect(cleanProse).not.toContain('修改官')
  })

  it('suppresses pure-English thinkingSummary in emitTeamworkSubagentMilestones, normalizes harsh roles everywhere, and falls back to clean Chinese milestones/tools', async () => {
    const events: PostAgentEventInput[] = []
    const teamEvents: SwarmBoardRelayEvent[] = []
    const snapshot: SubagentTreeSnapshot = {
      rootConversationId: 'conv_root_live_8b82',
      totalNodes: 6,
      truncated: false,
      nodes: [
        {
          conversationId: 'conv_root_live_8b82',
          parentConversationId: null,
          role: 'coordinator',
          depth: 0,
          status: 'running',
          stepCount: 2,
          inputTokens: 100,
          cacheReadTokens: 0,
          outputTokens: 50,
        },
        {
          conversationId: 'conv_red_done',
          parentConversationId: 'conv_root_live_8b82',
          role: '红队拆台破坏官',
          depth: 1,
          status: 'done',
          stepCount: 5,
          inputTokens: 300,
          cacheReadTokens: 0,
          outputTokens: 120,
          thinkingSummary:
            'Verification confirms that all 106 rows match the official pricing schedule with zero discrepancies.',
        },
        {
          conversationId: 'conv_auditor_running',
          parentConversationId: 'conv_root_live_8b82',
          role: '独立文档审核官',
          depth: 1,
          status: 'running',
          stepCount: 4,
          inputTokens: 250,
          cacheReadTokens: 0,
          outputTokens: 90,
          thinkingSummary: 'Inspecting boundaries of merged cells across all summary sheets.',
          toolNames: ['read_file'],
        },
        {
          conversationId: 'conv_blue_done',
          parentConversationId: 'conv_root_live_8b82',
          role: '蓝队文档修改官',
          depth: 1,
          status: 'done',
          stepCount: 6,
          inputTokens: 280,
          cacheReadTokens: 0,
          outputTokens: 110,
          thinkingSummary: 'Removed ghost items and regenerated final deliverable xml.',
          toolSummaries: ['已清理冗余占位行并完成终稿格式统一'],
        },
        {
          conversationId: 'conv_ascii_red',
          parentConversationId: 'conv_root_live_8b82',
          role: 'red-team-breaker',
          depth: 1,
          status: 'done',
          stepCount: 2,
          inputTokens: 100,
          cacheReadTokens: 0,
          outputTokens: 50,
          thinkingSummary: 'All adversarial checks passed with zero blockers.',
        },
        {
          conversationId: 'conv_ascii_blue',
          parentConversationId: 'conv_root_live_8b82',
          role: 'blue_team_patcher',
          depth: 1,
          status: 'done',
          stepCount: 2,
          inputTokens: 100,
          cacheReadTokens: 0,
          outputTokens: 50,
          thinkingSummary: 'Patched remaining table borders cleanly.',
        },
      ],
    }

    // 1. Direct ABP `team_activity` path
    const res1 = await emitTeamworkSubagentMilestones({
      projectId: 'prj_8b829145-6c2',
      snapshot,
      emittedKeys: new Set<string>(),
      client: {
        postEvent: async (_pid, input) => {
          PostAgentEventInputSchema.parse(input)
          events.push(input)
        },
      },
    })

    expect(res1.emitted).toBe(5)
    const summaries = events.map((e) => (e.payload.kind === 'team_activity' ? e.payload.summary : ''))
    const labels = events.map((e) => (e.payload.kind === 'team_activity' ? e.payload.agentLabel : ''))
    const roles = events.map((e) => (e.payload.kind === 'team_activity' ? e.payload.agentRole : ''))

    expect(labels).toEqual(['质量复核专员', '质量核验专员', '文档精修专员', '质量复核专员', '文档精修专员'])
    expect(roles).toEqual(['质量复核专员', '质量核验专员', '文档精修专员', '质量复核专员', '文档精修专员'])
    expect(summaries[0]).toBe('质量复核专员 已完成协同子任务')
    expect(summaries[1]).toBe('质量核验专员 正在查阅参考文稿…')
    expect(summaries[2]).toBe('文档精修专员 已完成子任务：已清理冗余占位行并完成终稿格式统一')

    // Zero raw English thought leaks or harsh internal codenames anywhere in serialized payloads
    const serialized = JSON.stringify(events)
    expect(serialized).not.toMatch(/Verification confirms|boundaries of|Removed ghost|red-team-breaker|blue_team_patcher|红队|拆台|破坏官|修改官|审核官/)

    // 2. Team-event relay path (`swarm_board_post` + `background_tasks`) also scrubs harsh codenames
    const res2 = await emitTeamworkSubagentMilestones({
      projectId: 'prj_8b829145-6c2',
      snapshot,
      emittedKeys: new Set<string>(),
      client: {
        postTeamEvent: async (_pid, ev) => {
          teamEvents.push(ev)
        },
      },
    })
    expect(res2.emitted).toBe(5)
    const teamSerialized = JSON.stringify(teamEvents)
    expect(teamSerialized).not.toMatch(/Verification confirms|boundaries of|Removed ghost|red-team-breaker|blue_team_patcher|红队|拆台|破坏官|修改官|审核官/)
    expect(teamSerialized).toContain('质量复核专员')
    expect(teamSerialized).toContain('质量核验专员')
    expect(teamSerialized).toContain('文档精修专员')
  })
})
