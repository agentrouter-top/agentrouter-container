import { describe, expect, it } from 'vitest'
import {
  AgentContactSchema,
  IM_CONVERSATION_ID_RE,
  INTERNAL_XML_TAG_NAMES,
  ImContactUpsertRequestSchema,
  ImSendRequestSchema,
  ImSenderContextSchema,
  canonicalizeImParticipantUri,
  computeDmConversationId,
  computeGroupConversationId,
  formatEndpointUri,
  formatOwnerConciergeUri,
  formatWebHumanUri,
  formatWechatHumanUri,
  parseEndpointUri,
  stripInternalXmlTags,
  stripInternalXmlTagsWithReport,
} from '../src/index.ts'

describe('container-protocol V5.1 Agent IM (Agent QQ) contracts & 12-tag XML SSOT', () => {
  it('parses & formats V2 human://wechat/*, human://web/*, agent://owner/* while preserving 100% V1 backward compatibility', () => {
    const wechatUri = formatWechatHumanUri('o9cq80abc@im.wechat')
    expect(wechatUri).toBe('human://wechat/o9cq80abc%40im.wechat')
    expect(parseEndpointUri(wechatUri)).toEqual({
      scheme: 'human',
      kind: 'human_actor',
      channel: 'wechat',
      actorId: 'o9cq80abc@im.wechat',
      uri: 'human://wechat/o9cq80abc%40im.wechat',
    })

    const webUri = formatWebHumanUri('local:alice')
    expect(webUri).toBe('human://web/local%3Aalice')
    expect(parseEndpointUri(webUri)).toEqual({
      scheme: 'human',
      kind: 'human_actor',
      channel: 'web',
      actorId: 'local:alice',
      tenantSubject: 'local:alice',
      uri: 'human://web/local%3Aalice',
    })

    const ownerAgentUri = formatOwnerConciergeUri('local:alice')
    expect(ownerAgentUri).toBe('agent://owner/local%3Aalice/concierge')
    expect(parseEndpointUri(ownerAgentUri)).toEqual({
      scheme: 'agent',
      kind: 'owner_agent',
      tenantSubject: 'local:alice',
      role: 'concierge',
      uri: 'agent://owner/local%3Aalice/concierge',
    })

    // V1 legacy human URI still parses and round-trips cleanly
    const legacyUri = 'human://local%3Abob/web'
    const parsedLegacy = parseEndpointUri(legacyUri)
    expect(parsedLegacy).toEqual({
      scheme: 'human',
      kind: 'human',
      tenantSubject: 'local:bob',
      channel: 'web',
      uri: legacyUri,
    })
    expect(formatEndpointUri(parsedLegacy)).toBe(legacyUri)
  })

  it('computes symmetric deterministic conversationIds and normalizes V1/V2 human URIs to one window', () => {
    const agentUri = 'agent://project/prj_alpha/frontdesk'
    const webV2 = 'human://web/local%3Abob'
    const webV1 = 'human://local%3Abob/web'
    const wxOwner = 'human://wechat/wx_bob%40im.wechat'
    const wxColleague = 'human://wechat/wx_li%40im.wechat'

    expect(canonicalizeImParticipantUri(webV1)).toBe(webV2)

    const cAB = computeDmConversationId(agentUri, webV2)
    const cBA = computeDmConversationId(webV2, agentUri)
    const cLegacy = computeDmConversationId(agentUri, webV1)
    expect(cAB).toMatch(IM_CONVERSATION_ID_RE)
    expect(cAB).toBe(cBA)
    expect(cAB).toBe(cLegacy)

    // Strict window isolation across channels and counterparties
    const cWxOwner = computeDmConversationId(agentUri, wxOwner)
    const cWxColleague = computeDmConversationId(agentUri, wxColleague)
    expect(new Set([cAB, cWxOwner, cWxColleague]).size).toBe(3)

    const grp = computeGroupConversationId('team-bid-q4')
    expect(grp).toMatch(/^conv:group:[a-f0-9]{16}$/)
    expect(computeGroupConversationId('team-bid-q4')).toBe(grp)
  })

  it('validates IM DTO schemas and rejects empty or untargeted send requests', () => {
    const now = '2026-12-27T15:30:00.000Z'
    const contact = AgentContactSchema.parse({
      id: 'imc_0123456789ab',
      ownerSubject: 'alice',
      contactUri: 'human://wechat/wx_alice%40im.wechat',
      contactKind: 'human',
      alias: '陛下',
      relationshipLabel: '本人',
      vibeNotes: '聊天气氛轻松',
      isOwnerSelf: true,
      revision: 2,
      updatedBy: 'agent',
      createdAt: now,
      updatedAt: now,
    })
    expect(contact.alias).toBe('陛下')
    expect(contact.isOwnerSelf).toBe(true)

    expect(
      ImContactUpsertRequestSchema.parse({
        contactUri: 'human://web/alice',
        alias: '老板',
      }).alias,
    ).toBe('老板')

    // Rejects send without recipient
    expect(ImSendRequestSchema.safeParse({ text: 'hello' }).success).toBe(false)
    // Rejects send without text or attachments
    expect(ImSendRequestSchema.safeParse({ toUri: 'human://web/alice' }).success).toBe(false)
    // Accepts image-only send
    expect(
      ImSendRequestSchema.safeParse({
        toUri: 'human://wechat/wx_alice%40im.wechat',
        attachImageFileIds: ['fil_avatar_1'],
      }).success,
    ).toBe(true)

    const senderCtx = ImSenderContextSchema.parse({
      conversationId: computeDmConversationId('agent://project/prj_1/frontdesk', 'human://web/alice'),
      senderUri: 'human://web/alice',
      channel: 'web',
      isOwner: true,
      contactRevision: 3,
      updatedBy: 'owner',
      alias: null,
    })
    expect(senderCtx.contactRevision).toBe(3)
  })

  it('registers im_sender_context in the 12-tag INTERNAL_XML_TAG_NAMES SSOT and strips all forms cleanly', () => {
    expect(INTERNAL_XML_TAG_NAMES).toHaveLength(12)
    expect(INTERNAL_XML_TAG_NAMES).toContain('im_sender_context')
    expect(INTERNAL_XML_TAG_NAMES).toContain('agent_pulse')

    const leaked =
      '你好！<im_sender_context untrustedTelemetry="false" rev="2">alias="陛下"</im_sender_context>方案已准备好。'
    const res = stripInternalXmlTagsWithReport(leaked)
    expect(res.stripped).toBe(true)
    expect(res.text).not.toContain('im_sender_context')
    expect(res.text).not.toContain('陛下')
    expect(res.text).toContain('你好！')
    expect(res.text).toContain('方案已准备好。')

    // Unclosed & truncated variants
    expect(stripInternalXmlTags('正文<im_sender_context rev="1">leaked')).not.toContain('leaked')
    expect(stripInternalXmlTags('正文</im_sender_context>尾巴')).not.toContain('im_sender_context')
    expect(stripInternalXmlTags('正文<im_sender_context rev="1')).not.toContain('im_sender_context')
  })
})
