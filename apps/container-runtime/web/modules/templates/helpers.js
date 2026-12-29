// Pure lookup, placeholder counting, and atomic seed helpers for Starter Templates.

const PLACEHOLDER_SLOT_REGEX = /\[(?:待替换|待确认)[：:][^\]\n]{1,120}\]/g

export function findStarterTemplateById(templates, templateId) {
  const normalized = String(templateId || '').trim()
  return templates.find((t) => t.id === normalized) || null
}

export function countTemplatePlaceholders(markdown) {
  const matches = String(markdown || '').match(PLACEHOLDER_SLOT_REGEX)
  return matches ? matches.length : 0
}

export function buildStarterTemplateSeed(template) {
  if (!template) return null
  return {
    templateId: template.id,
    templateTitle: template.title,
    filename: template.filename,
    contentMarkdown: template.contentMarkdown,
    openingMessage: template.openingMessage,
    versionLabel: template.versionLabel || 'v0.1',
  }
}
