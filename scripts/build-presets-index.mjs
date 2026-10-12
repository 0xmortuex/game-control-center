// Validates every file in resources/game-presets and writes index.json.
//
//   node scripts/build-presets-index.mjs          validate and (re)write index.json
//   node scripts/build-presets-index.mjs --check  validate and compare index.json, write nothing
//
// It uses the SAME zod schema the app loads with (src/shared/preset-schema.ts,
// self-contained on purpose). It exits 1 when any file is invalid, when an id
// does not match its file name, or when two files share an id. The app skips
// invalid files at startup and logs them; this script is how you find them
// before shipping.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const dir = path.join(root, 'resources', 'game-presets')
const check = process.argv.includes('--check')

// The schema is TypeScript and the package is CommonJS, so compile it in memory with the repo's own
// TypeScript and evaluate it. No temporary files, no extra dependency.
const require = createRequire(path.join(root, 'package.json'))
const ts = require('typescript')
const source = fs.readFileSync(path.join(root, 'src', 'shared', 'preset-schema.ts'), 'utf8')
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
const mod = { exports: {} }
new Function('require', 'module', 'exports', compiled.outputText)(require, mod, mod.exports)
const { gamePresetSchema, presetIndexSchema } = mod.exports

const problems = []
const entries = []
const seen = new Map()

for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'index.json').sort()) {
  let raw
  try {
    raw = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'))
  } catch (err) {
    problems.push(`${file}: not JSON (${err.message})`)
    continue
  }
  const parsed = gamePresetSchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    problems.push(`${file}: ${issue ? `${issue.path.join('.') || '(root)'}: ${issue.message}` : 'schema mismatch'}`)
    continue
  }
  const p = parsed.data
  if (`${p.id}.json` !== file) problems.push(`${file}: id "${p.id}" does not match the file name`)
  if (seen.has(p.id)) problems.push(`${file}: id "${p.id}" is also used by ${seen.get(p.id)}`)
  seen.set(p.id, file)
  const gameExes = p.exes.filter((e) => e.role === 'game' || /^game \(/.test(e.role) || /^legacy game exe/.test(e.role))
  entries.push({
    id: p.id,
    file,
    name: p.name,
    genre: p.genre,
    confidence: p.confidence,
    generic: p.id.startsWith('generic-'),
    exesVerified: gameExes.filter((e) => e.verified).length,
    exesTotal: gameExes.length
  })
}

if (problems.length > 0) {
  console.error(`${problems.length} problem(s):`)
  for (const p of problems) console.error(`  ${p}`)
  process.exit(1)
}

const index = presetIndexSchema.parse({ version: 1, count: entries.length, presets: entries })
const text = `${JSON.stringify(index, null, 2)}\n`
const target = path.join(dir, 'index.json')

const generic = entries.filter((e) => e.generic).length
const games = entries.length - generic
const byConf = {}
for (const e of entries) byConf[e.confidence] = (byConf[e.confidence] ?? 0) + 1
const unverified = entries.filter((e) => !e.generic && e.exesVerified === 0).length
console.log(`${entries.length} presets valid: ${games} games, ${generic} generic. Confidence: ${JSON.stringify(byConf)}. Games with no verified game program name: ${unverified}.`)

if (check) {
  const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null
  if (current !== text) {
    console.error('index.json is missing or out of date. Run: node scripts/build-presets-index.mjs')
    process.exit(1)
  }
  console.log('index.json is up to date.')
} else {
  fs.writeFileSync(target, text)
  console.log(`wrote ${path.relative(root, target)}`)
}
