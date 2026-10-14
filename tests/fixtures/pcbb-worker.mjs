// Child process for the append-atomicity test: node pcbb-worker.mjs <pcbb.cjs> <dir> <count> <tag>
// Appends <count> note events through the exported library, as fast as it can.
import { createRequire } from 'node:module'
import process from 'node:process'

const [bundle, dir, countText, tag] = process.argv.slice(2)
const pcbb = createRequire(import.meta.url)(bundle)
const writer = pcbb.createWriter({
  dir,
  src: 'gcc',
  onProblem: (m) => {
    process.stderr.write(`${m}\n`)
    process.exitCode = 3
  }
})
const count = Number(countText)
for (let i = 0; i < count; i++) {
  // Vary the length (up to the 200 character limit) so lines differ in size.
  const pad = 'x'.repeat((i * 7) % 120)
  const r = writer.emit({ kind: 'note', game: `Worker ${tag}`, data: { text: `${tag}:${i}:${pad}` } })
  if (!r.ok) {
    process.stderr.write(`emit failed: ${r.reason}\n`)
    process.exitCode = 4
    break
  }
}
