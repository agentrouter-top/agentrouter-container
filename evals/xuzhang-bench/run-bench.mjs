#!/usr/bin/env node
// XuZhang Benchmark CLI — executes 7-scenario x 3-method reference suite or custom pluggable candidates.
import { parseMethodSelector } from './src/loader.ts'
import { renderMarkdownReport, writeReportArtifacts } from './src/report.ts'
import { runBenchmark } from './src/runner.ts'

function printHelp() {
  console.log(`Usage: node evals/xuzhang-bench/run-bench.mjs [options]

Options:
  --methods <list>          Comma-separated built-in methods: a,b,c or full ids (default: a,b,c)
  --scenario <id>           Run only a single scenario (e.g. S01-gov-bid-tech-proposal)
  --candidate-dir <dir>     Score a custom candidate directory (<scenario-id>/*.md or flat with --scenario)
  --candidate-json <file>   Score a custom candidate JSON map { "<scenario-id>": [{ label, content }] }
  --method-name <name>      Display name for custom candidate (default: "Custom Candidate")
  --compare-builtins        Also run built-in methods alongside --candidate-dir / --candidate-json
  --out-dir <dir>           Write scorecard.json and report.md into <dir>
  --skip-ooxml              Skip real .docx build & round-trip extraction (fast mode; default: false)
  --json                    Print JSON report to stdout instead of Markdown table
  -h, --help                Show this help text
`)
}

function parseArgs(argv) {
  const opts = {
    methods: undefined,
    scenario: undefined,
    candidateDir: undefined,
    candidateJson: undefined,
    methodName: undefined,
    compareBuiltins: false,
    outDir: undefined,
    skipOoxml: false,
    json: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '-h' || a === '--help') opts.help = true
    else if (a === '--methods' && argv[i + 1]) opts.methods = argv[++i]
    else if (a === '--scenario' && argv[i + 1]) opts.scenario = argv[++i]
    else if (a === '--candidate-dir' && argv[i + 1]) opts.candidateDir = argv[++i]
    else if (a === '--candidate-json' && argv[i + 1]) opts.candidateJson = argv[++i]
    else if (a === '--method-name' && argv[i + 1]) opts.methodName = argv[++i]
    else if (a === '--compare-builtins') opts.compareBuiltins = true
    else if (a === '--out-dir' && argv[i + 1]) opts.outDir = argv[++i]
    else if (a === '--skip-ooxml') opts.skipOoxml = true
    else if (a === '--json') opts.json = true
    else {
      throw new Error(`Unknown or incomplete CLI argument: ${a}`)
    }
  }
  return opts
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    return
  }

  const methods = opts.methods ? parseMethodSelector(opts.methods) : undefined
  const report = await runBenchmark({
    scenarioId: opts.scenario,
    methods,
    customCandidateDir: opts.candidateDir,
    customCandidateJson: opts.candidateJson,
    customMethodName: opts.methodName,
    includeBuiltinsWithCustom: opts.compareBuiltins || Boolean(opts.methods),
    skipOoxml: opts.skipOoxml,
  })

  if (opts.outDir) {
    const written = writeReportArtifacts(opts.outDir, report)
    if (!opts.json) {
      console.error(`[xuzhang-bench] Artifacts written: ${written.jsonPath}, ${written.mdPath}`)
    }
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(renderMarkdownReport(report))
  }
}

main().catch((err) => {
  console.error(`[xuzhang-bench] ERROR: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
