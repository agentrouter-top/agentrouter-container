import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type {
  EventPayload,
  ProjectEvent,
  SandboxArea,
  SandboxFile,
} from '@agentrouter-top/container-protocol'
import {
  buildXlsxWorkbookBuffer,
  exportRowsToCsvBytes,
  type CsvCellInput,
  type XlsxCellInput,
  type XlsxSheetInput,
} from '../../web/modules/sheet-ooxml.js'
import {
  buildReconciliationModel,
  formatFenToYuan,
  type ReconciliationModel,
} from '../../web/modules/sheet-reconcile.js'
import type { SandboxStorage } from '../storage.ts'

export const FINANCE_AGENT_INSTRUCTIONS_MD = `# 企业财务与报销对账协同工作规范 (SKILL.md)

你是 **企业财务与报销对账空间 (finance-copilot-v1)** 的多智能体协同团队，由 4 位专业财务角色组成，围绕银行流水、报销与发票台账、企业财务规则库与审计级交付工作簿开展严谨协作。

## 1. 团队角色与职责分工

1. **对账主控 (\`reconciliation_lead\` · 主控)**
   - 统筹银行流水明细、报销与发票台账的跨表自动勾稽匹配与汇总口径。
   - 核验借贷方向、会计期间（如 \`2026-12\`）与总账差额，输出管理层可直接审阅的对账结论摘要。
2. **票据合规审校 (\`invoice_tax_auditor\` · 审校 · 可质检打回)**
   - 严格排查重复报销与重复发票号码（\`duplicate\`）、增值税率适用与税额勾稽异常（\`tax_mismatch\`）、无票支出及缺失凭证（\`missing_voucher\`）。
   - 对现代服务业（咨询、技术服务、云服务、餐饮、物业、宽带、快递等通常适用 6% 税率）误按 13% 申报的情况发出明确质检风险提示。
3. **资金流水核验 (\`treasury_flow_analyst\` · 流水)**
   - 核查银行实际付款与报销入账金额差额（\`amount_diff\`）、未入账银行手续费、跨期截止风险与大额整笔支出（\`cutoff_or_threshold\`）。
   - 明确区分银行未达账项、尾差/多付、跨期付款与需补充回单的资金项。
4. **财务报告编审 (\`financial_controller\` · 编审)**
   - 根据核验结论编制可审计的月度对账备忘录、暂估/调账会计分录（借/贷科目与精确分位金额）及归档工作簿说明。

## 2. 强制计算与合规准则

- **分位整数精度**：所有金额计算必须保持精确到 **分**（\`1 元 = 100 分\`），严禁使用浮点近似四舍五入掩盖差额；对外展示保留两位小数（如 \`¥156,191.30\`、\`+¥16,280.00\`）。
- **五类核心异常规则**：
  1. \`duplicate\`（重复报销/重复发票）：相同发票号码多次申报，或同主体同日同金额无独立有效发票重复提交。
  2. \`tax_mismatch\`（税率/税额异常）：\`不含税金额 + 税额 ≠ 含税金额\`、税率计算偏差，或现代服务业适用税率明显错配（如 6% 服务类按 13% 申报）。
  3. \`amount_diff\`（流水与发票金额差额）：银行实付金额与对应报销发票金额存在差额。
  4. \`missing_voucher\`（无票支出/缺失凭证）：银行有资金流出但无对应发票/报销单，或报销记录缺少有效发票号码。
  5. \`cutoff_or_threshold\`（跨期或大额整笔风险）：交易日期跨出本期会计期间、流水与票据间隔超过 5 天截止窗口，或单笔 \`≥ ¥10,000\` 且为整千元的大额资金支出。
- **零幻觉证据链**：每项结论必须引用具体单号（如 \`BNK-202612-013\`、\`INV-202612-015\`）、对方户名、精确金额与对应规则依据；不得捏造未在台账或财务资料库中出现的发票号或合同条款。
- **标注驱动审阅**：支持审校人员在表格中通过 \`标记待核\`（\`verify_fact\`）、\`异常风险\`（\`flag_risk\`）、\`需调账\`（\`revise\`）、\`补票据凭证\`（\`need_evidence\`）、\`核对无误\`（\`approve\`）提交行级上下文；收到待核明细后，应逐项给出原因核查结论与建议调账分录。
`

export interface FinanceStarterBankRow {
  rowId: string
  date: string
  counterparty: string
  summary: string
  category: string
  amountFen: number
  accountName: string
  remark: string
}

