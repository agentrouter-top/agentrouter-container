import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const WEB_DIR = path.resolve(__dirname, '..', 'web')

const FORBIDDEN_CUSTOMER_TERMS = [
  '应用项目',
  '中控台',
  '应用存储资源',
  '可选执行沙箱',
  '执行沙箱',
  '沙箱',
  '本单文件',
] as const

const SCANNED_EXTS = new Set(['.html', '.js', '.mjs', '.css', '.ts'])

async function collectWebSourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  const results: string[] = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      // Skip third-party minified vendor bundles
      if (entry.name === 'vendor' || entry.name === 'assets') continue
      results.push(...(await collectWebSourceFiles(full)))
    } else if (entry.isFile() && SCANNED_EXTS.has(path.extname(entry.name).toLowerCase())) {
      results.push(full)
    }
  }
  return results
}

describe('Static Terminology Boundary Check (Customer Container UI)', () => {
  it('contains zero forbidden control-plane terms across apps/container-runtime/web/**', async () => {
    const files = await collectWebSourceFiles(WEB_DIR)
    expect(files.length).toBeGreaterThan(5)

    const violations: string[] = []
    for (const filePath of files) {
      const content = await readFile(filePath, 'utf8')
      const rel = path.relative(WEB_DIR, filePath).replace(/\\/g, '/')
      for (const term of FORBIDDEN_CUSTOMER_TERMS) {
        if (content.includes(term)) {
          violations.push(`${rel}: found forbidden term "${term}"`)
        }
      }
    }

    expect(violations).toEqual([])
  })

  it('retains customer-facing dual-layer space terminology (项目空间 / 共享空间)', async () => {
    const [indexHtml, studioStatusJs, workspaceCanvasJs] = await Promise.all([
      readFile(path.join(WEB_DIR, 'index.html'), 'utf8'),
      readFile(path.join(WEB_DIR, 'modules', 'studio-status.js'), 'utf8'),
      readFile(path.join(WEB_DIR, 'modules', 'workspace-canvas.js'), 'utf8'),
    ])

    expect(indexHtml).toContain('项目空间')
    expect(indexHtml).toContain('共享空间')
    expect(studioStatusJs).toContain('项目空间')
    expect(studioStatusJs).toContain('共享空间')
    expect(workspaceCanvasJs).toContain('项目空间')
    expect(workspaceCanvasJs).toContain('共享空间')
  })
})
