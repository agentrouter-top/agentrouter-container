// CLI argument parsers for `doc-assemble`, `doc-ci`, and `doc-diagram`.
import path from 'node:path'
import { DiagramPaletteNameSchema, type DiagramPaletteName } from '../doc-diagram.ts'
import { DocCitationStyleSchema, type DocCitationStyle } from '../doc-engineering-types.ts'
import type { ParsedCliArgs } from './parse-shared.ts'

export function parseDocSubcommandArgs(
  subcommand: 'doc-assemble' | 'doc-ci' | 'doc-diagram',
  rest: string[],
): ParsedCliArgs {
  if (rest.includes('--help') || rest.includes('-h')) return { mode: 'help' }
  if (rest.includes('--version') || rest.includes('-v')) return { mode: 'version' }

  if (subcommand === 'doc-assemble') {
    let sandboxDir = process.cwd()
    let projectConfigPath: string | undefined
    let vaultLinksPath: string | undefined
    let outputPath: string | undefined
    let manifestPath: string | undefined
    let writeManifest = true
    let citationStyle: DocCitationStyle = 'inline'
    let failOnMissingVaultRef = true
    let failOnDraftVaultRef = false
    let failOnUnresolvedFact = false

    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!
      const next = () => {
        const val = rest[i + 1]
        if (!val || val.startsWith('--')) throw new Error(`Missing value for ${arg}`)
        i += 1
        return val
      }
      if (arg === '--sandbox') sandboxDir = path.resolve(next())
      else if (arg === '--config') projectConfigPath = next()
      else if (arg === '--vault-links') vaultLinksPath = next()
      else if (arg === '--output') outputPath = next()
      else if (arg === '--manifest-path') manifestPath = next()
      else if (arg === '--no-manifest') writeManifest = false
      else if (arg === '--citation-style') citationStyle = DocCitationStyleSchema.parse(next())
      else if (arg === '--allow-missing-vault-ref') failOnMissingVaultRef = false
      else if (arg === '--fail-on-draft-vault-ref') failOnDraftVaultRef = true
      else if (arg === '--fail-on-unresolved-fact') failOnUnresolvedFact = true
      else throw new Error(`Unknown flag for doc-assemble: ${arg}`)
    }
    return {
      mode: 'doc-assemble',
      config: {
        sandboxDir,
        ...(projectConfigPath ? { projectConfigPath } : {}),
        ...(vaultLinksPath ? { vaultLinksPath } : {}),
        ...(outputPath ? { outputPath } : {}),
        ...(manifestPath ? { manifestPath } : {}),
        writeManifest,
        citationStyle,
        failOnMissingVaultRef,
        failOnDraftVaultRef,
        failOnUnresolvedFact,
      },
    }
  }

  if (subcommand === 'doc-ci') {
    let sandboxDir = process.cwd()
    let configPath: string | undefined
    const paths: string[] = []
    let failOnWarn = false

    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!
      const next = () => {
        const val = rest[i + 1]
        if (!val || val.startsWith('--')) throw new Error(`Missing value for ${arg}`)
        i += 1
        return val
      }
      if (arg === '--sandbox') sandboxDir = path.resolve(next())
      else if (arg === '--config') configPath = next()
      else if (arg === '--paths') {
        for (const p of next().split(',').map((s) => s.trim()).filter(Boolean)) paths.push(p)
      } else if (arg === '--fail-on-warn') failOnWarn = true
      else if (!arg.startsWith('--')) paths.push(arg)
      else throw new Error(`Unknown flag for doc-ci: ${arg}`)
    }
    return {
      mode: 'doc-ci',
      config: {
        sandboxDir,
        ...(configPath ? { configPath } : {}),
        ...(paths.length > 0 ? { paths } : {}),
        failOnWarn,
      },
    }
  }

  let sandboxDir = process.cwd()
  let specPath = ''
  let outputSvgPath: string | undefined
  let outputMermaidPath: string | undefined
  let writeMermaid = true
  let palette: DiagramPaletteName | undefined

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!
    const next = () => {
      const val = rest[i + 1]
      if (!val || val.startsWith('--')) throw new Error(`Missing value for ${arg}`)
      i += 1
      return val
    }
    if (arg === '--sandbox') sandboxDir = path.resolve(next())
    else if (arg === '--spec') specPath = next()
    else if (arg === '--output' || arg === '--svg') outputSvgPath = next()
    else if (arg === '--mermaid-output' || arg === '--mmd') outputMermaidPath = next()
    else if (arg === '--no-mermaid') writeMermaid = false
    else if (arg === '--palette') palette = DiagramPaletteNameSchema.parse(next())
    else if (!arg.startsWith('--') && !specPath) specPath = arg
    else throw new Error(`Unknown flag for doc-diagram: ${arg}`)
  }
  if (!specPath) {
    throw new Error('doc-diagram requires --spec <relative-path-to-spec.diagram.json>')
  }
  return {
    mode: 'doc-diagram',
    config: {
      sandboxDir,
      specPath,
      ...(outputSvgPath ? { outputSvgPath } : {}),
      ...(outputMermaidPath ? { outputMermaidPath } : {}),
      writeMermaid,
      ...(palette ? { palette } : {}),
    },
  }
}