export interface FinanceStarterInvoiceRow {
  rowId: string
  date: string
  counterparty: string
  summary: string
  category: string
  amountFen: number
  exclTaxFen: number
  taxFen: number
  taxRate: string
  invoiceNo: string
  submitter: string
}

function fenToYuanNumericString(fen: number): string {
  const neg = fen < 0
  const abs = Math.abs(Math.round(fen))
  const yuan = Math.trunc(abs / 100)
  const rem = String(abs % 100).padStart(2, '0')
  return `${neg ? '-' : ''}${yuan}.${rem}`
}

function fenToYuanNumber(fen: number): number {
  return Number(fenToYuanNumericString(fen))
}

const STARTER_BANK_HEADERS = [
  '流水号',
  '交易日期',
  '对方户名',
  '摘要',
  '费用科目',
  '支出金额',
  '付款账户',
  '备注',
] as const

const STARTER_INVOICE_HEADERS = [
  '报销单号',
  '报销日期',
  '收款方',
  '费用说明',
  '费用科目',
  '含税金额',
  '不含税金额',
  '税额',
  '税率',
  '发票号码',
  '报销人',
] as const

const STARTER_BANK_ITEMS: FinanceStarterBankRow[] = [
  {
    rowId: 'BNK-202612-001',
    date: '2026-12-02',
    counterparty: '阿里云计算有限公司',
    summary: '华东生产集群12月云主机及对象存储账单',
    category: '云服务费',
    amountFen: 1_280_000,
    accountName: '招行上海基本户 6214****8801',
    remark: '月度自动扣款',
  },
  {
    rowId: 'BNK-202612-002',
    date: '2026-12-04',
    counterparty: '申通物业管理有限公司',
    summary: '华东运营中心12月办公物业及能源分摊',
    category: '物业管理费',
    amountFen: 965_000,
    accountName: '招行上海基本户 6214****8801',
    remark: '银企直联付款',
  },
  {
    rowId: 'BNK-202612-003',
    date: '2026-12-05',
    counterparty: '京东企业购平台',
    summary: '办公耗材及财务档案柜采购',
    category: '办公设备耗材',
    amountFen: 348_650,
    accountName: '招行上海基本户 6214****8801',
    remark: '企业集采订单',
  },
  {
    rowId: 'BNK-202612-004',
    date: '2026-12-06',
    counterparty: '中国电信上海分公司',
    summary: '华东职场专线宽带及客服语音月租',
    category: '通信宽带费',
    amountFen: 420_000,
    accountName: '招行上海基本户 6214****8801',
    remark: '对公托收',
  },
  {
    rowId: 'BNK-202612-005',
    date: '2026-12-09',
    counterparty: '携程商旅信息技术有限公司',
    summary: '华东销售团队12月上旬差旅机票及酒店结算',
    category: '差旅费',
    amountFen: 684_200,
    accountName: '招行上海基本户 6214****8801',
    remark: '商旅月结',
  },
  {
    rowId: 'BNK-202612-006',
    date: '2026-12-10',
    counterparty: '顺丰速运有限公司',
    summary: '客户合同及发票寄递月结快递费',
    category: '快递物流费',
    amountFen: 192_480,
    accountName: '招行上海基本户 6214****8801',
    remark: '月结账户结算',
  },
  {
    rowId: 'BNK-202612-007',
    date: '2026-12-12',
    counterparty: '杭州微盟科技有限公司',
    summary: '华东渠道SCRM系统季度订阅服务费',
    category: '软件服务费',
    amountFen: 1_560_000,
    accountName: '招行上海基本户 6214****8801',
    remark: '合同分期付款',
  },
  {
    rowId: 'BNK-202612-008',
    date: '2026-12-14',
    counterparty: '苏宁易购企业采购',
    summary: '会议室高清显示终端采购',
    category: '电子设备采购',
    amountFen: 845_000,
    accountName: '招行上海基本户 6214****8801',
    remark: '固定资产备品',
  },
  {
    rowId: 'BNK-202612-009',
    date: '2026-12-15',
    counterparty: '苏州园林餐饮管理有限公司',
    summary: '苏州大客户年度复盘会商务接待餐费',
    category: '业务招待费',
    amountFen: 264_000,
    accountName: '招行上海基本户 6214****8801',
    remark: '已附接待审批单',
  },
  {
    rowId: 'BNK-202612-010',
    date: '2026-12-18',
    counterparty: '上海外服人力资源有限公司',
    summary: '12月外包驻场服务费及档案代理费',
    category: '外包服务费',
    amountFen: 2_450_000,
    accountName: '招行上海基本户 6214****8801',
    remark: '月度结算',
  },
  {
    rowId: 'BNK-202612-011',
    date: '2026-12-19',
    counterparty: '滴滴出行企业版',
    summary: '市内拜访及加班公务用车月结',
    category: '交通费',
    amountFen: 136_800,
    accountName: '招行上海基本户 6214****8801',
    remark: '企业用车账单',
  },
  {
    rowId: 'BNK-202612-012',
    date: '2026-12-20',
    counterparty: '浙江中控技术股份有限公司',
    summary: '华东机房智能门禁控制器硬件备件',
    category: '硬件采购',
    amountFen: 512_000,
    accountName: '招行上海基本户 6214****8801',
    remark: '验收后付款',
  },
  {
    rowId: 'BNK-202612-013',
    date: '2026-12-26',
    counterparty: '华东智联信息技术有限公司',
    summary: '年末系统安全加固应急交付款',
    category: '外包服务费',
    amountFen: 1_850_000,
    accountName: '招行上海基本户 6214****8801',
    remark: '供应商尚未开票',
  },
  {
    rowId: 'BNK-202612-014',
    date: '2026-12-27',
    counterparty: '招商银行上海分行营业部',
    summary: '12月跨行网银及回单柜手续费扣收',
    category: '银行手续费',
    amountFen: 42_000,
    accountName: '招行上海基本户 6214****8801',
    remark: '银行自动扣费待补凭证',
  },
  {
    rowId: 'BNK-202612-015',
    date: '2026-12-24',
    counterparty: '上海锐捷网络科技有限公司',
    summary: '核心交换机硬件模块采购尾款',
    category: '网络硬件采购',
    amountFen: 1_180_000,
    accountName: '招行上海基本户 6214****8801',
    remark: '含加急配件运保费',
  },
  {
    rowId: 'BNK-202612-016',
    date: '2026-12-22',
    counterparty: '杭州西湖宾馆',
    summary: '华东项目交付驻场差旅住宿费',
    category: '差旅费',
    amountFen: 324_000,
    accountName: '招行上海基本户 6214****8801',
    remark: '酒店对公转账',
  },
  {
    rowId: 'BNK-202612-017',
    date: '2026-12-25',
    counterparty: '上海智策企业管理咨询有限公司',
    summary: '华东区域财税合规专项咨询费',
    category: '管理咨询费',
    amountFen: 565_000,
    accountName: '招行上海基本户 6214****8801',
    remark: '专项咨询合同款',
  },
  {
    rowId: 'BNK-202612-018',
    date: '2027-01-03',
    counterparty: '江苏云启物流有限公司',
    summary: '年末华东仓调拨干线运输结算款',
    category: '仓储配送费',
    amountFen: 2_000_000,
    accountName: '招行上海基本户 6214****8801',
    remark: '节后首工作日打款',
  },
]

