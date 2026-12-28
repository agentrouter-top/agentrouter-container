// Pure-Node PDF content-stream tokenizer & text operator interpreter (`Tf`, `Tj`, `TJ`, `'`, `"`, `Td`, `TD`, `Tm`, `T*`, `ET`).
import {
  decodeBytesWithCMap,
  parsePdfHexString,
  parsePdfLiteralString,
  type PdfToUnicodeMap,
} from './pdf-cmap.ts'

type PdfToken =
  | { kind: 'str'; bytes: Buffer }
  | { kind: 'name'; value: string }
  | { kind: 'num'; value: number }
  | { kind: 'arr'; items: PdfToken[] }
  | { kind: 'op'; value: string }

function tokenizeContentStream(streamText: string): PdfToken[] {
  const tokens: PdfToken[] = []
  let i = 0
  const len = streamText.length

  const readToken = (): PdfToken | null => {
    while (i < len) {
      const ch = streamText[i]!
      if (/\s/.test(ch)) {
        i += 1
        continue
      }
      if (ch === '%') {
        while (i < len && streamText[i] !== '\n' && streamText[i] !== '\r') i += 1
        continue
      }
      break
    }
    if (i >= len) return null
    const ch = streamText[i]!
    if (ch === '(') {
      const res = parsePdfLiteralString(streamText, i)
      i = res.nextPos
      return { kind: 'str', bytes: res.bytes }
    }
    if (ch === '<' && streamText[i + 1] !== '<') {
      const res = parsePdfHexString(streamText, i)
      i = res.nextPos
      return { kind: 'str', bytes: res.bytes }
    }
    if (ch === '<' && streamText[i + 1] === '<') {
      i += 2
      return { kind: 'op', value: '<<' }
    }
    if (ch === '>' && streamText[i + 1] === '>') {
      i += 2
      return { kind: 'op', value: '>>' }
    }
    if (ch === '[') {
      i += 1
      const items: PdfToken[] = []
      while (i < len) {
        while (i < len && /\s/.test(streamText[i]!)) i += 1
        if (streamText[i] === ']') {
          i += 1
          break
        }
        const tok = readToken()
        if (!tok) break
        items.push(tok)
      }
      return { kind: 'arr', items }
    }
    if (ch === ']') {
      i += 1
      return { kind: 'op', value: ']' }
    }
    if (ch === '/') {
      i += 1
      const start = i
      while (i < len && !/[\s\[\]()<>/{}%]/.test(streamText[i]!)) i += 1
      return { kind: 'name', value: streamText.slice(start, i) }
    }
    const start = i
    while (i < len && !/[\s\[\]()<>/{}%]/.test(streamText[i]!)) i += 1
    const word = streamText.slice(start, i)
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(word)) return { kind: 'num', value: parseFloat(word) }
    return { kind: 'op', value: word }
  }

  while (i < len) {
    const tok = readToken()
    if (!tok) break
    tokens.push(tok)
  }
  return tokens
}

export function extractTextFromPdfContentStream(
  contentStr: string,
  fontCmaps: ReadonlyMap<string, PdfToUnicodeMap>,
): string {
  const tokens = tokenizeContentStream(contentStr)
  const operands: PdfToken[] = []
  const chunks: string[] = []
  let activeFont = ''
  let lastTmY: number | null = null

  const pushNewline = (): void => {
    if (chunks.length > 0 && !chunks[chunks.length - 1]!.endsWith('\n')) chunks.push('\n')
  }

  for (const tok of tokens) {
    if (tok.kind !== 'op') {
      operands.push(tok)
      continue
    }
    const op = tok.value
    if (op === 'Tf') {
      const fontTok = operands[operands.length - 2]
      if (fontTok?.kind === 'name') activeFont = fontTok.value
    } else if (op === 'Tj') {
      const strTok = operands[operands.length - 1]
      if (strTok?.kind === 'str') chunks.push(decodeBytesWithCMap(strTok.bytes, fontCmaps.get(activeFont)))
    } else if (op === "'" || op === '"') {
      pushNewline()
      const strTok = operands[operands.length - 1]
      if (strTok?.kind === 'str') chunks.push(decodeBytesWithCMap(strTok.bytes, fontCmaps.get(activeFont)))
    } else if (op === 'TJ') {
      const arrTok = operands[operands.length - 1]
      if (arrTok?.kind === 'arr') {
        const cmap = fontCmaps.get(activeFont)
        for (const item of arrTok.items) {
          if (item.kind === 'str') chunks.push(decodeBytesWithCMap(item.bytes, cmap))
          else if (item.kind === 'num' && item.value < -120) chunks.push(' ')
        }
      }
    } else if (op === 'T*') {
      pushNewline()
    } else if (op === 'Td' || op === 'TD') {
      const ty = operands[operands.length - 1]
      if (ty?.kind === 'num' && Math.abs(ty.value) > 1) pushNewline()
    } else if (op === 'Tm') {
      const yTok = operands[operands.length - 1]
      if (yTok?.kind === 'num') {
        if (lastTmY !== null && Math.abs(yTok.value - lastTmY) > 1) pushNewline()
        lastTmY = yTok.value
      }
    } else if (op === 'ET') {
      pushNewline()
      lastTmY = null
    }
    operands.length = 0
  }

  return chunks
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
