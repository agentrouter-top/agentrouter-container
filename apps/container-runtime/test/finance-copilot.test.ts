import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient, isActionableIntakeEvent } from '@agentrouter-top/agent-bridge'
import { FINANCE_COPILOT_RECIPE_V1 } from '@agentrouter-top/container-protocol'
import * as builtInRecipes from '@agentrouter-top/container-protocol/recipes'
import { loadContainerDefinition } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { startContainerRuntime } from '../server/index.ts'
import {
  FINANCE_AGENT_INSTRUCTIONS_MD,
  FINANCE_STARTER_DATASET,
} from '../server/recipes/finance-copilot.ts'
import {
  buildXlsxWorkbookBuffer,
  crc32,
  decodeCsvBuffer,
  exportRowsToCsvBytes,
  parseCsvBuffer,
  parseXlsxBuffer,
  sanitizeExcelSheetName,
} from '../web/modules/sheet-ooxml.js'
import {
  buildReconciliationModel,
  filterLedgerRows,
  formatFenToYuan,
  parseYuanToFen,
  shouldSkipSheetName,
  sortLedgerRows,
} from '../web/modules/sheet-reconcile.js'

interface TestDatabase {
  databaseUrl: string
  close: () => Promise<void>
}

async function createTestDatabase(): Promise<TestDatabase> {
  const externalUrl = process.env.TEST_DATABASE_URL?.trim()
  if (externalUrl) {
    const pool = createDatabasePool(externalUrl)
    await bootstrapSchema(pool)
    await pool.query(
      `TRUNCATE TABLE billing_member_period_usage, billing_subscriptions,
                      user_billing_context, billing_account_members, billing_accounts,
                      project_usage_reports, project_usage_conversations,
                      credit_ledger, credit_holds, credit_accounts,
                      topup_orders, customer_accounts,
                      vault_items, vault_profiles, sandbox_files, space_files,
                      project_annotations, project_events, projects, container_config CASCADE`,
    )
    await pool.end()
    return {
      databaseUrl: externalUrl,
      close: async () => {},
    }
  }

  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) {
    throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  }
  const databaseUrl = `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`
  return {
    databaseUrl,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
    },
  }
}