const STARTER_INVOICE_ITEMS: FinanceStarterInvoiceRow[] = [
  {
    rowId: 'INV-202612-001',
    date: '2026-12-02',
    counterparty: '阿里云计算有限公司',
    summary: '华东生产集群12月云主机及对象存储账单',
    category: '云服务费',
    amountFen: 1_280_000,
    exclTaxFen: 1_207_547,
    taxFen: 72_453,
    taxRate: '6%',
    invoiceNo: '263120000018940101',
    submitter: '周明远',
  },
  {
    rowId: 'INV-202612-002',
    date: '2026-12-04',
    counterparty: '申通物业管理有限公司',
    summary: '华东运营中心12月办公物业及能源分摊',
    category: '物业管理费',
    amountFen: 965_000,
    exclTaxFen: 910_377,
    taxFen: 54_623,
    taxRate: '6%',
    invoiceNo: '263120000018940218',
    submitter: '陈思琪',
  },
  {
    rowId: 'INV-202612-003',
    date: '2026-12-05',
    counterparty: '京东企业购平台',
    summary: '办公耗材及财务档案柜采购',
    category: '办公设备耗材',
    amountFen: 348_650,
    exclTaxFen: 308_540,
    taxFen: 40_110,
    taxRate: '13%',
    invoiceNo: '263120000018940592',
    submitter: '陈思琪',
  },
  {
    rowId: 'INV-202612-004',
    date: '2026-12-06',
    counterparty: '中国电信上海分公司',
    summary: '华东职场专线宽带及客服语音月租',
    category: '通信宽带费',
    amountFen: 420_000,
    exclTaxFen: 396_226,
    taxFen: 23_774,
    taxRate: '6%',
    invoiceNo: '263120000018940834',
    submitter: '周明远',
  },
  {
    rowId: 'INV-202612-005',
    date: '2026-12-09',
    counterparty: '携程商旅信息技术有限公司',
    summary: '华东销售团队12月上旬差旅机票及酒店结算',
    category: '差旅费',
    amountFen: 684_200,
    exclTaxFen: 645_472,
    taxFen: 38_728,
    taxRate: '6%',
    invoiceNo: '263120000018941209',
    submitter: '林敏',
  },
  {
    rowId: 'INV-202612-006',
    date: '2026-12-10',
    counterparty: '顺丰速运有限公司',
    summary: '客户合同及发票寄递月结快递费',
    category: '快递物流费',
    amountFen: 192_480,
    exclTaxFen: 181_585,
    taxFen: 10_895,
    taxRate: '6%',
    invoiceNo: '263120000018941577',
    submitter: '陈思琪',
  },
  {
    rowId: 'INV-202612-007',
    date: '2026-12-12',
    counterparty: '杭州微盟科技有限公司',
    summary: '华东渠道SCRM系统季度订阅服务费',
    category: '软件服务费',
    amountFen: 1_560_000,
    exclTaxFen: 1_471_698,
    taxFen: 88_302,
    taxRate: '6%',
    invoiceNo: '263120000018942041',
    submitter: '周明远',
  },
  {
    rowId: 'INV-202612-008',
    date: '2026-12-14',
    counterparty: '苏宁易购企业采购',
    summary: '会议室高清显示终端采购',
    category: '电子设备采购',
    amountFen: 845_000,
    exclTaxFen: 747_788,
    taxFen: 97_212,
    taxRate: '13%',
    invoiceNo: '263120000018942615',
    submitter: '张建华',
  },
  {
    rowId: 'INV-202612-009',
    date: '2026-12-15',
    counterparty: '苏州园林餐饮管理有限公司',
    summary: '苏州大客户年度复盘会商务接待餐费',
    category: '业务招待费',
    amountFen: 264_000,
    exclTaxFen: 249_057,
    taxFen: 14_943,
    taxRate: '6%',
    invoiceNo: '263120000018943108',
    submitter: '林敏',
  },
  {
    rowId: 'INV-202612-010',
    date: '2026-12-18',
    counterparty: '上海外服人力资源有限公司',
    summary: '12月外包驻场服务费及档案代理费',
    category: '外包服务费',
    amountFen: 2_450_000,
    exclTaxFen: 2_311_321,
    taxFen: 138_679,
    taxRate: '6%',
    invoiceNo: '263120000018943782',
    submitter: '王佳宁',
  },
  {
    rowId: 'INV-202612-011',
    date: '2026-12-19',
    counterparty: '滴滴出行企业版',
    summary: '市内拜访及加班公务用车月结',
    category: '交通费',
    amountFen: 136_800,
    exclTaxFen: 129_057,
    taxFen: 7_743,
    taxRate: '6%',
    invoiceNo: '263120000018944019',
    submitter: '林敏',
  },
  {
    rowId: 'INV-202612-012',
    date: '2026-12-20',
    counterparty: '浙江中控技术股份有限公司',
    summary: '华东机房智能门禁控制器硬件备件',
    category: '硬件采购',
    amountFen: 512_000,
    exclTaxFen: 453_097,
    taxFen: 58_903,
    taxRate: '13%',
    invoiceNo: '263120000018944526',
    submitter: '张建华',
  },
  {
    rowId: 'INV-202612-013',
    date: '2026-12-24',
    counterparty: '上海锐捷网络科技有限公司',
    summary: '核心交换机硬件模块采购（未含加急运保费）',
    category: '网络硬件采购',
    amountFen: 1_120_000,
    exclTaxFen: 991_150,
    taxFen: 128_850,
    taxRate: '13%',
    invoiceNo: '263120000018944890',
    submitter: '张建华',
  },
  {
    rowId: 'INV-202612-014',
    date: '2026-12-22',
    counterparty: '杭州西湖宾馆',
    summary: '华东项目交付驻场差旅住宿费',
    category: '差旅费',
    amountFen: 324_000,
    exclTaxFen: 305_660,
    taxFen: 18_340,
    taxRate: '6%',
    invoiceNo: '263120000018945102',
    submitter: '林敏',
  },
  {
    rowId: 'INV-202612-015',
    date: '2026-12-23',
    counterparty: '杭州西湖宾馆',
    summary: '华东项目交付驻场差旅住宿费（重复提交报销）',
    category: '差旅费',
    amountFen: 324_000,
    exclTaxFen: 305_660,
    taxFen: 18_340,
    taxRate: '6%',
    invoiceNo: '263120000018945102',
    submitter: '林敏',
  },
  {
    rowId: 'INV-202612-016',
    date: '2026-12-25',
    counterparty: '上海智策企业管理咨询有限公司',
    summary: '华东区域财税合规专项咨询费（申报税率误填13%）',
    category: '管理咨询服务',
    amountFen: 565_000,
    exclTaxFen: 500_000,
    taxFen: 65_000,
    taxRate: '13%',
    invoiceNo: '263120000018945611',
    submitter: '王佳宁',
  },
  {
    rowId: 'INV-202612-017',
    date: '2026-12-29',
    counterparty: '江苏云启物流有限公司',
    summary: '年末华东仓调拨干线运输结算款',
    category: '仓储配送费',
    amountFen: 2_000_000,
    exclTaxFen: 1_886_792,
    taxFen: 113_208,
    taxRate: '6%',
    invoiceNo: '263120000018946033',
    submitter: '张建华',
  },
]

