// Self-contained synthetic binary fixture builders for .docx, .xlsx, .pptx, and .pdf tests.
// Built purely with `writeZipEntries` and `node:zlib` (`deflateSync`) — zero external binaries.
import { deflateSync } from 'node:zlib'
import { writeZipEntries } from '../../src/ooxml-zip-xml.ts'

export const SYNTHETIC_STAMP_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
])

export function buildSyntheticDocx(): Buffer {
  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:pPr><w:outlineLvl w:val="0"/></w:pPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="CNH2">
    <w:name w:val="标题 2"/>
  </w:style>
  <w:style w:type="paragraph" w:styleId="CustomSec3">
    <w:name w:val="Executive Subhead"/>
    <w:pPr><w:outlineLvl w:val="2"/></w:pPr>
  </w:style>
</w:styles>`

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>第一章 项目总体架构</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:rPr><w:i/></w:rPr><w:t>委托甲方：</w:t></w:r>
      <w:r><w:rPr><w:b/><w:color w:val="1A56DB"/></w:rPr><w:t>{{</w:t></w:r>
      <w:proofErr w:type="spellStart"/>
      <w:r><w:rPr><w:color w:val="FF0000"/></w:rPr><w:t>client</w:t></w:r>
      <w:proofErr w:type="spellEnd"/>
      <w:r><w:t>_name}}</w:t></w:r>
      <w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t>（正式签署版）</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="CNH2"/></w:pPr>
      <w:r><w:t>1.1 系统安全与合规要求</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>项目编号：{{proj</w:t></w:r>
      <w:bookmarkStart w:id="1" w:name="_GoBack"/>
      <w:r><w:t>ect_code}}，合同签署日期：{{sign_date}}，旧简称：LEGACY_CORP。</w:t></w:r>
      <w:bookmarkEnd w:id="1"/>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="CustomSec3"/></w:pPr>
      <w:r><w:t>1.1.1 数据加密与审计规范</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>本方案满足等保三级与国产密码合规标准，所有关键数据在传输与存储阶段均启用加密。</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>合并表头</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>模块A</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>安全网关</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p><w:r><w:t/></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>审计日志</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:tbl>
      <w:tr>
        <w:trPr><w:tblHeader/></w:trPr>
        <w:tc><w:tcPr><w:shd w:val="clear" w:fill="E2E8F0"/></w:tcPr><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>交付里程碑</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:shd w:val="clear" w:fill="E2E8F0"/></w:tcPr><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>负责人</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:shd w:val="clear" w:fill="E2E8F0"/></w:tcPr><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>交付状态</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:trPr><w:cantSplit/></w:trPr>
        <w:tc><w:tcPr><w:tcW w:w="3200" w:type="dxa"/><w:shd w:val="clear" w:fill="F8FAFC"/></w:tcPr><w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t>M1 架构冻结</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="2200" w:type="dxa"/></w:tcPr><w:p><w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t>待定</w:t></w:r></w:p></w:tc>
        <w:tc><w:tcPr><w:tcW w:w="2200" w:type="dxa"/></w:tcPr><w:p><w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t>进行中</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`

  const commentsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:comment w:id="1" w:author="张评审" w:date="2026-12-20T10:30:00Z">
    <w:p><w:r><w:t>请核对客户全称与合同编号。</w:t></w:r></w:p>
  </w:comment>
  <w:comment w:id="2" w:author="Alice" w:date="2026-12-21T08:15:00Z">
    <w:p><w:r><w:t>Confirm table delivery milestone dates.</w:t></w:r></w:p>
  </w:comment>
</w:comments>`

  const headerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p>
    <w:r><w:rPr><w:b/></w:rPr><w:t>{{client</w:t></w:r>
    <w:r><w:t>_name}} — 技术方案书</w:t></w:r>
  </w:p>
</w:hdr>`

  const footerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p><w:r><w:t>机密文档 | 版本 {{doc_version}}</w:t></w:r></w:p>
</w:ftr>`

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`

  const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`

  const docRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`

  return writeZipEntries([
    { name: '[Content_Types].xml', data: Buffer.from(contentTypes, 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(relsXml, 'utf8') },
    { name: 'word/document.xml', data: Buffer.from(documentXml, 'utf8') },
    { name: 'word/styles.xml', data: Buffer.from(stylesXml, 'utf8') },
    { name: 'word/comments.xml', data: Buffer.from(commentsXml, 'utf8') },
    { name: 'word/header1.xml', data: Buffer.from(headerXml, 'utf8') },
    { name: 'word/footer1.xml', data: Buffer.from(footerXml, 'utf8') },
    { name: 'word/numbering.xml', data: Buffer.from('<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"/>', 'utf8') },
    { name: 'word/theme/theme1.xml', data: Buffer.from('<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="CorpTheme"/>', 'utf8') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(docRelsXml, 'utf8') },
    { name: 'word/media/stamp.png', data: SYNTHETIC_STAMP_PNG },
  ])
}

export function buildSyntheticXlsx(): Buffer {
  const wbXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="报价汇总" sheetId="1" r:id="rId1"/>
    <sheet name="明细表" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`

  const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>`

  const sharedStrings = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4">
  <si><t>项目报价汇总表</t></si>
  <si><t>品目名称</t></si>
  <si><r><t>云原生</t></r><r><t>网关授权</t></r></si>
  <si><t>总计</t></si>
</sst>`

  const sheet1 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c></row>
    <row r="2">
      <c r="A2" t="s"><v>1</v></c>
      <c r="B2" t="inlineStr"><is><t>含税单价</t></is></c>
      <c r="C2" t="inlineStr"><is><t>是否必选</t></is></c>
      <c r="D2" t="inlineStr"><is><t>异常校验</t></is></c>
    </row>
    <row r="3">
      <c r="A3" t="s"><v>2</v></c>
      <c r="B3"><v>128000</v></c>
      <c r="C3" t="b"><v>1</v></c>
      <c r="D3" t="e"><v>#DIV/0!</v></c>
    </row>
    <row r="4">
      <c r="A4" t="s"><v>3</v></c>
      <c r="B4"><f>SUM(B3:B3)</f><v>128000</v></c>
      <c r="C4" t="b"><v>0</v></c>
    </row>
  </sheetData>
  <mergeCells count="1"><mergeCell ref="A1:D1"/></mergeCells>
  <dataValidations count="2">
    <dataValidation type="list" sqref="C3:C4"><formula1>"TRUE,FALSE"</formula1></dataValidation>
    <dataValidation type="decimal" sqref="B3:B3"><formula1>0</formula1></dataValidation>
  </dataValidations>
</worksheet>`

  const sheet2Rows = Array.from({ length: 12 }, (_, idx) => {
    const r = idx + 1
    return `<row r="${r}"><c r="A${r}" t="inlineStr"><is><t>条目-${r}</t></is></c><c r="B${r}"><v>${r * 100}</v></c><c r="C${r}"><f>B${r}*1.13</f><v>${(r * 113).toFixed(0)}</v></c></row>`
  }).join('')
  const sheet2 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>${sheet2Rows}</sheetData>
</worksheet>`

  return writeZipEntries([
    { name: 'xl/workbook.xml', data: Buffer.from(wbXml, 'utf8') },
    { name: 'xl/_rels/workbook.xml.rels', data: Buffer.from(wbRels, 'utf8') },
    { name: 'xl/sharedStrings.xml', data: Buffer.from(sharedStrings, 'utf8') },
    { name: 'xl/worksheets/sheet1.xml', data: Buffer.from(sheet1, 'utf8') },
    { name: 'xl/worksheets/sheet2.xml', data: Buffer.from(sheet2, 'utf8') },
  ])
}

export function buildSyntheticPptx(): Buffer {
  const presXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst>
    <p:sldId id="256" r:id="rIdS2"/>
    <p:sldId id="257" r:id="rIdS1"/>
    <p:sldId id="258" r:id="rIdS3"/>
  </p:sldIdLst>
</p:presentation>`

  const presRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdS2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>
  <Relationship Id="rIdS1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
  <Relationship Id="rIdS3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide3.xml"/>
</Relationships>`

  const slide2 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:nvPr><p:ph type="ctrTitle"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>封面：智能运营方案汇报</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:nvPr><p:ph type="subTitle"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>2026 年度执行摘要</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>`

  const slide1 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>核心指标对比</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:graphicFrame><a:graphic><a:graphicData><a:tbl>
      <a:tr>
        <a:tc><a:txBody><a:p><a:r><a:t>指标</a:t></a:r></a:p></a:txBody></a:tc>
        <a:tc><a:txBody><a:p><a:r><a:t>目标值</a:t></a:r></a:p></a:txBody></a:tc>
      </a:tr>
      <a:tr>
        <a:tc><a:txBody><a:p><a:r><a:t>可用性 SLA</a:t></a:r></a:p></a:txBody></a:tc>
        <a:tc><a:txBody><a:p><a:r><a:t>99.99%</a:t></a:r></a:p></a:txBody></a:tc>
      </a:tr>
    </a:tbl></a:graphicData></a:graphic></p:graphicFrame>
  </p:spTree></p:cSld>
</p:sld>`

  const denseBullets = Array.from({ length: 14 }, (_, i) =>
    `<a:p><a:r><a:t>要点 ${i + 1}：${'详细业务背景与技术实施规范说明'.repeat(4)}</a:t></a:r></a:p>`,
  ).join('')
  const slide3 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>风险清单（密集内容页）</a:t></a:r></a:p></p:txBody>
    </p:sp>
    <p:sp>
      <p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
      <p:txBody>${denseBullets}</p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:sld>`

  const slide2Rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdN1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>
</Relationships>`

  const notesSlide1 = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp>
      <p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>
      <p:txBody><a:p><a:r><a:t>开场强调三年 ROI 提升与零停机切换能力。</a:t></a:r></a:p></p:txBody>
    </p:sp>
  </p:spTree></p:cSld>
</p:notes>`

  return writeZipEntries([
    { name: 'ppt/presentation.xml', data: Buffer.from(presXml, 'utf8') },
    { name: 'ppt/_rels/presentation.xml.rels', data: Buffer.from(presRels, 'utf8') },
    { name: 'ppt/slides/slide1.xml', data: Buffer.from(slide1, 'utf8') },
    { name: 'ppt/slides/slide2.xml', data: Buffer.from(slide2, 'utf8') },
    { name: 'ppt/slides/slide3.xml', data: Buffer.from(slide3, 'utf8') },
    { name: 'ppt/slides/_rels/slide2.xml.rels', data: Buffer.from(slide2Rels, 'utf8') },
    { name: 'ppt/notesSlides/notesSlide1.xml', data: Buffer.from(notesSlide1, 'utf8') },
  ])
}

function pdfObj(num: number, body: string, streamData?: Buffer): Buffer {
  if (!streamData) {
    return Buffer.from(`${num} 0 obj\n${body}\nendobj\n`, 'latin1')
  }
  return Buffer.concat([
    Buffer.from(`${num} 0 obj\n${body}\nstream\n`, 'latin1'),
    streamData,
    Buffer.from(`\nendstream\nendobj\n`, 'latin1'),
  ])
}

/** Build a real valid PDF 1.4 with FlateDecode streams, CJK ToUnicode CMap, Outlines, and a scanned image page. */
export function buildSyntheticPdf(): Buffer {
  const page1Stream = deflateSync(
    Buffer.from(
      'BT /F1 12 Tf 72 720 Td (Executive Proposal \\(2026\\)) Tj 0 -20 Td [(Total) -200 (Budget:) -180 ($120,000)] TJ ET',
      'latin1',
    ),
  )

  // ToUnicode CMap mapping 2-byte codes via both beginbfchar and beginbfrange:
  // 0001->合(5408), 0002->同(540C), 0003->金(91D1), 0004->额(989D), 0010->一(4E00), 0011->丁(4E01)
  const cmapStream = deflateSync(
    Buffer.from(
      `/CIDInit /ProcSet findresource begin
12 dict begin begincmap
1 begincodespacerange <0000> <FFFF> endcodespacerange
4 beginbfchar
<0001> <5408>
<0002> <540C>
<0003> <91D1>
<0004> <989D>
endbfchar
1 beginbfrange
<0010> <0012> [<4E00> <4E07> <5143>]
endbfrange
endcmap`,
      'latin1',
    ),
  )

  const page2Stream = deflateSync(
    Buffer.from('BT /F2 12 Tf 72 720 Td <0001000200030004> Tj 0 -18 Td <001000110012> Tj ET', 'latin1'),
  )

  const page3Stream = deflateSync(Buffer.from('q 595 0 0 842 0 0 cm /Im0 Do Q', 'latin1'))

  // UTF-16BE bookmark title: "中文章节" = FEFF 4E2D 6587 7AE0 8282
  const parts: Buffer[] = [
    Buffer.from('%PDF-1.4\n', 'latin1'),
    pdfObj(1, '<< /Type /Catalog /Pages 2 0 R /Outlines 11 0 R >>'),
    pdfObj(2, '<< /Type /Pages /Kids [3 0 R 5 0 R 9 0 R] /Count 3 >>'),
    pdfObj(3, '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>'),
    pdfObj(4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
    pdfObj(5, '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F2 7 0 R >> >> /Contents 8 0 R >>'),
    pdfObj(6, `<< /Length ${page1Stream.length} /Filter /FlateDecode >>`, page1Stream),
    pdfObj(7, '<< /Type /Font /Subtype /Type0 /BaseFont /SimSun /ToUnicode 14 0 R >>'),
    pdfObj(8, `<< /Length ${page2Stream.length} /Filter /FlateDecode >>`, page2Stream),
    pdfObj(9, '<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Im0 15 0 R >> >> /Contents 10 0 R >>'),
    pdfObj(10, `<< /Length ${page3Stream.length} /Filter /FlateDecode >>`, page3Stream),
    pdfObj(11, '<< /Type /Outlines /First 12 0 R /Last 13 0 R /Count 2 >>'),
    pdfObj(12, '<< /Title (1. Executive Summary) /Parent 11 0 R /Next 13 0 R >>'),
    pdfObj(13, '<< /Title <FEFF4E2D65877AE08282> /Parent 11 0 R /Prev 12 0 R >>'),
    pdfObj(14, `<< /Length ${cmapStream.length} /Filter /FlateDecode >>`, cmapStream),
    pdfObj(15, '<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /Length 3 >>', Buffer.from([255, 255, 255])),
    Buffer.from('trailer\n<< /Root 1 0 R /Size 16 >>\n%%EOF\n', 'latin1'),
  ]
  return Buffer.concat(parts)
}

export function buildEncryptedPdf(): Buffer {
  return Buffer.from(
    '%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\ntrailer\n<< /Root 1 0 R /Encrypt 3 0 R >>\n%%EOF\n',
    'latin1',
  )
}
