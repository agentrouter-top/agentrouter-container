import { describe, expect, it } from 'vitest'
import {
  CreateProjectInputSchema,
  GetProjectResponseSchema,
  ListProjectsQuerySchema,
  PROJECT_KINDS,
  ProjectKindSchema,
  ProjectSchema,
  PromoteProjectInputSchema,
  resolveProjectKind,
} from '../src/index.ts'

describe('Route C Project.kind & Bridge Discovery Protocol Schemas', () => {
  it('defines ProjectKindSchema (main | chat | space) and defaults ProjectSchema.kind to space', () => {
    expect(PROJECT_KINDS).toEqual(['main', 'chat', 'space'])
    expect(ProjectKindSchema.parse('main')).toBe('main')
    expect(ProjectKindSchema.parse('chat')).toBe('chat')
    expect(ProjectKindSchema.parse('space')).toBe('space')
    expect(() => ProjectKindSchema.parse('thread')).toThrow()

    const now = '2026-12-30T08:00:00.000Z'
    const legacy = ProjectSchema.parse({
      id: 'prj_legacy_1',
      containerId: 'generic-workspace-v1',
      subject: 'usr_alice',
      title: 'Legacy Space',
      status: 'open',
      createdAt: now,
      updatedAt: now,
    })
    expect(legacy.kind).toBe('space')
    expect(resolveProjectKind(legacy)).toBe('space')

    const main = ProjectSchema.parse({
      id: 'prj_main_1',
      containerId: 'generic-workspace-v1',
      subject: 'usr_alice',
      title: '主助理',
      kind: 'main',
      status: 'open',
      createdAt: now,
      updatedAt: now,
    })
    expect(main.kind).toBe('main')
    expect(resolveProjectKind(main)).toBe('main')
  })

  it('supports zero-form chat creation while requiring title for space and rejecting kind=main', () => {
    const zeroFormChat = CreateProjectInputSchema.parse({ kind: 'chat' })
    expect(zeroFormChat.kind).toBe('chat')
    expect(zeroFormChat.title).toBe('新对话')

    const titledChat = CreateProjectInputSchema.parse({ kind: 'chat', title: '核对合同条款' })
    expect(titledChat.kind).toBe('chat')
    expect(titledChat.title).toBe('核对合同条款')

    const space = CreateProjectInputSchema.parse({ title: '华东投标空间' })
    expect(space.kind).toBe('space')
    expect(space.title).toBe('华东投标空间')

    expect(() => CreateProjectInputSchema.parse({ kind: 'space' })).toThrow()
    expect(() => CreateProjectInputSchema.parse({ title: '   ' })).toThrow()
    expect(() => CreateProjectInputSchema.parse({ kind: 'main', title: '主助理' })).toThrow()
  })

  it('validates PromoteProjectInputSchema, ListProjectsQuerySchema, and GetProjectResponseSchema', () => {
    expect(PromoteProjectInputSchema.parse({})).toEqual({})
    expect(PromoteProjectInputSchema.parse({ title: 'Q4 预算专题', description: '全集团汇总' })).toEqual({
      title: 'Q4 预算专题',
      description: '全集团汇总',
    })
    expect(() => PromoteProjectInputSchema.parse({ title: '   ' })).toThrow()

    const query = ListProjectsQuerySchema.parse({
      status: ['open', 'in_progress'],
      kind: ['main', 'space'],
      hasPendingWork: true,
      limit: 50,
    })
    expect(query.kind).toEqual(['main', 'space'])
    expect(query.hasPendingWork).toBe(true)

    const now = '2026-12-30T08:00:00.000Z'
    const res = GetProjectResponseSchema.parse({
      project: {
        id: 'prj_main_fetch',
        containerId: 'generic-workspace-v1',
        subject: 'usr_alice',
        title: '主助理',
        kind: 'main',
        status: 'open',
        createdAt: now,
        updatedAt: now,
      },
    })
    expect(res.project.id).toBe('prj_main_fetch')
    expect(res.project.kind).toBe('main')
  })
})