export const FINANCE_STARTER_DATASET = {
  title: '2026年12月华东运营中心月度资金与报销对账',
  periodMonth: '2026-12',
  entityName: '华东运营中心',
  bankFilename: '银行流水明细_2026-12.csv',
  invoiceFilename: '报销与发票台账_2026-12.csv',
  workbookFilename: '2026年12月华东运营中心对账工作簿.xlsx',
  bankHeaders: [...STARTER_BANK_HEADERS],
  invoiceHeaders: [...STARTER_INVOICE_HEADERS],
  bankItems: STARTER_BANK_ITEMS,
  invoiceItems: STARTER_INVOICE_ITEMS,
  expectedKpis: {
    bankCount: 18,
    invoiceCount: 17,
    bankOutflowFen: 15_619_130,
    invoiceTotalFen: 13_991_130,
    reconciledCount: 12,
    reconciledFen: 9_658_130,
    netVarianceFen: 1_628_000,
    anomalyCount: 6,
  },
} as const

function buildStarterCsvRows(): {
  bankCsvRows: CsvCellInput[][]
  invoiceCsvRows: CsvCellInput[][]
  bankRawRows: (string | number)[][]
  invoiceRawRows: (string | number)[][]
  bankXlsxRows: XlsxCellInput[][]
  invoiceXlsxRows: XlsxCellInput[][]
} {
  const bankCsvRows: CsvCellInput[][] = STARTER_BANK_ITEMS.map((item) => [
    item.rowId,
    item.date,
    item.counterparty,
    item.summary,
    item.category,
    { value: fenToYuanNumericString(item.amountFen), numeric: true },
    item.accountName,
    item.remark,
  ])

  const invoiceCsvRows: CsvCellInput[][] = STARTER_INVOICE_ITEMS.map((item) => [
    item.rowId,
    item.date,
    item.counterparty,
    item.summary,
    item.category,
    { value: fenToYuanNumericString(item.amountFen), numeric: true },
    { value: fenToYuanNumericString(item.exclTaxFen), numeric: true },
    { value: fenToYuanNumericString(item.taxFen), numeric: true },
    item.taxRate,
    item.invoiceNo,
    item.submitter,
  ])

  const bankRawRows: (string | number)[][] = [
    [...STARTER_BANK_HEADERS],
    ...STARTER_BANK_ITEMS.map((item): (string | number)[] => [
      item.rowId,
      item.date,
      item.counterparty,
      item.summary,
      item.category,
      fenToYuanNumericString(item.amountFen),
      item.accountName,
      item.remark,
    ]),
  ]

  const invoiceRawRows: (string | number)[][] = [
    [...STARTER_INVOICE_HEADERS],
    ...STARTER_INVOICE_ITEMS.map((item): (string | number)[] => [
      item.rowId,
      item.date,
      item.counterparty,
      item.summary,
      item.category,
      fenToYuanNumericString(item.amountFen),
      fenToYuanNumericString(item.exclTaxFen),
      fenToYuanNumericString(item.taxFen),
      item.taxRate,
      item.invoiceNo,
      item.submitter,
    ]),
  ]

  const bankXlsxRows: XlsxCellInput[][] = [
    [...STARTER_BANK_HEADERS],
    ...STARTER_BANK_ITEMS.map((item): XlsxCellInput[] => [
      item.rowId,
      item.date,
      item.counterparty,
      item.summary,
      item.category,
      { value: fenToYuanNumber(item.amountFen), type: 'currency' },
      item.accountName,
      item.remark,
    ]),
  ]

  const invoiceXlsxRows: XlsxCellInput[][] = [
    [...STARTER_INVOICE_HEADERS],
    ...STARTER_INVOICE_ITEMS.map((item): XlsxCellInput[] => [
      item.rowId,
      item.date,
      item.counterparty,
      item.summary,
      item.category,
      { value: fenToYuanNumber(item.amountFen), type: 'currency' },
      { value: fenToYuanNumber(item.exclTaxFen), type: 'currency' },
      { value: fenToYuanNumber(item.taxFen), type: 'currency' },
      item.taxRate,
      item.invoiceNo,
      item.submitter,
    ]),
  ]

  return { bankCsvRows, invoiceCsvRows, bankRawRows, invoiceRawRows, bankXlsxRows, invoiceXlsxRows }
}

