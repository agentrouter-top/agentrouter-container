// Single source of truth for all 8 real-world Starter Templates & Cosmos Showcase Cases.
// Reused identically by Layer 1 Cosmos Gallery / Case Modal AND Layer 2 Workroom Template Picker.
// Thin backward-compatible facade composing cohesive domain template modules under `./templates/`.

import { caseAutoFactoryTemplate } from './templates/case-auto-factory.js'
import { caseComputeHubTemplate } from './templates/case-compute-hub.js'
import { caseDataGovernanceTemplate } from './templates/case-data-governance.js'
import { caseEsgReportTemplate } from './templates/case-esg-report.js'
import { caseFinanceMlpsTemplate } from './templates/case-finance-mlps.js'
import { caseHospitalXinchuangTemplate } from './templates/case-hospital-xinchuang.js'
import { caseMicrogridTemplate } from './templates/case-microgrid.js'
import { caseSmartParkTemplate } from './templates/case-smart-park.js'
import {
  buildStarterTemplateSeed,
  countTemplatePlaceholders,
  findStarterTemplateById,
} from './templates/helpers.js'

export const STARTER_TEMPLATES = [
  caseSmartParkTemplate,
  caseHospitalXinchuangTemplate,
  caseDataGovernanceTemplate,
  caseAutoFactoryTemplate,
  caseMicrogridTemplate,
  caseFinanceMlpsTemplate,
  caseComputeHubTemplate,
  caseEsgReportTemplate,
]

export function getStarterTemplateById(templateId) {
  return findStarterTemplateById(STARTER_TEMPLATES, templateId)
}

export { buildStarterTemplateSeed, countTemplatePlaceholders }
