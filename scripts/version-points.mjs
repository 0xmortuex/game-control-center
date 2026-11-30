// Works out the release version from the commit history with a point system.
//
// Every non-merge commit on HEAD is scored by its subject line:
//   breaking  100 points  subject contains "BREAKING"
//   feature    10 points  anything that is not a fix or upkeep
//   fix         3 points  fix / bug / crash / stop / no longer / prevent / wrong ...
//   upkeep      1 point   docs, README, tests, lint, screenshots, audits, refactors
//
// Points turn into MAJOR.MINOR.PATCH like a counter:
//   MAJOR = points / 1000, MINOR = (points % 1000) / 100, PATCH = points % 100
//
// Usage: node scripts/version-points.mjs          prints the breakdown and the version
//        node scripts/version-points.mjs --write  also sets "version" in package.json
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const POINTS = { breaking: 100, feature: 10, fix: 3, upkeep: 1 }

const UPKEEP = /^(docs?|readme|tests?|chore|refactor|lint|ci|style|a11y-audit|screenshots?|document|merge)\b|readme|screenshot|code map|typecheck|eslint|\bprettier\b/i
const FIX = /\bfix(es|ed)?\b|\bbugs?\b|\bcrash|\bno longer\b|\bstops?\b|\bprevent|\bregression|\bwrong\b|\bbroken\b|\bfails?\b|\bcorrect(ly|s)?\b|\bdead code\b/i

export function classify(subject) {
  if (/BREAKING/.test(subject)) return 'breaking'
  if (UPKEEP.test(subject)) return 'upkeep'
  if (FIX.test(subject)) return 'fix'
  return 'feature'
}

export function versionFromPoints(points) {
  return `${Math.floor(points / 1000)}.${Math.floor((points % 1000) / 100)}.${points % 100}`
}

const subjects = execFileSync('git', ['log', '--no-merges', '--format=%s', 'HEAD'], { cwd: root, encoding: 'utf8' })
  .split('\n')
  .filter((s) => s.trim() !== '')
if (subjects.length === 0) throw new Error('no commits found on HEAD')

const counts = { breaking: 0, feature: 0, fix: 0, upkeep: 0 }
for (const s of subjects) counts[classify(s)]++
const points = Object.entries(counts).reduce((sum, [kind, n]) => sum + n * POINTS[kind], 0)
const version = versionFromPoints(points)

console.log(`commits: ${subjects.length}`)
for (const [kind, n] of Object.entries(counts)) console.log(`  ${kind.padEnd(8)} ${String(n).padStart(4)} x ${String(POINTS[kind]).padStart(3)} = ${n * POINTS[kind]}`)
console.log(`points:  ${points}`)
console.log(`version: ${version}`)

if (process.argv.includes('--write')) {
  const file = path.join(root, 'package.json')
  const text = fs.readFileSync(file, 'utf8')
  const next = text.replace(/("version":\s*")[^"]+(")/, `$1${version}$2`)
  if (next === text && !text.includes(`"version": "${version}"`)) throw new Error('could not find "version" in package.json')
  fs.writeFileSync(file, next)
  console.log(`package.json version set to ${version}`)
}