function buildSummarySheetRows(model: ReconciliationModel): XlsxCellInput[][] {
  const { kpis } = model
  return [
    ['指标项目', '数值 / 口径', '备注说明'],
    ['对账主体', FINANCE_STARTER_DATASET.entityName, `会计期间 ${FINANCE_STARTER_DATASET.periodMonth}`],
    ['银行流水笔数', kpis.bankCount, '招行上海基本户 6214****8801 支出明细'],
    ['银行支出总额（元）', { value: fenToYuanNumber(kpis.bankOutflowFen), type: 'currency' }, `精确分值 ${kpis.bankOutflowFen} 分`],
    ['报销与发票笔数', kpis.invoiceCount, '已提交费用报销及进项发票台账'],
    ['发票/报销总额（元）', { value: fenToYuanNumber(kpis.invoiceTotalFen), type: 'currency' }, `精确分值 ${kpis.invoiceTotalFen} 分`],
    ['已平账笔数', kpis.reconciledCount, '双边金额、日期与税率均核对一致'],
    ['已平账金额（元）', { value: fenToYuanNumber(kpis.reconciledFen), type: 'currency' }, `精确分值 ${kpis.reconciledFen} 分`],
    ['未平账净差额（元）', { value: fenToYuanNumber(kpis.netVarianceFen), type: 'currency' }, '银行支出总额 - 发票/报销总额'],
    ['异常风险项数', kpis.anomalyCount, `高风险 ${kpis.highRiskCount} 项 · 中风险 ${kpis.mediumRiskCount} 项`],
  ]
}

