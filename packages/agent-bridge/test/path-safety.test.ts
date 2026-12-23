import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  resolveSafeSandboxPath,
  safeProjectDirName,
  sanitizeRelativeSegments,
  sanitizeSegment,
} from '../src/path-safety.ts'

describe('agent-bridge path safety & filename sanitization', () => {
  it('normalizes project directory names without double prefixing', () => {
    expect(safeProjectDirName('prj_abc123')).toBe('prj_abc123')
    expect(safeProjectDirName('abc-123')).toBe('prj_abc-123')
    expect(safeProjectDirName('../evil/id')).toBe('prj_evil_id')
  })

  it('sanitizes Windows reserved device names, illegal chars, and preserves Unicode filenames', () => {
    expect(sanitizeSegment('CON')).toBe('_CON')
    expect(sanitizeSegment('nul.txt')).toBe('_nul.txt')
    expect(sanitizeSegment('a:b*c?d<e>f|g.pdf')).toBe('a_b_c_d_e_f_g.pdf')
    expect(sanitizeSegment('某市智慧政务招标文件_v2.pdf')).toBe('某市智慧政务招标文件_v2.pdf')

    const longName = `${'x'.repeat(200)}.docx`
    const sanitized = sanitizeSegment(longName)
    expect(sanitized.length).toBeLessThanOrEqual(120)
    expect(sanitized.endsWith('.docx')).toBe(true)
  })

  it('rejects path traversal, absolute paths, and Windows drive paths', () => {
    expect(() => sanitizeRelativeSegments('../secret.env')).toThrow()
    expect(() => sanitizeRelativeSegments('a/../../secret.env')).toThrow()
    expect(() => sanitizeRelativeSegments('/etc/passwd')).toThrow()
    expect(() => sanitizeRelativeSegments('C:\\Windows\\System32\\cmd.exe')).toThrow()
    expect(() => sanitizeRelativeSegments('bad\0name.txt')).toThrow()
  })

  it('keeps resolved sandbox paths strictly inside <projectDir>/<area>', () => {
    const projectDir = path.resolve('/tmp/ar-work/prj_demo')
    const resolved = resolveSafeSandboxPath(projectDir, 'inputs', 'tender/2026/招标文件.pdf')
    const expectedRoot = path.resolve(projectDir, 'inputs')
    expect(resolved.startsWith(expectedRoot + path.sep)).toBe(true)
    expect(path.basename(resolved)).toBe('招标文件.pdf')
  })
})