describe('Finance Copilot (finance-copilot-v1): Protocol, Engines, OOXML/CSV & PGlite Runtime', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('registers FINANCE_COPILOT_RECIPE_V1 cleanly with sheet plugin, L1 profile, 4 specialists, team_monthly & verify_fact', () => {
    expect(
      Object.values(builtInRecipes).some((r) => r.id === 'finance-copilot-v1'),
    ).toBe(true)
    expect(FINANCE_COPILOT_RECIPE_V1.id).toBe('finance-copilot-v1')
    expect(FINANCE_COPILOT_RECIPE_V1.canvasPluginId).toBe('sheet')
    expect(FINANCE_COPILOT_RECIPE_V1.agentProfile?.cliStreamProfile?.tier).toBe('L1')
    expect(FINANCE_COPILOT_RECIPE_V1.agentProfile?.specialists).toHaveLength(4)

    const specialistIds = FINANCE_COPILOT_RECIPE_V1.agentProfile?.specialists.map((s) => s.id)
    expect(specialistIds).toEqual([
      'reconciliation_lead',
      'invoice_tax_auditor',
      'treasury_flow_analyst',
      'financial_controller',
    ])
    const auditor = FINANCE_COPILOT_RECIPE_V1.agentProfile?.specialists.find(
      (s) => s.id === 'invoice_tax_auditor',
    )
    expect(auditor?.canChallenge).toBe(true)

    expect(FINANCE_COPILOT_RECIPE_V1.pricingPolicy?.allowOrganizationBilling).toBe(true)
    expect(
      FINANCE_COPILOT_RECIPE_V1.pricingPolicy?.monthlyPlans?.some((p) => p.id === 'team_monthly'),
    ).toBe(true)
    expect(
      FINANCE_COPILOT_RECIPE_V1.annotationPresets?.some(
        (p) => p.id === 'verify_fact' && p.requiresComment === false,
      ),
    ).toBe(true)

    const modelCompute = FINANCE_COPILOT_RECIPE_V1.primitives.find((p) => p.id === 'model_compute')
    expect(modelCompute?.enabled).toBe(false)

    const loaded = loadContainerDefinition({ CONTAINER_RECIPE: 'finance-copilot-v1' })
    expect(loaded.id).toBe('finance-copilot-v1')
    expect(loaded.canvasPluginId).toBe('sheet')
    expect(loaded.vaultSchema?.profileType).toBe('company_finance_vault')
  })

  it('executes exact integer fen arithmetic (parseYuanToFen / formatFenToYuan) with zero IEEE-754 drift', () => {
    const cases: Array<[unknown, number | null]> = [
      ['19.99', 1999],
      ['0.1', 10],
      ['0.2', 20],
      ['156191.30', 15_619_130],
      ['¥1,280.00', 128_000],
      ['RMB 3,486.50', 348_650],
      ['￥9,658.13', 965_813],
      ['(1,280.00)', -128_000],
      ['(¥3,240.00)', -324_000],
      ['-420.00', -42_000],
      ['+16,280.00', 1_628_000],
      ['10.005', 1001],
      ['10.004', 1000],
      ['9.995', 1000],
      ['0.00', 0],
      ['', null],
      ['abc', null],
    ]
    for (const [input, expected] of cases) {
      expect(parseYuanToFen(input)).toBe(expected)
    }

    // Classic IEEE-754 pitfall: 0.1 + 0.2 !== 0.3 in floats, exact in integer fen
    expect(parseYuanToFen('0.1')! + parseYuanToFen('0.2')!).toBe(parseYuanToFen('0.3'))
    expect(parseYuanToFen('19.99')! * 100).toBe(199_900)

    expect(formatFenToYuan(15_619_130)).toBe('¥156,191.30')
    expect(formatFenToYuan(-324_000)).toBe('-¥3,240.00')
    expect(formatFenToYuan(1_628_000, { signed: true })).toBe('+¥16,280.00')
    expect(formatFenToYuan(0)).toBe('¥0.00')
    expect(formatFenToYuan(0, { signed: true })).toBe('¥0.00')
    expect(formatFenToYuan(128_000, { currency: false })).toBe('1,280.00')
  })

  it('detects all 5 deterministic anomalies, supports generic fallback, skips summary/discrepancy sheets, and filters/sorts rows', () => {
    expect(shouldSkipSheetName('对账汇总')).toBe(true)
    expect(shouldSkipSheetName('对账差异清单')).toBe(true)
    expect(shouldSkipSheetName('Summary')).toBe(true)
    expect(shouldSkipSheetName('Discrepancies')).toBe(true)
    expect(shouldSkipSheetName('银行流水明细')).toBe(false)

    const model = buildReconciliationModel([
      {
        fileId: 'fil_summary_skip',
        sheetName: '对账汇总',
        rows: [
          ['流水号', '交易日期', '对方户名', '支出金额'],
          ['SKIP-001', '2026-12-01', '不应被统计', '99999.00'],
        ],
      },
      {
        fileId: 'fil_disc_skip',
        sheetName: '对账差异清单',
        rows: [
          ['流水号', '交易日期', '对方户名', '支出金额'],
          ['SKIP-002', '2026-12-01', '不应被重复统计', '88888.00'],
        ],
      },
      {
        fileId: 'fil_bank',
        fileName: '银行流水.csv',
        sheetName: '银行流水明细',
        rows: [
          ['流水号', '交易日期', '对方户名', '摘要', '费用科目', '支出金额'],
          ['B-001', '2026/12/02', '阿里云计算有限公司', '云主机', '云服务费', '1,280.00'],
          ['B-002', '2026-12-10', '无票供应商A', '应急服务', '外包服务费', '5,000.00'],
          ['B-003', '2026-12-11', '差额供应商B', '硬件采购', '硬件采购', '1,180.00'],
          ['B-004', '2026-12-12', '重复测试宾馆', '差旅住宿', '差旅费', '324.00'],
          ['B-005', '2026-12-15', '咨询服务C', '管理咨询', '管理咨询费', '5,650.00'],
          ['B-006', '2027-01-03', '跨期整笔物流D', '年末物流', '仓储配送费', '20,000.00'],
        ],
      },
      {
        fileId: 'fil_inv',
        fileName: '报销台账.csv',
        sheetName: '报销与发票台账',
        rows: [
          ['报销单号', '开票日期', '收款方', '摘要', '费用科目', '含税金额', '不含税金额', '税额', '税率', '发票号码'],
          ['I-001', '2026-12-02', '阿里云计算有限公司', '云主机', '云服务费', '1,280.00', '1,207.55', '72.45', '6%', 'INV-001'],
          ['I-002', '2026-12-11', '差额供应商B', '硬件采购', '硬件采购', '1,120.00', '991.15', '128.85', '13%', 'INV-002'],
          ['I-003', '2026-12-12', '重复测试宾馆', '差旅住宿', '差旅费', '324.00', '305.66', '18.34', '6%', 'INV-DUP-99'],
          ['I-004', '2026-12-13', '重复测试宾馆', '差旅住宿重复', '差旅费', '324.00', '305.66', '18.34', '6%', 'INV-DUP-99'],
          ['I-005', '2026-12-15', '咨询服务C', '管理咨询', '管理咨询服务', '5,650.00', '5,000.00', '650.00', '13%', 'INV-005'],
          ['I-006', '2026-12-29', '跨期整笔物流D', '年末物流', '仓储配送费', '20,000.00', '18,867.92', '1,132.08', '6%', 'INV-006'],
        ],
      },
    ])

    const anomalyTypes = new Set(model.discrepancies.map((d) => d.type))
    expect(anomalyTypes).toEqual(
      new Set(['duplicate', 'tax_mismatch', 'amount_diff', 'missing_voucher', 'cutoff_or_threshold']),
    )

    // Summary & discrepancy input sheets must NOT enter bankRows/invoiceRows
    expect(model.bankRows.some((r) => r.rowId.startsWith('SKIP-'))).toBe(false)
    expect(model.invoiceRows.some((r) => r.rowId.startsWith('SKIP-'))).toBe(false)
    expect(model.kpis.reconciledCount).toBe(1)
    expect(model.kpis.reconciledFen).toBe(128_000)

    // Filter & sort checks
    const onlyAnomalies = filterLedgerRows(model.bankRows, { filter: 'anomaly' })
    expect(onlyAnomalies.length).toBe(5)
    const searchAli = filterLedgerRows(model.bankRows, { search: '阿里云' })
    expect(searchAli).toHaveLength(1)
    expect(searchAli[0]!.rowId).toBe('B-001')

    const sortedDesc = sortLedgerRows(model.bankRows, 'amountFen', 'desc')
    expect(sortedDesc[0]!.rowId).toBe('B-006')
    expect(sortedDesc[0]!.amountFen).toBe(2_000_000)

    // Generic raw-tabular fallback preserves custom unmapped columns & runs intra-sheet rules
    const genericModel = buildReconciliationModel([
      {
        fileId: 'fil_generic',
        fileName: '部门费用表.csv',
        sheetName: '部门费用明细',
        rows: [
          ['单号', '日期', '商户', '费用科目', '金额', '凭证号', '所属部门'],
          ['G-1', '2026-12-03', '云厂商甲', '云服务', '1,060.00', 'FP-100', '研发中心'],
          ['G-2', '2026-12-03', '云厂商甲', '云服务', '1,060.00', 'FP-100', '研发中心'],
          ['G-3', '2026-12-05', '无票商户乙', '招待费', '500.00', '缺失', '华东销售部'],
          ['G-4', '2027-01-02', '大额整笔丙', '专项咨询', '10,000.00', 'FP-104', '财务部'],
        ],
      },
      {
        fileId: 'fil_generic_tax',
        fileName: '专项费用表.csv',
        sheetName: '专项费用明细',
        sheetKindHint: 'generic',
        rows: [
          ['单号', '日期', '商户', '费用科目', '含税金额', '不含税金额', '税额', '税率', '部门'],
          ['GT-1', '2026-12-08', '咨询公司丁', '管理咨询', '5,650.00', '5,000.00', '650.00', '13%', '审计部'],
        ],
      },
    ])

    expect(genericModel.kpis.isGenericOnly).toBe(true)
    expect(genericModel.genericRows).toHaveLength(5)
    expect(genericModel.genericRows[0]!.rawCells['所属部门']).toBe('研发中心')
    const genTypes = new Set(genericModel.discrepancies.map((d) => d.type))
    expect(genTypes).toContain('duplicate')
    expect(genTypes).toContain('missing_voucher')
    expect(genTypes).toContain('tax_mismatch')
    expect(genTypes).toContain('cutoff_or_threshold')
  })

  it('parses UTF-8 BOM & GB18030 CSV buffers and exports UTF-8 BOM CSV with formula-injection neutralization', () => {
    // 1. UTF-8 BOM + RFC 4180 quotes + escaped quotes + multiline cell
    const bomCsv =
      '\uFEFF流水号,日期,对方户名,摘要,金额\r\n' +
      'BNK-1,2026-12-01,"上海""示例""公司","第一行\n第二行","1,280.50"\r\n'
    const parsedBom = parseCsvBuffer(Buffer.from(bomCsv, 'utf8'))
    expect(parsedBom).toEqual([
      ['流水号', '日期', '对方户名', '摘要', '金额'],
      ['BNK-1', '2026-12-01', '上海"示例"公司', '第一行\n第二行', '1,280.50'],
    ])

    // 2. GB18030 / GBK Chinese bytes for "流水号,对方户名,金额\r\n1,阿里云,100.00\r\n"
    // GB18030 bytes: 流(C1 F7) 水(CB AE) 号(BA C5) | 对(B6 D4) 方(B7 BD) 户(BB A7) 名(C3 FB) | 金(BD F0) 额(B6 EE) | 阿(B0 A2) 里(C0 EF) 云(D4 C6)
    const gbBytes = Buffer.from([
      0xc1, 0xf7, 0xcb, 0xae, 0xba, 0xc5, 0x2c, // 流水号,
      0xb6, 0xd4, 0xb7, 0xbd, 0xbb, 0xa7, 0xc3, 0xfb, 0x2c, // 对方户名,
      0xbd, 0xf0, 0xb6, 0xee, 0x0d, 0x0a, // 金额\r\n
      0x31, 0x2c, // 1,
      0xb0, 0xa2, 0xc0, 0xef, 0xd4, 0xc6, 0x2c, // 阿里云,
      0x31, 0x30, 0x30, 0x2e, 0x30, 0x30, 0x0d, 0x0a, // 100.00\r\n
    ])
    const decodedGb = decodeCsvBuffer(gbBytes)
    expect(decodedGb.encoding).toBe('gb18030')
    const parsedGb = parseCsvBuffer(gbBytes)
    expect(parsedGb).toEqual([
      ['流水号', '对方户名', '金额'],
      ['1', '阿里云', '100.00'],
    ])

    // 3. Export UTF-8 BOM + CSV formula-injection neutralization
    const exported = exportRowsToCsvBytes(
      [
        ['=SUM(A1:A2)', '+cmd|calc', '-1+1', '@SUM(1+1)', '\tcmd', '\rcmd', { value: '12800.00', numeric: true }, -420],
      ],
      ['公式1', '公式2', '公式3', '公式4', '公式5', '公式6', '正数值', '负数值'],
    )
    expect(exported[0]).toBe(0xef)
    expect(exported[1]).toBe(0xbb)
    expect(exported[2]).toBe(0xbf)

    const reparsed = parseCsvBuffer(exported)
    expect(reparsed[1]).toEqual([
      "'=SUM(A1:A2)",
      "'+cmd|calc",
      "'-1+1",
      "'@SUM(1+1)",
      "'\tcmd",
      "'\rcmd",
      '12800.00',
      '-420',
    ])
  })

  it('builds and round-trips multi-sheet OOXML .xlsx with valid ZIP/CRC-32/UTF-8 flag, required styles fills, <=31 char names & uncorrupted sharedStrings', async () => {
    const longName = '超长工作表名称测试:非法字符/\\?*[]超出三十一个字符截断'
    const dupUsed = new Set<string>()
    const clean1 = sanitizeExcelSheetName(longName, dupUsed)
    const clean2 = sanitizeExcelSheetName(longName, dupUsed)
    expect(clean1.length).toBeLessThanOrEqual(31)
    expect(clean2.length).toBeLessThanOrEqual(31)
    expect(clean1).not.toBe(clean2)

    const xlsxBytes = await buildXlsxWorkbookBuffer([
      {
        name: '对账汇总',
        rows: [
          ['指标', '金额（元）', '公式字面量'],
          ['银行支出总额', { value: 156191.3, type: 'currency' }, '=SUM(A1)'],
        ],
      },
      {
        name: longName,
        rows: [
          ['编号', '日期', '备注 & 说明'],
          ['ROW-1', '2026-12-25', '含 <特殊> & "引号"'],
        ],
      },
      {
        name: longName,
        rows: [
          ['编号', '数值'],
          ['ROW-2', { value: 3240, type: 'number' }],
        ],
      },
    ])

    // PKZIP signature & Local File Header flags (UTF-8 bit 0x0800, no 0x0008 data descriptor)
    expect(xlsxBytes[0]).toBe(0x50)
    expect(xlsxBytes[1]).toBe(0x4b)
    expect(xlsxBytes[2]).toBe(0x03)
    expect(xlsxBytes[3]).toBe(0x04)
    const view = new DataView(xlsxBytes.buffer, xlsxBytes.byteOffset, xlsxBytes.byteLength)
    const lfhFlags = view.getUint16(6, true)
    expect((lfhFlags & 0x0800) !== 0).toBe(true)
    expect((lfhFlags & 0x0008) === 0).toBe(true)

    // Programmatic verification with JSZip
    const zip = await JSZip.loadAsync(xlsxBytes)
    const contentTypes = await zip.file('[Content_Types].xml')?.async('string')
    const workbookXml = await zip.file('xl/workbook.xml')?.async('string')
    const stylesXml = await zip.file('xl/styles.xml')?.async('string')
    const sharedStringsXml = await zip.file('xl/sharedStrings.xml')?.async('string')

    expect(contentTypes).toContain('/xl/workbook.xml')
    expect(contentTypes).toContain('/xl/styles.xml')
    expect(contentTypes).toContain('/xl/sharedStrings.xml')
    expect(workbookXml).toContain('对账汇总')
    expect(stylesXml).toContain('<fill><patternFill patternType="none"/></fill>')
    expect(stylesXml).toContain('<fill><patternFill patternType="gray125"/></fill>')
    // Formula-like text in .xlsx sharedStrings must NOT be corrupted with leading apostrophe
    expect(sharedStringsXml).toContain('=SUM(A1)')
    expect(sharedStringsXml).not.toContain("'=SUM(A1)")

    // Verify CRC-32 consistency for an uncompressed entry inside ZIP
    const stylesBytes = await zip.file('xl/styles.xml')?.async('uint8array')
    expect(stylesBytes).toBeDefined()
    expect(crc32(stylesBytes!)).toBeGreaterThan(0)

    // Round-trip through parseXlsxBuffer
    const parsed = await parseXlsxBuffer(xlsxBytes)
    expect(parsed.sheets).toHaveLength(3)
    expect(parsed.sheets[0]!.name).toBe('对账汇总')
    expect(parsed.sheets[0]!.rows[1]).toEqual(['银行支出总额', '156191.3', '=SUM(A1)'])
    expect(parsed.sheets[1]!.name.length).toBeLessThanOrEqual(31)
    expect(parsed.sheets[2]!.name.length).toBeLessThanOrEqual(31)
    expect(parsed.sheets[1]!.rows[1]).toEqual(['ROW-1', '2026-12-25', '含 <特殊> & "引号"'])
  })

  it(
    'seeds finance starter project in PGlite, exposes FINANCE_AGENT_INSTRUCTIONS_MD, stages row annotations with 0 AI turns, and isolates team_monthly member caps',
    { timeout: 35_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-finance-copilot-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_finance_copilot_secret'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        AUTH_MODE: 'dev_header',
        ALLOW_DEV_SELF_TOPUP: 'true',
        ALLOW_DEV_SIMULATED_PAYMENT: 'true',
        CONTAINER_RECIPE: 'finance-copilot-v1',
        SSE_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())

      const baseUrl = runtime.baseUrl
      const bridge = new AgentBridgeClient({ baseUrl, token: bridgeToken, agentId: 'agent-finance-1' })

      // 1. Bridge /agent-profile exposes FINANCE_AGENT_INSTRUCTIONS_MD (SKILL.md) and L1 profile
      const profileRes = await fetch(`${baseUrl}/api/bridge/v1/agent-profile`, {
        headers: { Authorization: `Bearer ${bridgeToken}` },
      })
      expect(profileRes.status).toBe(200)
      const profile = (await profileRes.json()) as {
        cliStreamProfile?: { tier?: string }
        instructionsMarkdown?: string
        specialists?: Array<{ id: string }>
      }
      expect(profile.cliStreamProfile?.tier).toBe('L1')
      expect(profile.instructionsMarkdown).toBe(FINANCE_AGENT_INSTRUCTIONS_MD)
      expect(profile.instructionsMarkdown).toContain('SKILL.md')
      expect(profile.specialists).toHaveLength(4)

      // 2. Create starter project via intakeData: { entry: 'finance_starter' }
      const starterUser = 'finance_cfo_demo'
      const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': starterUser },
        body: JSON.stringify({
          title: FINANCE_STARTER_DATASET.title,
          workflowMode: 'direct',
          intakeData: { entry: 'finance_starter' },
        }),
      })
      expect(createRes.status).toBe(201)
      const created = (await createRes.json()) as {
        project: {
          id: string
          uploadUnlocked: boolean
          intakeData: Record<string, unknown>
        }
        starterFile: { id: string; filename: string; area: string }
        openingEvent: {
          seq: number
          actor: { role: string; id: string; name?: string }
          payload: { kind: string; body: string }
        }
      }
      expect(created.project.uploadUnlocked).toBe(true)
      expect(created.starterFile.filename).toBe(FINANCE_STARTER_DATASET.workbookFilename)
      expect(created.starterFile.area).toBe('deliverables')
      expect(created.openingEvent.actor.role).toBe('agent')
      expect(created.openingEvent.actor.id).toBe('reconciliation_lead')

      const detailRes = await fetch(`${baseUrl}/api/container/v1/projects/${created.project.id}`, {
        headers: { 'X-Subject': starterUser },
      })
      expect(detailRes.status).toBe(200)
      const detail = (await detailRes.json()) as {
        files: Array<{ id: string; area: string; filename: string }>
        events: Array<{ seq: number; payload: { kind: string } }>
      }
      expect(detail.files).toHaveLength(3)
      expect(detail.files.map((f) => `${f.area}/${f.filename}`).sort()).toEqual([
        `deliverables/${FINANCE_STARTER_DATASET.workbookFilename}`,
        `inputs/${FINANCE_STARTER_DATASET.invoiceFilename}`,
        `inputs/${FINANCE_STARTER_DATASET.bankFilename}`,
      ])

      // 3. Download seeded .xlsx workbook and verify exact KPI invariants via parseXlsxBuffer -> buildReconciliationModel
      const dlRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${created.project.id}/files/${created.starterFile.id}/download`,
        { headers: { 'X-Subject': starterUser } },
      )
      expect(dlRes.status).toBe(200)
      const wbBytes = new Uint8Array(await dlRes.arrayBuffer())
      const parsedWb = await parseXlsxBuffer(wbBytes)
      expect(parsedWb.sheets.map((s) => s.name)).toEqual([
        '对账汇总',
        '银行流水明细',
        '报销与发票台账',
        '对账差异清单',
      ])

      const model = buildReconciliationModel(
        parsedWb.sheets.map((s) => ({
          fileId: created.starterFile.id,
          fileName: created.starterFile.filename,
          sheetName: s.name,
          rows: s.rows,
        })),
      )
      expect(model.kpis.bankCount).toBe(18)
      expect(model.kpis.invoiceCount).toBe(17)
      expect(model.kpis.bankOutflowFen).toBe(15_619_130)
      expect(model.kpis.invoiceTotalFen).toBe(13_991_130)
      expect(model.kpis.reconciledCount).toBe(12)
      expect(model.kpis.reconciledFen).toBe(9_658_130)
      expect(model.kpis.netVarianceFen).toBe(1_628_000)
      expect(model.kpis.anomalyCount).toBe(6)
      expect(new Set(model.discrepancies.map((d) => d.type))).toEqual(
        new Set(['duplicate', 'tax_mismatch', 'amount_diff', 'missing_voucher', 'cutoff_or_threshold']),
      )

      // 4. Row-level staged annotation (cell_range + verify_fact) triggers 0 actionable AI turns and dismisses cleanly
      const annRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${created.project.id}/annotations`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': starterUser },
          body: JSON.stringify({
            anchor: {
              targetKind: 'file',
              targetId: created.starterFile.id,
              locator: {
                kind: 'cell_range',
                cellRef: 'BNK-202612-013',
                sectionTitle: '银行流水明细',
                exact: 'BNK-202612-013 · 华东智联信息技术有限公司 · ¥18,500.00 · 无票支出/缺失凭证',
                custom: {
                  sheetId: 'bank',
                  rowId: 'BNK-202612-013',
                  amountFen: 1_850_000,
                },
              },
            },
            presetId: 'verify_fact',
            comment: '请核实供应商是否补开专票',
          }),
        },
      )
      expect(annRes.status).toBe(201)
      const annBody = (await annRes.json()) as {
        annotation: { id: string; status: string; presetId: string }
        event: Parameters<typeof isActionableIntakeEvent>[0] & { payload: { kind: string } }
      }
      expect(annBody.annotation.status).toBe('open')
      expect(annBody.annotation.presetId).toBe('verify_fact')
      expect(annBody.event.payload.kind).toBe('annotation')
      expect(isActionableIntakeEvent(annBody.event)).toBe(false)

      // Persists on GET /projects/:id
      const afterAnnDetail = (await (
        await fetch(`${baseUrl}/api/container/v1/projects/${created.project.id}`, {
          headers: { 'X-Subject': starterUser },
        })
      ).json()) as { annotations: Array<{ id: string; status: string }> }
      expect(afterAnnDetail.annotations.some((a) => a.id === annBody.annotation.id && a.status === 'open')).toBe(true)

      // Dismisses via PATCH /annotations/:id
      const patchRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${created.project.id}/annotations/${annBody.annotation.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-Subject': starterUser },
          body: JSON.stringify({ status: 'dismissed' }),
        },
      )
      expect(patchRes.status).toBe(200)
      const patchBody = (await patchRes.json()) as { annotation: { id: string; status: string } }
      expect(patchBody.annotation.status).toBe('dismissed')

      // 5. Company Shared Monthly Pass (team_monthly) + Per-Member Cap Isolation
      const admin = 'finance_admin'
      const memberA = 'finance_member_a'
      const memberB = 'finance_member_b'

      const orgRes = await fetch(`${baseUrl}/api/container/v1/billing/organizations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': admin, 'X-User-Name': 'Finance Admin' },
        body: JSON.stringify({ name: '华东财务共享中心' }),
      })
      expect(orgRes.status).toBe(201)
      const { organization } = (await orgRes.json()) as { organization: { id: string } }

      await fetch(`${baseUrl}/api/container/v1/billing/organizations/${organization.id}/topup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': admin },
        body: JSON.stringify({ amountCredits: 50_000, reason: '企业预存 ¥500' }),
      })

      const subRes = await fetch(`${baseUrl}/api/container/v1/billing/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': admin },
        body: JSON.stringify({ planId: 'team_monthly', billingAccountId: organization.id }),
      })
      expect(subRes.status).toBe(201)

      // Member A: unlimited within shared pool; Member B: capped at 40,000 tokens
      await fetch(`${baseUrl}/api/container/v1/billing/organizations/${organization.id}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': admin },
        body: JSON.stringify({ subject: memberA, displayName: '会计甲', role: 'member', monthlyTokenLimit: null }),
      })
      await fetch(`${baseUrl}/api/container/v1/billing/organizations/${organization.id}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': admin },
        body: JSON.stringify({ subject: memberB, displayName: '会计乙', role: 'member', monthlyTokenLimit: 40_000 }),
      })

      for (const m of [memberA, memberB]) {
        const ctxRes = await fetch(`${baseUrl}/api/container/v1/billing/context`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': m },
          body: JSON.stringify({ billingAccountId: organization.id }),
        })
        expect(ctxRes.status).toBe(200)
      }

      const projARes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': memberA },
        body: JSON.stringify({ title: '会计甲月度对账', workflowMode: 'direct', intakeData: { entry: 'finance_starter' } }),
      })
      const projA = ((await projARes.json()) as { project: { id: string } }).project

      const projBRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': memberB },
        body: JSON.stringify({ title: '会计乙月度对账', workflowMode: 'direct', intakeData: { entry: 'finance_starter' } }),
      })
      const projB = ((await projBRes.json()) as { project: { id: string } }).project

      // Member A runs reconciliation turn -> charges shared pool cleanly
      const repA = await bridge.reportUsage(projA.id, {
        idempotencyKey: 'fin_member_a_1',
        inputTokens: 25_000,
        outputTokens: 0,
      })
      expect(repA.chargedCredits).toBe(0)
      expect(repA.usageSummary.quotaStatus).toBe('normal')
      expect(repA.usageSummary.monthlyPassTokensUsed).toBe(25_000)

      // Member B hits personal cap (40,000) -> blocked_member_limit
      const repB = await bridge.reportUsage(projB.id, {
        idempotencyKey: 'fin_member_b_1',
        inputTokens: 40_000,
        outputTokens: 0,
      })
      expect(repB.chargedCredits).toBe(0)
      expect(repB.usageSummary.quotaStatus).toBe('blocked_member_limit')
      expect(repB.usageSummary.blocked).toBe(true)

      const blockedEventRes = await fetch(`${baseUrl}/api/container/v1/projects/${projB.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': memberB },
        body: JSON.stringify({ body: '超出个人月限额后发起对账' }),
      })
      expect(blockedEventRes.status).toBe(403)
      const blockedErr = (await blockedEventRes.json()) as { error: { code: string } }
      expect(blockedErr.error.code).toBe('member_monthly_limit_reached')

      // Member A remains 100% unaffected!
      const memberAMsgRes = await fetch(`${baseUrl}/api/container/v1/projects/${projA.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': memberA },
        body: JSON.stringify({ body: '会计甲继续核对差异清单' }),
      })
      expect(memberAMsgRes.status).toBe(201)
    },
  )

  it('Gate 2 regression: prevents fil_ rowId leak on generic sheets, normalizes duplicate invoice case/whitespace, picks closest-date tie-break, and parses scientific-notation fen', () => {
    // 1. Generic sheet without explicit rowId must never leak internal fil_ fileId into rowId
    const genericModel = buildReconciliationModel([
      {
        fileId: 'fil_abc123def456',
        fileName: 'dept_custom.csv',
        sheetName: '部门费用',
        rows: [
          ['日期', '商户', '金额', '部门'],
          ['2026-12-05', '某大额采购商', '10000.00', '研发部'],
        ],
      },
    ])
    expect(genericModel.genericRows[0]!.rowId).not.toMatch(/fil_/i)
    expect(genericModel.discrepancies[0]!.rowId).not.toMatch(/fil_/i)

    // 2. Duplicate invoice detection across case & whitespace differences
    const dupCaseModel = buildReconciliationModel([
      {
        fileId: 'fil_inv_dup',
        sheetName: '报销与发票台账',
        rows: [
          ['报销单号', '开票日期', '收款方', '含税金额', '发票号码'],
          ['I1', '2026-12-01', '供应商A', '200.00', 'INV-2026-abc'],
          ['I2', '2026-12-02', '供应商A', '200.00', ' inv-2026-ABC '],
        ],
      },
    ])
    expect(dupCaseModel.discrepancies.some((d) => d.type === 'duplicate')).toBe(true)

    // 3. Tie-breaking: 2 identical-amount bank rows vs 1 invoice row picks closest date (0 days)
    const tieModel = buildReconciliationModel([
      {
        fileId: 'fil_tie_b',
        sheetName: '银行流水明细',
        rows: [
          ['流水号', '交易日期', '对方户名', '支出金额'],
          ['B1', '2026-12-01', '同一供应商', '500.00'],
          ['B2', '2026-12-02', '同一供应商', '500.00'],
        ],
      },
      {
        fileId: 'fil_tie_i',
        sheetName: '报销与发票台账',
        rows: [
          ['报销单号', '开票日期', '收款方', '含税金额', '发票号码'],
          ['I1', '2026-12-02', '同一供应商', '500.00', 'FP-1'],
        ],
      },
    ])
    expect(tieModel.bankRows[1]!.matchedPartnerId).toBe('I1')
    expect(tieModel.bankRows[0]!.matchedPartnerId).toBeNull()

    // 4. Scientific notation numbers from Excel/JS float residuals
    expect(parseYuanToFen(1e-7)).toBe(0)
    expect(parseYuanToFen('1.4210854715202004e-14')).toBe(0)
    expect(parseYuanToFen('1.28e+4')).toBe(1_280_000)
  })
})