function buildDiscrepancySheetRows(model: ReconciliationModel): XlsxCellInput[][] {
  const header: XlsxCellInput[] = [
    '差异编号',
    '单号',
    '关联单号',
    '日期',
    '对方户名',
    '异常类型',
    '风险等级',
    '银行金额（元）',
    '发票金额（元）',
    '差额（元）',
    '原因说明',
  ]
  const rows = model.discrepancies.map((d): XlsxCellInput[] => [
    d.id,
    d.rowId,
    d.partnerRowId ?? '',
    d.date,
    d.counterparty,
    d.label,
    d.severity === 'high' ? '高风险' : '中风险',
    { value: fenToYuanNumber(d.bankFen), type: 'currency' },
    { value: fenToYuanNumber(d.invoiceFen), type: 'currency' },
    { value: fenToYuanNumber(d.varianceFen), type: 'currency' },
    d.reason,
  ])
  return [header, ...rows]
}

function assertStarterReconciliationInvariants(model: ReconciliationModel): void {
  const exp = FINANCE_STARTER_DATASET.expectedKpis
  const { kpis } = model
  if (
    kpis.bankCount !== exp.bankCount ||
    kpis.invoiceCount !== exp.invoiceCount ||
    kpis.bankOutflowFen !== exp.bankOutflowFen ||
    kpis.invoiceTotalFen !== exp.invoiceTotalFen ||
    kpis.reconciledCount !== exp.reconciledCount ||
    kpis.reconciledFen !== exp.reconciledFen ||
    kpis.netVarianceFen !== exp.netVarianceFen ||
    kpis.anomalyCount !== exp.anomalyCount
  ) {
    throw new Error(
      `Starter dataset KPI invariant mismatch: got ${JSON.stringify(kpis)}, expected ${JSON.stringify(exp)}`,
    )
  }
}

export interface BuiltFinanceStarterArtifacts {
  bankCsvBytes: Uint8Array
  invoiceCsvBytes: Uint8Array
  workbookBytes: Uint8Array
  model: ReconciliationModel
  openingMessage: string
}

