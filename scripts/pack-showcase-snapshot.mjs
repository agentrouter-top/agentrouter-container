#!/usr/bin/env node
/**
 * Package a clean local directory or exact Git commit into a read-only Showcase Snapshot:
 *   `<sandboxRoot>/showcase-snapshots/<slug>/{manifest.json, files/<area>/<relativePath>}`
 *
 * Strictly excludes `.git/`, `node_modules/`, `dist/`, `build/`, `deploy/`, dotfiles (`.env*`,
 * `.ar-*`, `.gitignore`), private keys/certs/secrets, and symlinks so zero secrets or junk
 * ever enter a public Showcase snapshot.
 *
 * Usage:
 *   node scripts/pack-showcase-snapshot.mjs \
 *     --source D:\AgentTeam\bilibili-toy-rts \
 *     --commit 40d776d \
 *     --slug bronze-empire-rts \
 *     --sandbox-root D:\tmp\sandbox-staging \
 *     [--area deliverables] \
 *     [--dry-run]
 */

import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,63}$/
const ALLOWED_AREAS = new Set(['deliverables', 'working', 'inputs'])
const MAX_FILES = 2000
const MAX_TOTAL_BYTES = 100 * 1024 * 1024 // 100 MiB

const FORBIDDEN_DIR_SEGMENTS = new Set([
  '.git',
  '.hg',
  '.svn',
  'node_modules',
  '.pnpm-store',
  '.yarn',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  '.vite',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  'deploy',
  '.github',
  '.vscode',
  '.idea',
  '.claude',
  '.gemini',
  '.agents',
  'logs',
  'tmp',
  'scratch',
  'voice',
  'triage',
  'specialists',
])

const FORBIDDEN_EXTENSIONS = new Set([
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
  '.kdbx',
  '.env',
  '.sqlite',
  '.db',
  '.log',
  '.bak',
  '.swp',
])

const FORBIDDEN_EXACT_FILENAMES = new Set([
  '.env',
  '.npmrc',
  '.yarnrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  '.htaccess',
  '.htpasswd',
  '.ds_store',
  'thumbs.db',
  'id_rsa',
  'id_ed25519',
  'id_dsa',
  'id_ecdsa',
  'authorized_keys',
  'known_hosts',
  'credentials.json',
  'tokens.json',
  'auth.json',
  'ops-decision.json',
  'ai_studio_instructions.md',
])

const FORBIDDEN_FILENAME_PATTERNS = [
  /^\.env(?:\..+)?$/i,
  /^env\.(?:local|production|prod|development|dev|secret)$/i,
  /^(?:service[-_]?account|credentials?)[-_a-z0-9]*\.json$/i,
  /(?:^|[-_.])secrets?(?:[-_.]|$)/i,
  /^(?:chat[-_]?log|transcript|conversation)/i,
  /^\.ar-/i,
]

function parseArgs(argv) {
  const opts = {
    source: '',
    slug: '',
    sandboxRoot: '',
    outDir: '',
    area: 'deliverables',
    commit: '',
    dryRun: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--source' && argv[i + 1]) opts.source = path.resolve(argv[++i])
    else if (a === '--slug' && argv[i + 1]) opts.slug = argv[++i].trim()
    else if (a === '--sandbox-root' && argv[i + 1]) opts.sandboxRoot = path.resolve(argv[++i])
    else if (a === '--out-dir' && argv[i + 1]) opts.outDir = path.resolve(argv[++i])
    else if (a === '--area' && argv[i + 1]) opts.area = argv[++i].trim()
    else if (a === '--commit' && argv[i + 1]) opts.commit = argv[++i].trim()
    else if (a === '--dry-run') opts.dryRun = true
    else if (a === '--help' || a === '-h') {
      console.log(
        'Usage: node scripts/pack-showcase-snapshot.mjs --source <dir> --slug <slug> (--sandbox-root <dir> | --out-dir <dir>) [--area deliverables|working|inputs] [--commit <git-ref>] [--dry-run]',
      )
      process.exit(0)
    } else {
      throw new Error(`Unknown or incomplete argument: ${a}`)
    }
  }
  if (!opts.source) throw new Error('--source is required')
  if (!SLUG_RE.test(opts.slug)) throw new Error(`Invalid --slug: "${opts.slug}"`)
  if (!ALLOWED_AREAS.has(opts.area)) throw new Error(`Invalid --area: "${opts.area}"`)
  if (!opts.outDir) {
    if (!opts.sandboxRoot) throw new Error('Either --sandbox-root or --out-dir is required')
    opts.outDir = path.join(opts.sandboxRoot, 'showcase-snapshots', opts.slug)
  }
  return opts
}

