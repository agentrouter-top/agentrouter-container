// Data-driven Recipe Work Mode normalization & resolution (zero hardcoded site/recipe switches).

export const WORK_MODE_COST_META = Object.freeze({
  light: Object.freeze({ label: '轻消耗', tone: 'light' }),
  standard: Object.freeze({ label: '标准', tone: 'standard' }),
  intensive: Object.freeze({ label: '高并发·推荐月卡', tone: 'intensive' }),
})

export const WORK_MODE_POLICY_LABELS = Object.freeze({
  readonly_first: '只读优先',
  approval_gated: '需审批确认',
})

export function normalizeWorkModeItem(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = String(raw.id || '').trim()
  const title = String(raw.title || '').trim()
  if (!id || !title) return null
  const rawCost = String(raw.costTier || 'standard').trim().toLowerCase()
  const costTier = rawCost === 'light' || rawCost === 'intensive' ? rawCost : 'standard'
  const rawPolicy = String(raw.policyHint || 'default').trim().toLowerCase()
  const policyHint =
    rawPolicy === 'readonly_first' || rawPolicy === 'approval_gated' ? rawPolicy : 'default'
  const rawCollab = String(raw.defaultCollabMode || '').trim().toLowerCase()
  const defaultCollabMode =
    rawCollab === 'swarm' || rawCollab === 'teamwork' ? rawCollab : undefined
  return {
    id,
    title,
    subtitle: String(raw.subtitle || '').trim(),
    skillName: String(raw.skillName || id).trim(),
    costTier,
    policyHint,
    ...(defaultCollabMode ? { defaultCollabMode } : {}),
    isDefault: Boolean(raw.isDefault),
  }
}

export function resolveRecipeWorkModes(definition = null, me = null) {
  const candidates = [
    definition?.workModes,
    me?.workModes,
    me?.recipe?.workModes,
  ]
  const rawList = candidates.find((c) => Array.isArray(c) && c.length > 0) || []
  const seen = new Set()
  const out = []
  for (const item of rawList) {
    const norm = normalizeWorkModeItem(item)
    if (!norm || seen.has(norm.id)) continue
    seen.add(norm.id)
    out.push(norm)
  }
  return out
}

export function resolveDefaultWorkModeId(modes = [], me = null) {
  if (!Array.isArray(modes) || modes.length === 0) return null
  const hint = String(me?.defaultWorkModeId || '').trim()
  if (hint && modes.some((m) => m && m.id === hint)) return hint
  const def = modes.find((m) => m && m.isDefault)
  return (def || modes[0])?.id || null
}

export function resolveEffectiveWorkMode(
  modes = [],
  { activeProject = null, selectedWorkModeId = null } = {},
) {
  if (!Array.isArray(modes) || modes.length === 0) return null
  const projectModeId = String(activeProject?.activeWorkMode || activeProject?.workModeId || '').trim()
  if (projectModeId) {
    const hit = modes.find((m) => m.id === projectModeId)
    if (hit) return hit
  }
  const pickedId = String(selectedWorkModeId || '').trim()
  if (pickedId) {
    const hit = modes.find((m) => m.id === pickedId)
    if (hit) return hit
  }
  const defaultId = resolveDefaultWorkModeId(modes)
  return modes.find((m) => m.id === defaultId) || modes[0] || null
}

export function getWorkModeCostMeta(costTier) {
  return WORK_MODE_COST_META[costTier] || WORK_MODE_COST_META.standard
}

export function getWorkModePolicyLabel(policyHint) {
  return WORK_MODE_POLICY_LABELS[policyHint] || ''
}

export function extractWorkModeIdFromEvent(ev) {
  const p = ev?.payload
  if (!p || typeof p !== 'object') return null
  const kind = String(p.kind || '').trim().toLowerCase()
  const stageId = String(p.stageId || '').trim().toLowerCase()
  const evType = String(p.meta?.eventType || '').trim().toLowerCase()
  const isSwitch =
    stageId === 'work_mode.switched' ||
    evType === 'mode_switched' ||
    kind === 'mode_switched' ||
    kind === 'work_mode_switched'
  if (!isSwitch) return null
  const next = String(p.meta?.workModeId || p.workModeId || p.activeWorkMode || p.toWorkMode || '').trim()
  return next || null
}