export async function buildFinanceStarterArtifacts(): Promise<BuiltFinanceStarterArtifacts> {
  const {
    bankCsvRows,
    invoiceCsvRows,
    bankRawRows,
    invoiceRawRows,
    bankXlsxRows,
    invoiceXlsxRows,
  } = buildStarterCsvRows()

  const bankCsvBytes = exportRowsToCsvBytes(bankCsvRows, [...STARTER_BANK_HEADERS])
  const invoiceCsvBytes = exportRowsToCsvBytes(invoiceCsvRows, [...STARTER_INVOICE_HEADERS])

  const model = buildReconciliationModel([
    {
      fileName: FINANCE_STARTER_DATASET.bankFilename,
      sheetName: '银行流水明细',
      rows: bankRawRows,
      sheetKindHint: 'bank',
    },
    {
      fileName: FINANCE_STARTER_DATASET.invoiceFilename,
      sheetName: '报销与发票台账',
      rows: invoiceRawRows,
      sheetKindHint: 'invoice',
    },
  ])
  assertStarterReconciliationInvariants(model)

  const workbookSheets: XlsxSheetInput[] = [
    {
      name: '对账汇总',
      rows: buildSummarySheetRows(model),
      colWidths: [22, 20, 42],
    },
    {
      name: '银行流水明细',
      rows: bankXlsxRows,
    },
    {
      name: '报销与发票台账',
      rows: invoiceXlsxRows,
    },
    {
      name: '对账差异清单',
      rows: buildDiscrepancySheetRows(model),
    },
  ]

  const workbookBytes = await buildXlsxWorkbookBuffer(workbookSheets)

  const { kpis } = model
  const openingMessage = [
    `**${FINANCE_STARTER_DATASET.title}**：已自动平账 **${kpis.reconciledCount} 笔**（${formatFenToYuan(kpis.reconciledFen)}）· 未平账净差额 **${formatFenToYuan(kpis.netVarianceFen, { signed: true })}** · 检出 **${kpis.anomalyCount} 项待核异常**`,
    `- **对账明细与工作簿**：\`${FINANCE_STARTER_DATASET.bankFilename}\`（${kpis.bankCount} 笔支出，${formatFenToYuan(kpis.bankOutflowFen)}）、\`${FINANCE_STARTER_DATASET.invoiceFilename}\`（${kpis.invoiceCount} 笔票据，${formatFenToYuan(kpis.invoiceTotalFen)}）、\`${FINANCE_STARTER_DATASET.workbookFilename}\``,
    `- **异常覆盖范围**：无票支出/缺失凭证、流水与发票差额、重复发票报销、6%/13% 税率异常及跨期大额整笔风险`,
    `- **下一步**：在对账工作台中筛选「仅看异常」，勾选待核流水点击 **「标记待核」**（暂存不消耗额度），再提交团队审校与调账编制。`,
  ].join('\n')

  return {
    bankCsvBytes,
    invoiceCsvBytes,
    workbookBytes,
    model,
    openingMessage,
  }
}

export interface PreparedFinanceStarterFile {
  id: string
  area: SandboxArea
  relativePath: string
  filename: string
  mimeType: string
  version: string
  bytes: number
  sha256: string
  storageRelPath: string
  isPrimaryWorkbook: boolean
}

export interface PreparedFinanceStarterBundle {
  files: PreparedFinanceStarterFile[]
  primaryFileId: string
  primaryFilename: string
  openingMessage: string
  model: ReconciliationModel
  storageRelPaths: string[]
}