function isExcludedRelPath(relPosix) {
  if (!relPosix || relPosix.includes('\0') || relPosix.startsWith('/') || relPosix.length > 256) {
    return true
  }
  const segs = relPosix.split('/').filter(Boolean)
  if (segs.length === 0) return true
  for (const seg of segs) {
    if (seg === '.' || seg === '..' || seg.startsWith('.')) return true
    if (FORBIDDEN_DIR_SEGMENTS.has(seg.toLowerCase())) return true
  }
  const filename = segs[segs.length - 1].toLowerCase()
  if (FORBIDDEN_EXACT_FILENAMES.has(filename)) return true
  const ext = path.posix.extname(filename)
  if (ext && FORBIDDEN_EXTENSIONS.has(ext)) return true
  return FORBIDDEN_FILENAME_PATTERNS.some((re) => re.test(filename))
}

function inferMimeType(relPosix) {
  switch (path.posix.extname(relPosix).toLowerCase()) {
    case '.ts':
    case '.tsx':
      return 'text/typescript; charset=utf-8'
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return 'text/javascript; charset=utf-8'
    case '.css':
    case '.scss':
      return 'text/css; charset=utf-8'
    case '.html':
    case '.htm':
      return 'text/html; charset=utf-8'
    case '.md':
    case '.markdown':
      return 'text/markdown; charset=utf-8'
    case '.txt':
      return 'text/plain; charset=utf-8'
    case '.json':
      return 'application/json; charset=utf-8'
    case '.webmanifest':
      return 'application/manifest+json; charset=utf-8'
    case '.csv':
      return 'text/csv; charset=utf-8'
    case '.yaml':
    case '.yml':
      return 'application/yaml; charset=utf-8'
    case '.py':
      return 'text/x-python; charset=utf-8'
    case '.webp':
      return 'image/webp'
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.svg':
      return 'image/svg+xml'
    case '.gif':
      return 'image/gif'
    case '.ico':
      return 'image/x-icon'
    case '.woff2':
      return 'font/woff2'
    default:
      return 'application/octet-stream'
  }
}

