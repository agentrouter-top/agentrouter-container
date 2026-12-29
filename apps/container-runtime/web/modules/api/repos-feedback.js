// V5 Engineering Repo README, Versions, Zero-File Creation & Experience Feedback API helpers.

import { apiFetchWithRetry, generateIdempotencyKey, pickRetryOpts } from './http-core.js'

// ---- Engineering Repo README, Versions & Zero-File Creation ----

export async function listEngineeringRepos(opts = {}) {
  const res = await apiFetchWithRetry('/api/projects', pickRetryOpts(opts))
  const rawList = Array.isArray(res?.projects) ? res.projects : []
  const projects = rawList.map((proj) => ({
    ...proj,
    fileCount: Number.isFinite(Number(proj?.fileCount)) ? Math.max(0, Number(proj.fileCount)) : 0,
    hasReadme: Boolean(proj?.hasReadme),
    latestVersion: typeof proj?.latestVersion === 'string' && proj.latestVersion ? proj.latestVersion : 'v0.1',
    primaryDocFileId: proj?.primaryDocFileId || null,
    primaryDocFilename: proj?.primaryDocFilename || null,
  }))
  return {
    ...res,
    projects,
  }
}

export async function createZeroFileProject(
  {
    title,
    kind,
    initReadme,
    description,
    initialPrompt,
    workflowMode = 'direct',
    intakeData = {},
    mountedVaultProfileId,
  } = {},
  opts = {},
) {
  const isChat = kind === 'chat'
  const cleanTitle = String(title || '').trim() || (isChat ? '新对话' : '未命名项目')
  return apiFetchWithRetry('/api/projects', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: cleanTitle,
      ...(kind ? { kind } : {}),
      ...(isChat
        ? { initReadme: false }
        : initReadme !== undefined
          ? { initReadme: Boolean(initReadme) }
          : { zeroFile: true }),
      ...(description && String(description).trim()
        ? { description: String(description).trim() }
        : {}),
      ...(initialPrompt && String(initialPrompt).trim()
        ? { initialPrompt: String(initialPrompt).trim() }
        : {}),
      workflowMode,
      intakeData: {
        entry: isChat ? 'blank_project' : 'zero_file',
        ...(intakeData && typeof intakeData === 'object' ? intakeData : {}),
      },
      ...(mountedVaultProfileId ? { mountedVaultProfileId } : {}),
    }),
    ...pickRetryOpts(opts),
  })
}

export async function getProjectReadme(projectId, opts = {}) {
  return apiFetchWithRetry(
    `/api/projects/${encodeURIComponent(projectId)}/readme`,
    pickRetryOpts(opts),
  )
}

export async function updateProjectReadme(projectId, body = {}, opts = {}) {
  const payload = {
    markdown: String(body?.markdown ?? ''),
    ...(body?.version ? { version: String(body.version) } : {}),
    ...(body?.summary ? { summary: String(body.summary) } : {}),
    ...(body?.createSnapshot !== undefined
      ? { createSnapshot: Boolean(body.createSnapshot) }
      : {}),
  }
  return apiFetchWithRetry(`/api/projects/${encodeURIComponent(projectId)}/readme`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    ...pickRetryOpts(opts),
  })
}

export async function getProjectVersions(projectId, opts = {}) {
  return apiFetchWithRetry(
    `/api/projects/${encodeURIComponent(projectId)}/versions`,
    pickRetryOpts(opts),
  )
}

export async function getProjectVersionDiff(
  projectId,
  versionId,
  compareToOrOpts = undefined,
  maybeOpts = {},
) {
  const isOptsObj = Boolean(compareToOrOpts && typeof compareToOrOpts === 'object')
  const compareTo = isOptsObj ? compareToOrOpts.compareTo : compareToOrOpts
  const opts = isOptsObj ? compareToOrOpts : maybeOpts
  const qs = compareTo ? `?compareTo=${encodeURIComponent(String(compareTo))}` : ''
  return apiFetchWithRetry(
    `/api/projects/${encodeURIComponent(projectId)}/versions/${encodeURIComponent(versionId)}/diff${qs}`,
    pickRetryOpts(opts),
  )
}

export async function restoreProjectVersion(projectId, versionId, opts = {}) {
  return apiFetchWithRetry(
    `/api/projects/${encodeURIComponent(projectId)}/versions/${encodeURIComponent(versionId)}/restore`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      ...pickRetryOpts(opts),
    },
  )
}

// ---- Feedback & Inline 1-5 Experience Rating ----

export async function submitExperienceRating(
  { projectId, rating, comment, trigger = 'milestone_idle', idempotencyKey } = {},
  opts = {},
) {
  const numericRating = Number(rating)
  if (!Number.isInteger(numericRating) || numericRating < 1 || numericRating > 5) {
    const err = new Error('评分必须为 1 到 5 的整数')
    err.status = 400
    err.code = 'invalid_rating'
    err.error = 'invalid_rating'
    throw err
  }
  const cleanComment = typeof comment === 'string' ? comment.trim() : ''
  return apiFetchWithRetry('/api/feedback/rating', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(projectId ? { projectId } : {}),
      rating: numericRating,
      ...(cleanComment ? { comment: cleanComment } : {}),
      ...(trigger ? { trigger } : {}),
      idempotencyKey: idempotencyKey || generateIdempotencyKey('rate'),
    }),
    ...pickRetryOpts(opts),
  })
}

export async function submitUserFeedback(
  {
    projectId,
    category = 'ux_friction',
    severity = 'medium',
    summary,
    suggestedFix,
    context,
    rating,
    idempotencyKey,
  } = {},
  opts = {},
) {
  const cleanSummary = String(summary || '').trim()
  if (!cleanSummary) {
    const err = new Error('请填写反馈摘要')
    err.status = 400
    err.code = 'invalid_feedback_summary'
    err.error = 'invalid_feedback_summary'
    throw err
  }
  const body = {
    ...(projectId ? { projectId } : {}),
    category,
    severity,
    summary: cleanSummary,
    ...(suggestedFix && String(suggestedFix).trim()
      ? { suggestedFix: String(suggestedFix).trim() }
      : {}),
    ...(context !== undefined ? { context } : {}),
    ...(rating !== undefined && rating !== null ? { rating: Number(rating) } : {}),
    idempotencyKey: idempotencyKey || generateIdempotencyKey('fbk'),
  }
  return apiFetchWithRetry('/api/feedback', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    ...pickRetryOpts(opts),
  })
}

export async function listFeedbackInbox(query = {}, opts = {}) {
  const qs = new URLSearchParams()
  const fields = ['limit', 'offset', 'category', 'source', 'severity', 'projectId', 'minRating', 'maxRating']
  for (const key of fields) {
    const val = query?.[key]
    if (val !== undefined && val !== null && val !== '') {
      qs.set(key, String(val))
    }
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return apiFetchWithRetry(`/api/feedback${suffix}`, pickRetryOpts(opts))
}
