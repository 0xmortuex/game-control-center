// Checks the disk-index scanner (src/main/tools/mft) against a folder walk on a REAL drive.
//
//   Run in an ADMINISTRATOR terminal (reading a raw volume needs it):
//     node scripts/check-disk-index.mjs "C:\Program Files"
//     node scripts/check-disk-index.mjs C:\          (the whole drive: the index counts what a walk cannot open)
//
//   Add  --explain "<folder>"  to dump every file record naming that folder as its parent, with raw facts:
//     node scripts/check-disk-index.mjs "C:\Program Files" --explain "C:\Program Files\WindowsApps.tmp"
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
const explainAt = process.argv.includes('--explain') ? process.argv[process.argv.indexOf('--explain') + 1] : null
if (process.argv.includes('--explain') && !explainAt) {
  console.error('--explain needs a folder path.')
  process.exit(2)
}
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
const { applyFixups, describeRecord, ROOT_RECORD } = require(path.join(out, 'main/tools/mft/ntfs.js'))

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

  // Which folders account for a difference: every folder of each tree by path, with its own files' count and bytes.
  const folders = (tree) => {
    const map = new Map()
    const stack = [tree.rootId]
    while (stack.length > 0) {
      const id = stack.pop()
      const v = tree.view(id)
      const own = v.children.filter((c) => c.kind !== 'dir')
      map.set(v.node.path.toLowerCase(), { files: own.reduce((n, c) => n + c.files, 0), size: own.reduce((n, c) => n + c.size, 0), path: v.node.path })
      for (const c of v.children) if (c.kind === 'dir') stack.push(c.id)
    }
    return map
  }
  const u = data.stats.unplaced
  if (u) {
    console.log(`\nRecords the reader could not place: bad fixup ${u.badFixup}, bad header ${u.badHeader}, unnamed folders ${u.unnamedDirs}, unnamed files ${u.unnamedFiles}; folders cut off from the root ${u.lostDirs} (${u.filesInLostDirs} files directly in them).`)
    for (const r of u.lostRoots) console.log(`   lost subtree root: record ${r.ref} "${r.name}" whose parent is record ${r.parent}`)
  }
  const idx = folders(viaIndex)
  const walk = folders(viaWalk)
  const onlyWalk = [...walk].filter(([k]) => !idx.has(k)).map(([, v]) => v)
  const onlyIndex = [...idx].filter(([k]) => !walk.has(k)).map(([, v]) => v)
  const differ = [...walk].filter(([k, v]) => idx.has(k) && idx.get(k).files !== v.files).map(([k, v]) => ({ path: v.path, walk: v.files, index: idx.get(k).files }))
  console.log(`\nFolders only the walk found: ${onlyWalk.length}; only the index found: ${onlyIndex.length}; in both with a different number of files: ${differ.length}.`)
  const show = (title, list) => {
    if (list.length === 0) return
    console.log(title)
    for (const x of list.slice(0, 15)) console.log('   ' + x)
  }
  show('Only the walk found (path, files, size):', onlyWalk.sort((a, b) => b.files - a.files).map((f) => `${f.path}  ${f.files} files  ${fmtBytes(f.size)}`))
  show('Only the index found:', onlyIndex.sort((a, b) => b.files - a.files).map((f) => `${f.path}  ${f.files} files  ${fmtBytes(f.size)}`))
  show('Different file counts (walk vs index):', differ.sort((a, b) => Math.abs(b.walk - b.index) - Math.abs(a.walk - a.index)).map((d) => `${d.path}  walk ${d.walk}, index ${d.index}`))
  if (explainAt) await explain(source, located, data, explainAt)
} finally {
  await handle.close()
  fs.rmSync(out, { recursive: true, force: true })
}