const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.css', '.scss', '.vue', '.py', '.go', '.rs', '.glsl', '.wgsl'])
const ASSET_EXTS = new Set(['.webp', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico', '.avif', '.glb', '.gltf', '.woff2', '.woff', '.ttf'])
const DOC_CONFIG_EXTS = new Set(['.md', '.markdown', '.txt', '.json', '.yaml', '.yml', '.toml', '.csv', '.webmanifest', '.xml'])

function buildCategorySummary(files) {
  const counts = {
    交互预览: 0,
    源码: 0,
    美术与素材: 0,
    脚本与工具: 0,
    测试: 0,
    文档与配置: 0,
    其他文件: 0,
  }
  for (const f of files) {
    const norm = f.path.toLowerCase()
    const ext = path.posix.extname(norm)
    const isTest = norm.startsWith('tests/') || norm.startsWith('test/') || /\.(?:test|spec)\.[a-z0-9]+$/.test(norm)
    const isScript = norm.startsWith('scripts/') || norm.includes('/scripts/')
    if (isTest) counts['测试'] += 1
    else if (isScript) counts['脚本与工具'] += 1
    else if ((ext === '.html' || ext === '.htm') && f.area === 'deliverables' && norm.endsWith('preview.html')) counts['交互预览'] += 1
    else if (ASSET_EXTS.has(ext) || norm.startsWith('public/assets/')) counts['美术与素材'] += 1
    else if (CODE_EXTS.has(ext) || ext === '.html' || ext === '.htm') counts['源码'] += 1
    else if (DOC_CONFIG_EXTS.has(ext)) counts['文档与配置'] += 1
    else counts['其他文件'] += 1
  }
  return Object.entries(counts)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([label, count]) => `${label} ${count}`)
}

async function walkTree(rootDir, currentDir = rootDir, out = [], excluded = []) {
  const entries = await readdir(currentDir, { withFileTypes: true })
  for (const ent of entries) {
    const abs = path.join(currentDir, ent.name)
    const relPosix = path.relative(rootDir, abs).split(path.sep).join('/')
    const st = await lstat(abs)
    if (st.isSymbolicLink()) {
      excluded.push(relPosix)
      continue
    }
    if (st.isDirectory()) {
      const seg = ent.name.toLowerCase()
      if (ent.name.startsWith('.') || FORBIDDEN_DIR_SEGMENTS.has(seg)) {
        excluded.push(`${relPosix}/`)
        continue
      }
      await walkTree(rootDir, abs, out, excluded)
      continue
    }
    if (!st.isFile()) continue
    if (isExcludedRelPath(relPosix)) {
      excluded.push(relPosix)
      continue
    }
    out.push({ abs, relPosix })
  }
  return { included: out, excluded }
}

function resolveGitCommit(repoDir, ref) {
  try {
    return execFileSync('git', ['-C', repoDir, 'rev-parse', '--short', ref || 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  } catch {
    return ''
  }
}

async function exportGitCommitToTempDir(repoDir, commitRef) {
  const tempRoot = path.join(os.tmpdir(), `ar-pack-git-${randomUUID().slice(0, 8)}`)
  const tarPath = `${tempRoot}.tar`
  await mkdir(tempRoot, { recursive: true })
  try {
    execFileSync('git', ['-C', repoDir, 'archive', '--format=tar', `-o`, tarPath, commitRef], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    execFileSync('tar', ['-xf', tarPath, '-C', tempRoot], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    await rm(tarPath, { force: true }).catch(() => {})
    return tempRoot
  } catch (err) {
    await rm(tarPath, { force: true }).catch(() => {})
    await rm(tempRoot, { recursive: true, force: true }).catch(() => {})
    throw err
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  let walkRoot = opts.source
  let tempGitDir = ''
  let sourceCommit = ''

  try {
    if (opts.commit) {
      sourceCommit = resolveGitCommit(opts.source, opts.commit)
      if (!sourceCommit) {
        throw new Error(`Could not resolve git commit "${opts.commit}" in ${opts.source}`)
      }
      tempGitDir = await exportGitCommitToTempDir(opts.source, opts.commit)
      walkRoot = tempGitDir
    } else {
      sourceCommit = resolveGitCommit(opts.source, 'HEAD')
    }

    const { included, excluded } = await walkTree(walkRoot)
    included.sort((a, b) => a.relPosix.localeCompare(b.relPosix))
    if (included.length === 0) {
      throw new Error(`No publishable files found under ${opts.source}`)
    }
    if (included.length > MAX_FILES) {
      throw new Error(`File count (${included.length}) exceeds MAX_FILES (${MAX_FILES})`)
    }

    const manifestFiles = []
    let totalBytes = 0

    if (opts.dryRun) {
      for (const item of included) {
        const data = await readFile(item.abs)
        totalBytes += data.byteLength
        manifestFiles.push({
          path: item.relPosix,
          area: opts.area,
          mimeType: inferMimeType(item.relPosix),
          bytes: data.byteLength,
          sha256: createHash('sha256').update(data).digest('hex'),
        })
      }
      console.log(
        JSON.stringify(
          {
            dryRun: true,
            slug: opts.slug,
            area: opts.area,
            sourceCommit: sourceCommit || undefined,
            fileCount: manifestFiles.length,
            totalBytes,
            excludedCount: excluded.length,
            excludedSample: excluded.slice(0, 20),
            categorySummary: buildCategorySummary(manifestFiles),
            outDir: opts.outDir,
          },
          null,
          2,
        ),
      )
      return
    }

    const parentDir = path.dirname(opts.outDir)
    await mkdir(parentDir, { recursive: true })
    const stagingDir = path.join(parentDir, `.staging-${opts.slug}-${randomUUID().slice(0, 8)}`)
    const backupDir = path.join(parentDir, `.old-${opts.slug}-${randomUUID().slice(0, 8)}`)

    try {
      await mkdir(path.join(stagingDir, 'files', opts.area), { recursive: true })
      for (const item of included) {
        const data = await readFile(item.abs)
        totalBytes += data.byteLength
        if (totalBytes > MAX_TOTAL_BYTES) {
          throw new Error(`Total snapshot bytes (${totalBytes}) exceeds MAX_TOTAL_BYTES (${MAX_TOTAL_BYTES})`)
        }
        const sha256 = createHash('sha256').update(data).digest('hex')
        const destAbs = path.join(stagingDir, 'files', opts.area, ...item.relPosix.split('/'))
        await mkdir(path.dirname(destAbs), { recursive: true })
        await writeFile(destAbs, data)
        manifestFiles.push({
          path: item.relPosix,
          area: opts.area,
          mimeType: inferMimeType(item.relPosix),
          bytes: data.byteLength,
          sha256,
        })
      }

      const categorySummary = buildCategorySummary(manifestFiles)
      const manifest = {
        schemaVersion: 1,
        slug: opts.slug,
        ...(sourceCommit ? { sourceCommit } : {}),
        packedAt: new Date().toISOString(),
        fileCount: manifestFiles.length,
        totalBytes,
        categorySummary,
        files: manifestFiles,
      }
      await writeFile(
        path.join(stagingDir, 'manifest.json'),
        `${JSON.stringify(manifest, null, 2)}\n`,
        'utf8',
      )

      let movedOld = false
      try {
        await stat(opts.outDir)
        await rename(opts.outDir, backupDir)
        movedOld = true
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err
      }
      try {
        await rename(stagingDir, opts.outDir)
      } catch (err) {
        if (movedOld) await rename(backupDir, opts.outDir).catch(() => {})
        throw err
      }
      if (movedOld) await rm(backupDir, { recursive: true, force: true }).catch(() => {})

      console.log(
        JSON.stringify(
          {
            ok: true,
            slug: opts.slug,
            area: opts.area,
            sourceCommit: sourceCommit || undefined,
            fileCount: manifestFiles.length,
            totalBytes,
            excludedCount: excluded.length,
            categorySummary,
            outDir: opts.outDir,
          },
          null,
          2,
        ),
      )
    } catch (err) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {})
      throw err
    }
  } finally {
    if (tempGitDir) {
      await rm(tempGitDir, { recursive: true, force: true }).catch(() => {})
    }
  }
}

main().catch((err) => {
  console.error(`[pack-showcase-snapshot] ERROR: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
