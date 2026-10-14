// Coverage report without a coverage provider (none is installed, and none is added as a dependency).
//
// Lists the modules of src/main and src/shared that NO test file imports, directly or through another
// module a test imports. A module that is only reached through another module is listed separately
// ("indirect only"): it runs in tests, but nothing exercises it on its own.
//
// Run: node scripts/untested-modules.mjs [--json] [--strict]
//   --strict  exit non-zero when a module has no test at all (default: report only)
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const json = process.argv.includes('--json')
const strict = process.argv.includes('--strict')

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name)
    if (e.isDirectory()) walk(f, out)
    else if (/\.(ts|tsx|mjs)$/.test(e.name)) out.push(f)
  }
  return out
}

const sourceFiles = [...walk(path.join(root, 'src', 'main')), ...walk(path.join(root, 'src', 'shared'))].filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'))
const testFiles = walk(path.join(root, 'tests')).filter((f) => /\.test\.ts$/.test(f))
const known = new Set(sourceFiles.map((f) => path.normalize(f)))

function resolveSpecifier(from, spec) {
  if (!spec.startsWith('.')) return null
  const base = path.resolve(path.dirname(from), spec)
  for (const c of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) if (fs.existsSync(c) && fs.statSync(c).isFile()) return path.normalize(c)
  return null
}

const SPEC = /(?:from\s+|import\s*\(\s*|require\s*\(\s*|vi\.mock\s*\(\s*|vi\.importActual\s*\(\s*|import\s+)['"]([^'"]+)['"]/g
function importsOf(file) {
  const text = fs.readFileSync(file, 'utf8')
  const found = []
  for (const m of text.matchAll(SPEC)) {
    const r = resolveSpecifier(file, m[1])
    if (r !== null) found.push(r)
  }
  return found
}

const graph = new Map()
for (const f of sourceFiles) graph.set(path.normalize(f), importsOf(f))

const direct = new Set()
for (const t of testFiles) for (const r of importsOf(t)) if (known.has(r)) direct.add(r)

const reached = new Set(direct)
const queue = [...direct]
while (queue.length > 0) {
  const f = queue.pop()
  for (const next of graph.get(f) ?? []) {
    if (known.has(next) && !reached.has(next)) {
      reached.add(next)
      queue.push(next)
    }
  }
}

const rel = (f) => path.relative(root, f).split(path.sep).join('/')
const none = sourceFiles.map(path.normalize).filter((f) => !reached.has(f)).map(rel).sort()
const indirect = sourceFiles.map(path.normalize).filter((f) => reached.has(f) && !direct.has(f)).map(rel).sort()

if (json) {
  console.log(JSON.stringify({ modules: sourceFiles.length, tests: testFiles.length, direct: direct.size, indirectOnly: indirect, untested: none }, null, 2))
} else {
  console.log(`${sourceFiles.length} modules in src/main and src/shared, ${testFiles.length} test files`)
  console.log(`${direct.size} imported directly by a test, ${indirect.length} reached only through another module, ${none.length} with no test at all\n`)
  console.log('No test reaches these:')
  for (const f of none) console.log('  ' + f)
  console.log('\nReached only indirectly (no test of their own):')
  for (const f of indirect) console.log('  ' + f)
}
process.exit(strict && none.length > 0 ? 1 : 0)