// --explain: for one folder, list every file record in the table that has a name whose parent is that folder, with the raw facts,
// say which of them the scanner counts, and look up the names a real directory listing shows that no such record explains.
async function explain(source, located, data, folder) {
  const norm = folder.replace(/[\\/]+$/, '')
  if (!/^[A-Za-z]:/.test(norm)) throw new Error('--explain needs a full path like C:\\Program Files\\Something')
  // Resolve the folder to its record number through the index, one name at a time.
  const kids = new Map()
  for (const d of data.dirs) {
    if (d.ref === d.parent) continue
    if (!kids.has(d.parent)) kids.set(d.parent, [])
    kids.get(d.parent).push(d)
  }
  let ref = ROOT_RECORD
  for (const seg of norm.slice(3).split('\\').filter(Boolean)) {
    const next = (kids.get(ref) ?? []).find((d) => d.name.toLowerCase() === seg.toLowerCase())
    if (!next) {
      console.log(`\n--explain: "${seg}" is not a folder of the index under record ${ref}; cannot resolve ${folder}.`)
      return
    }
    ref = next.ref
  }
  let listing = []
  try {
    listing = fs.readdirSync(norm, { withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => e.name)
  } catch (err) {
    console.log(`--explain: the folder cannot be listed the ordinary way (${err.message}).`)
  }
  const wanted = new Set(listing.map((n) => n.toLowerCase()))
  console.log(`\n--explain ${folder}: folder is record ${ref}; the ordinary listing shows ${listing.length} files.`)

  const { boot, runs, records } = located
  const mine = [] // records with a name whose parent is `ref`
  const ext = new Map() // base record number -> its extension records
  const byName = new Map() // wanted name (lower case) -> records carrying that name anywhere
  let unreadable = 0
  let recordNo = 0
  let carry = Buffer.alloc(0)
  for (const run of runs) {
    if (recordNo >= records) break
    if (run.lcn === null) {
      recordNo += Math.floor((run.clusters * boot.bytesPerCluster) / boot.recordSize)
      continue
    }
    let remaining = run.clusters * boot.bytesPerCluster
    let pos = run.lcn * boot.bytesPerCluster
    while (remaining > 0 && recordNo < records) {
      const want = Math.min(4 * 1024 * 1024, remaining)
      const got = await source.readAt(pos, want)
      pos += want
      remaining -= want
      const buf = carry.length ? Buffer.concat([carry, got]) : got
      const whole = Math.floor(buf.length / boot.recordSize) * boot.recordSize
      for (let off = 0; off < whole && recordNo < records; off += boot.recordSize, recordNo++) {
        if (buf.readUInt32LE(off) !== 0x454c4946) continue
        const f = applyFixups(buf, off, boot.recordSize) ? describeRecord(buf, off, boot.recordSize) : null
        if (!f) {
          unreadable++
          continue
        }
        const entry = { no: recordNo, f }
        if (f.base !== 0) {
          if (!ext.has(f.base)) ext.set(f.base, [])
          ext.get(f.base).push(entry)
        }
        if (f.names.some((n) => n.parent === ref)) mine.push(entry)
        for (const n of f.names) {
          const k = n.name.toLowerCase()
          if (!wanted.has(k)) continue
          if (!byName.has(k)) byName.set(k, [])
          byName.get(k).push({ no: recordNo, f, n })
        }
      }
      carry = Buffer.from(buf.subarray(whole))
    }
  }
  const hex = (n) => '0x' + (n >>> 0).toString(16)
  const LINKS = new Set([0xa000000c, 0xa0000003])
  const nsName = ['POSIX', 'Win32', 'DOS', 'Win32+DOS']
  const verdict = (e) => {
    const f = e.f
    if (!f.inUse) return 'NOT COUNTED: record not in use'
    if (f.base !== 0) return 'extension record (counted through its base record)'
    if (f.isDirectory) return 'folder'
    if (f.reparseTag !== null && LINKS.has(f.reparseTag >>> 0)) return 'counted as a link (not a file)'
    if (!f.names.some((n) => n.parent === ref && n.namespace !== 2)) return 'NOT COUNTED: only a DOS name in this folder'
    return 'counted'
  }
  console.log(`${mine.length} records name this folder as a parent (${unreadable} records with a file signature could not be read at all).`)
  const tally = {}
  let shown = 0
  for (const e of mine) {
    const v = verdict(e)
    tally[v] = (tally[v] ?? 0) + 1
    // Always show anything not counted; show the first 20 counted ones.
    if (v === 'counted' && ++shown > 20) continue
    const f = e.f
    const ex = ext.get(e.no) ?? []
    console.log(`record ${e.no}  ${v}`)
    console.log(`   flags ${hex(f.flags)} (${f.inUse ? 'in use' : 'free'}${f.isDirectory ? ', folder' : ''}), sequence ${f.sequence}, base ${f.base} (seq ${f.baseSequence}), size ${f.dataSize}, reparse ${f.reparseTag === null ? '-' : hex(f.reparseTag)}, attribute list ${f.hasAttributeList}, extension records ${ex.map((x) => x.no).join(',') || '-'}`)
    console.log(`   attributes ${f.attributes.map((a) => hex(a.type) + (a.nonResident ? 'N' : 'R') + (a.name ? ':' + a.name : '')).join(' ')}`)
    for (const n of f.names) console.log(`   name "${n.name}" ${nsName[n.namespace] ?? n.namespace}, parent ${n.parent} (seq ${n.parentSequence})`)
  }
  console.log('Tally:', JSON.stringify(tally))
  // Names the ordinary listing shows: where does the table have them?
  const noRecord = listing.filter((name) => !(byName.get(name.toLowerCase()) ?? []).some((h) => h.n.parent === ref))
  console.log(`\nNames in the ordinary listing with NO record naming this folder as parent: ${noRecord.length} of ${listing.length}.`)
  for (const name of noRecord.slice(0, 25)) {
    const elsewhere = byName.get(name.toLowerCase()) ?? []
    if (elsewhere.length === 0) console.log(`   "${name}": no record anywhere carries this name (served from somewhere else, e.g. a filter driver)`)
    else for (const h of elsewhere.slice(0, 3)) console.log(`   "${name}": record ${h.no} ${h.f.inUse ? 'in use' : 'free'}, parent ${h.n.parent} (seq ${h.n.parentSequence}), reparse ${h.f.reparseTag === null ? '-' : hex(h.f.reparseTag)}, ${verdict(h)}`)
  }
}
