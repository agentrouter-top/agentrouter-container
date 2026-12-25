// Atomic Element: Visual Workflow Steps Diagram (`web/kit/elements/workflow-steps.js`).
// Sleek connected horizontal step strip for empty/zero-file onboarding & stage visualization.
// Pure-data, framework-free, recipe-agnostic DOM primitive. Strictly createElement + textContent ONLY.

/**
 * Render a connected horizontal step diagram.
 * @param {object} opts
 * @param {Array<{ no?: string, label: string, state?: 'default'|'active'|'done' }>} opts.steps
 * @param {string} [opts.id]
 * @param {string} [opts.className]
 * @param {string} [opts.ariaLabel]
 * @param {Document} [opts.doc]
 */
export function createWorkflowSteps({
  steps = [],
  id = '',
  className = '',
  ariaLabel = '工作流程',
  doc = typeof document !== 'undefined' ? document : null,
} = {}) {
  if (!doc) return null
  const list = Array.isArray(steps) ? steps.filter(Boolean) : []

  const wrap = doc.createElement('div')
  wrap.className = `kit-workflow-steps${className ? ` ${className}` : ''}`
  if (id) wrap.id = id
  if (ariaLabel) wrap.setAttribute('aria-label', ariaLabel)

  list.forEach((step, idx) => {
    const stateCls =
      step.state === 'active' ? ' is-active' : step.state === 'done' ? ' is-done' : ''
    const node = doc.createElement('div')
    node.className = `kit-wf-step${stateCls}`

    const noEl = doc.createElement('span')
    noEl.className = 'kit-wf-no'
    noEl.textContent = String(step.no ?? String(idx + 1).padStart(2, '0'))

    const lblEl = doc.createElement('span')
    lblEl.className = 'kit-wf-label'
    lblEl.textContent = String(step.label ?? '')

    node.append(noEl, lblEl)
    wrap.appendChild(node)

    if (idx < list.length - 1) {
      const arrow = doc.createElement('span')
      arrow.className = 'kit-wf-arrow'
      arrow.setAttribute('aria-hidden', 'true')
      arrow.textContent = '→'
      wrap.appendChild(arrow)
    }
  })

  return wrap
}
