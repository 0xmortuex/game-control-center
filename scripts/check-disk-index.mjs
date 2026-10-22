// Checks the disk-index scanner (src/main/tools/mft) against a folder walk on a REAL drive.
//
//   Run in an ADMINISTRATOR terminal (reading a raw volume needs it):
//     node scripts/check-disk-index.mjs "C:\Program Files"
//     node scripts/check-disk-index.mjs C:\          (the whole drive: the index counts what a walk cannot open)
//
// It reads the drive's file table the way the helper does, cuts the folder out of it, walks the
// same folder the ordinary way, and prints both side by side with the speed of each. Nothing is
// written anywhere. Exit code 1 when the two disagree by more than a small allowance (files and
// folders change while a scan runs, and a walk cannot open some folders).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const ts = require('typescript')

const target = process.argv[2]
if (!target || !/^[A-Za-z]:\\/.test(target)) {
  console.error('Give a folder or drive on an NTFS drive, e.g.  node scripts/check-disk-index.mjs "C:\\Program Files"')
  process.exit(2)
}

// Compile the scanner's TypeScript to a temporary folder (nothing in the repo is touched).
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-disk-index-'))
const compile = (rel) => {
  const dest = path.join(out, rel.replace(/^src[\\/]/, '').replace(/\.ts$/, '.js'))
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const text = ts.transpileModule(fs.readFileSync(path.join(root, rel), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText
  fs.writeFileSync(dest, text)
}
for (const f of ['src/main/tools/space.ts', 'src/main/tools/walk.ts', 'src/main/tools/allowlist.ts', 'src/shared/tools.ts', 'src/shared/space-mft.ts', 'src/main/tools/mft/ntfs.ts', 'src/main/tools/mft/scan.ts']) compile(f)
const { SpaceTree } = require(path.join(out, 'main/tools/space.js'))
const { locateMft, scanMft } = require(path.join(out, 'main/tools/mft/scan.js'))

const letter = target[0].toUpperCase()
const fmtBytes = (n) => (n >= 1e9 ? (n / 1e9).toFixed(2) + ' GB' : (n / 1e6).toFixed(1) + ' MB')
const pct = (a, b) => (b === 0 ? (a === 0 ? 0 : 100) : (Math.abs(a - b) / b) * 100)

let handle
try {
  handle = await fs.promises.open(`\\\\.\\${letter}:`, 'r')
} catch (err) {
  console.error(`Could not open drive ${letter}: for reading (${err.message}). Run this in an administrator terminal.`)
  fs.rmSync(out, { recursive: true, force: true })
  process.exit(2)
}
try {
  const source = {
    async readAt(position, length) {
      const buf = Buffer.allocUnsafe(length)
      const { bytesRead } = await handle.read(buf, 0, length, position)
      return buf.subarray(0, bytesRead)
    }
  }
  const t0 = Date.now()
  const located = await locateMft(source)
  const data = await scanMft(source, located, {})
  const indexRead = Date.now() - t0
  const viaIndex = SpaceTree.fromMft(target, data, Date.now() - t0)
  const indexTotal = Date.now() - t0

  const w0 = Date.now()
  const viaWalk = await SpaceTree.scan(target, {})
  const walkMs = Date.now() - w0

  const a = viaIndex.summary()
  const b = viaWalk.summary()
  const rate = (files, ms) => (ms > 0 ? Math.round((files / ms) * 1000).toLocaleString() : 'n/a')
  console.log(`Volume ${letter}:  ${located.records.toLocaleString()} file records, ${data.stats.dirs.toLocaleString()} folders, ${data.stats.files.toLocaleString()} files on the whole drive.`)
  console.log(`Reading the whole drive's file table took ${indexRead} ms; cutting ${target} out of it brought the total to ${indexTotal} ms.\n`)
  console.log('                       disk index        folder walk')
  console.log(`files                  ${String(a.scannedFiles).padStart(14)}  ${String(b.scannedFiles).padStart(14)}`)
  console.log(`folders                ${String(a.scannedDirs).padStart(14)}  ${String(b.scannedDirs).padStart(14)}`)
  console.log(`size                   ${fmtBytes(a.root.size).padStart(14)}  ${fmtBytes(b.root.size).padStart(14)}`)
  console.log(`links not followed     ${String(a.skippedLinks).padStart(14)}  ${String(b.skippedLinks).padStart(14)}`)
  console.log(`folders walk could not open                      ${String(b.unreadableDirs).padStart(5)}`)
  console.log(`time                   ${(indexTotal + ' ms').padStart(14)}  ${(walkMs + ' ms').padStart(14)}`)
  console.log(`files per second       ${rate(a.scannedFiles, indexTotal).padStart(14)}  ${rate(b.scannedFiles, walkMs).padStart(14)}`)
  const speedup = walkMs / Math.max(1, indexTotal)
  console.log(`\nThe disk index was ${speedup.toFixed(1)}x as fast${b.unreadableDirs > 0 ? '' : ''}.`)

  // Allowance: things change while two scans run, and the walk cannot see folders it may not open.
  const fileGap = pct(a.scannedFiles, b.scannedFiles)
  const sizeGap = pct(a.root.size, b.root.size)
  const allowed = b.unreadableDirs > 0 ? 8 : 1
  const ok = fileGap <= allowed && sizeGap <= allowed
  console.log(`Difference: files ${fileGap.toFixed(2)} %, size ${sizeGap.toFixed(2)} % (allowed ${allowed} %${b.unreadableDirs > 0 ? ', because the walk could not open some folders' : ''}).`)
  console.log(ok ? 'RESULT: PASS' : 'RESULT: FAIL - the two disagree more than a moving disk explains; please send this output.')
  process.exitCode = ok ? 0 : 1
} finally {
  await handle.close()
  fs.rmSync(out, { recursive: true, force: true })
}