export async function prepareFinanceStarterFiles(
  storage: SandboxStorage,
  subject: string,
  projectId: string,
): Promise<PreparedFinanceStarterBundle> {
  const built = await buildFinanceStarterArtifacts()
  const specs: Array<{
    area: SandboxArea
    filename: string
    mimeType: string
    data: Uint8Array
    isPrimaryWorkbook: boolean
  }> = [
    {
      area: 'inputs',
      filename: FINANCE_STARTER_DATASET.bankFilename,
      mimeType: 'text/csv; charset=utf-8',
      data: built.bankCsvBytes,
      isPrimaryWorkbook: false,
    },
    {
      area: 'inputs',
      filename: FINANCE_STARTER_DATASET.invoiceFilename,
      mimeType: 'text/csv; charset=utf-8',
      data: built.invoiceCsvBytes,
      isPrimaryWorkbook: false,
    },
    {
      area: 'deliverables',
      filename: FINANCE_STARTER_DATASET.workbookFilename,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      data: built.workbookBytes,
      isPrimaryWorkbook: true,
    },
  ]

  const files: PreparedFinanceStarterFile[] = []
  const storageRelPaths: string[] = []
  try {
    for (const spec of specs) {
      const fileId = `fil_${randomUUID().slice(0, 12)}`
      const stored = await storage.writeProjectFile({
        subject,
        projectId,
        area: spec.area,
        fileId,
        relativePath: spec.filename,
        data: spec.data,
      })
      storageRelPaths.push(stored.storageRelPath)
      files.push({
        id: fileId,
        area: spec.area,
        relativePath: spec.filename,
        filename: spec.filename,
        mimeType: spec.mimeType,
        version: 'v1',
        bytes: stored.bytes,
        sha256: stored.sha256,
        storageRelPath: stored.storageRelPath,
        isPrimaryWorkbook: spec.isPrimaryWorkbook,
      })
    }
  } catch (err) {
    for (const rel of storageRelPaths) {
      await storage.deleteStoredFile(rel).catch(() => {})
    }
    throw err
  }

  const primary = files.find((f) => f.isPrimaryWorkbook) ?? files[files.length - 1]!
  return {
    files,
    primaryFileId: primary.id,
    primaryFilename: primary.filename,
    openingMessage: built.openingMessage,
    model: built.model,
    storageRelPaths,
  }
}

function mapInsertedSandboxFile(row: Record<string, unknown>): SandboxFile {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    subject: String(row.subject),
    area: row.area as SandboxArea,
    path: String(row.path),
    filename: String(row.filename),
    mimeType: String(row.mime_type),
    bytes: Number(row.bytes),
    sha256: String(row.sha256),
    ...(row.version ? { version: String(row.version) } : {}),
    uploadedBy: row.uploaded_by as 'customer' | 'agent',
    createdAt:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  }
}

export async function seedFinanceStarterProjectFiles(options: {
  client: PoolClient
  storage?: SandboxStorage
  projectId: string
  subject: string
  prepared?: PreparedFinanceStarterBundle
  appendEvent: (
    client: PoolClient,
    projectId: string,
    actor: ProjectEvent['actor'],
    payload: EventPayload,
  ) => Promise<{ event: ProjectEvent }>
}): Promise<{
  files: SandboxFile[]
  primaryFile: SandboxFile
  openingEvent: ProjectEvent
  storageRelPaths: string[]
}> {
  let bundle = options.prepared
  if (!bundle) {
    if (!options.storage) {
      throw new Error('seedFinanceStarterProjectFiles requires either prepared bundle or storage')
    }
    bundle = await prepareFinanceStarterFiles(options.storage, options.subject, options.projectId)
  }

  const insertedFiles: SandboxFile[] = []
  let primaryFile: SandboxFile | null = null

  for (const spec of bundle.files) {
    const fileRes = await options.client.query(
      `INSERT INTO sandbox_files (
         id, project_id, subject, area, path, filename, mime_type,
         bytes, sha256, version, uploaded_by, storage_rel_path, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'agent', $11, NOW())
       RETURNING *`,
      [
        spec.id,
        options.projectId,
        options.subject,
        spec.area,
        spec.relativePath,
        spec.filename,
        spec.mimeType,
        spec.bytes,
        spec.sha256,
        spec.version,
        spec.storageRelPath,
      ],
    )
    const mapped = mapInsertedSandboxFile(fileRes.rows[0]!)
    insertedFiles.push(mapped)
    if (spec.isPrimaryWorkbook) {
      primaryFile = mapped
    }
  }

  if (!primaryFile) {
    primaryFile = insertedFiles[insertedFiles.length - 1]!
  }

  const appended = await options.appendEvent(
    options.client,
    options.projectId,
    { role: 'agent', id: 'reconciliation_lead', name: '对账主控' },
    {
      kind: 'text',
      body: bundle.openingMessage,
      format: 'markdown',
      attachments: [],
      lane: 'frontdesk',
      meta: {
        entry: 'finance_starter',
        periodMonth: FINANCE_STARTER_DATASET.periodMonth,
        entityName: FINANCE_STARTER_DATASET.entityName,
        starterFileId: primaryFile.id,
        starterFilename: primaryFile.filename,
        reconciledCount: bundle.model.kpis.reconciledCount,
        anomalyCount: bundle.model.kpis.anomalyCount,
        netVarianceFen: bundle.model.kpis.netVarianceFen,
      },
    },
  )

  return {
    files: insertedFiles,
    primaryFile,
    openingEvent: appended.event,
    storageRelPaths: bundle.storageRelPaths,
  }
}
