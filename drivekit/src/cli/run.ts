// DriveKit's command-line recovery tool. Runs on plain Node (no Electron), so it works on WinPE.
//
// Like the app it only ever reads disks. Recovered files are written by recoverFiles, the same
// code the app uses, with the same rules: names from the disk are sanitised and nothing is
// saved onto a drive that is being recovered.

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { carve } from '../engine/carve/carver'
import { isRawDevicePath, openDevice, SliceDevice, type BlockDevice, type OpenOptions } from '../engine/device'
import { readLogical, shiftExtents } from '../engine/extents'
import { quickScan } from '../engine/fs/detect'
import { readLayout } from '../engine/partitions'
import { checkTarget, recoverFiles } from '../main/recover'
import { volumeGuids } from '../main/volumes'
import { categoryOf, type DeviceLayout, type FileEntry, type FoundFile, type PartitionInfo } from '../shared/types'
import { parseIds, parseResults, RESULTS_FORMAT, type ResultsFile, type ResultsSource } from './results'
import { discoverSize, PROVISIONAL_SIZE, type SizeGuess } from './size'

export interface CliIo {
  stdout(text: string): void
  stderr(text: string): void
  /** Replaces openDevice (tests use in-memory disks). */
  open?(path: string, opts: OpenOptions): Promise<BlockDevice>
  /** Replaces the PowerShell volume-GUID lookup used by the "not onto the source drive" check. */
  guidsOf?(paths: string[]): Promise<string[]>
  /** Drive letters probed to find which volumes sit on a raw disk. Default C-Z. */
  probeLetters?: string[]
  /** Highest PhysicalDrive number `list` probes. Default 31. */
  maxDisk?: number
  signal?: AbortSignal
  cwd?: string
}

class UsageError extends Error {}

export const HELP = `DriveKit rescue tool (read-only scanning)

Usage:
  drivekit-cli list
      Physical disks \\\\.\\PhysicalDrive0..31 (needs administrator rights; WinPE has them).
  drivekit-cli layout <source> [--disk-size N] [--sector N]
      Partition table and file systems.
  drivekit-cli scan <source> [--offset N --size N] [--quick] [--deep] [--existing] [--out FILE] [--disk-size N] [--sector N]
      Finds deleted files. With neither --quick nor --deep, both run. --existing also lists files
      that are not deleted. Results are numbered and saved to FILE (default drivekit-results.json).
  drivekit-cli recover <results.json> <all|1,4,10-20> <outDir>
      Saves the chosen files into outDir, which must be on a different drive.

<source> is a disk number (0, 1, ...), \\\\.\\PhysicalDriveN, a drive letter (E:) or a disk image file.
Sizes accept K, M, G, T suffixes (powers of 1024).

Disk size: Windows reports 0 for raw disks and this tool has no native code to ask the driver,
so the size is read from the GPT backup header (exact), the file system (exact for volumes)
or the end of the last MBR partition (may miss unpartitioned space at the end). If none of these
works, or to scan beyond the last partition, pass --disk-size.
`

// ------------------------------------------------------------------ arguments

interface Args {
  pos: string[]
  flags: Map<string, string | true>
}

function parseArgs(argv: string[], valueFlags: string[], boolFlags: string[]): Args {
  const pos: string[] = []
  const flags = new Map<string, string | true>()
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (!a.startsWith('--')) {
      pos.push(a)
      continue
    }
    const name = a.slice(2)
    if (boolFlags.includes(name)) flags.set(name, true)
    else if (valueFlags.includes(name)) {
      const v = argv[++i]
      if (v === undefined) throw new UsageError(`--${name} needs a value`)
      flags.set(name, v)
    } else throw new UsageError(`Unknown option ${a}`)
  }
  return { pos, flags }
}

export function parseBytes(v: string, what: string): number {
  const m = /^(\d+)([KMGT]?)B?$/i.exec(v.trim())
  if (!m) throw new UsageError(`${what} must be a number of bytes, e.g. 1048576 or 64G (got "${v}")`)
  const mult = { '': 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[m[2]!.toUpperCase() as '' | 'K' | 'M' | 'G' | 'T']
  const n = Number(m[1]) * mult
  if (!Number.isSafeInteger(n)) throw new UsageError(`${what} is too large`)
  return n
}

function flagBytes(a: Args, name: string): number | undefined {
  const v = a.flags.get(name)
  return typeof v === 'string' ? parseBytes(v, `--${name}`) : undefined
}

// ------------------------------------------------------------------ sources

interface SourceSpec {
  path: string
  kind: 'disk' | 'volume' | 'image'
  letter?: string
}

export function resolveSource(arg: string): SourceSpec {
  let m = /^(?:disk|PhysicalDrive)?(\d{1,3})$/i.exec(arg) ?? /^\\\\\.\\PhysicalDrive(\d{1,3})$/i.exec(arg)
  if (m) return { path: `\\\\.\\PhysicalDrive${Number(m[1])}`, kind: 'disk' }
  m = /^([A-Za-z]):\\?$/.exec(arg) ?? /^\\\\\.\\([A-Za-z]):$/.exec(arg)
  if (m) return { path: `\\\\.\\${m[1]!.toUpperCase()}:`, kind: 'volume', letter: m[1]!.toUpperCase() }
  return { path: resolve(arg), kind: 'image' }
}

interface Opened {
  dev: BlockDevice
  spec: SourceSpec
  sectorSize: number
  guess: SizeGuess | null
}

async function openSource(io: CliIo, spec: SourceSpec, diskSize: number | undefined, sectorSize: number): Promise<Opened> {
  const open = io.open ?? openDevice
  if (spec.kind === 'image' && !isRawDevicePath(spec.path)) return { dev: await open(spec.path, {}), spec, sectorSize, guess: null }
  if (diskSize !== undefined) return { dev: await open(spec.path, { size: diskSize, sectorSize }), spec, sectorSize, guess: { size: diskSize, exact: true, how: '--disk-size' } }
  const probe = await open(spec.path, { size: PROVISIONAL_SIZE, sectorSize })
  let guess: SizeGuess
  try {
    guess = await discoverSize(probe, sectorSize)
  } finally {
    await probe.close()
  }
  // Round down to whole sectors: raw devices only accept sector-aligned reads.
  const size = Math.floor(guess.size / sectorSize) * sectorSize
  return { dev: await open(spec.path, { size, sectorSize }), spec, sectorSize, guess: { ...guess, size } }
}

function errCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException).code
}

/**
 * Where a mounted volume says it starts on its disk, and how long it is (bytes), from the
 * FAT/NTFS BPB (hidden sectors, total sectors) or the exFAT header (PartitionOffset,
 * VolumeLength). Null when the boot sector doesn't say (unknown layout, or a superfloppy with
 * offset 0). This also works for an unlocked BitLocker volume: reading \\.\E: returns the
 * decrypted boot sector, while the partition's own first sector holds the BitLocker header.
 */
export function volumePlacement(b: Buffer): { offset: number; length: number } | null {
  if (b.length < 512 || b[510] !== 0x55 || b[511] !== 0xaa) return null
  let offset: number
  let length: number
  if (b.toString('latin1', 3, 11) === 'EXFAT   ') {
    const shift = b[0x6c]!
    if (shift < 9 || shift > 12) return null
    offset = Number(b.readBigUInt64LE(0x40)) * 2 ** shift
    length = Number(b.readBigUInt64LE(0x48)) * 2 ** shift
  } else {
    const bps = b.readUInt16LE(11)
    const spc = b[13]!
    if (![512, 1024, 2048, 4096].includes(bps) || spc === 0 || (spc & (spc - 1)) !== 0) return null
    const total = b.toString('latin1', 3, 11) === 'NTFS    ' ? Number(b.readBigUInt64LE(0x28)) : b.readUInt16LE(0x13) || b.readUInt32LE(0x20)
    offset = b.readUInt32LE(0x1c) * bps
    length = total * bps
  }
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset <= 0 || length <= 0) return null
  return { offset, length }
}

/** NTFS leaves the partition's last sector for its backup boot sector; allow a little slack. */
const PLACEMENT_SLACK = 8 * 1024 * 1024

/**
 * Finds the drive letters whose volume is a partition of this disk, whatever its file system.
 * A letter matches a partition when the volume's first sector equals the partition's (any file
 * system DriveKit can't read, such as ReFS, included), or when the volume's boot sector places it
 * at the partition's offset with a matching length (an unlocked BitLocker volume). Needs no
 * PowerShell or WMI. A clone of the same volume on another disk also matches, which only makes
 * the save-location check stricter. `unmatched` lists partitions with an unknown file system that
 * no letter could be tied to: one of them may still have a letter, so the caller warns.
 */
export async function findLetters(io: CliIo, dev: BlockDevice, layout: DeviceLayout): Promise<{ letters: string[]; unchecked: string[]; unmatched: number[] }> {
  const open = io.open ?? openDevice
  const parts: { p: PartitionInfo; head: Buffer }[] = []
  for (const p of layout.partitions) {
    const head = Buffer.from(await dev.read(p.offset, 512))
    // An all-zero first sector (e.g. Microsoft Reserved) identifies nothing and holds no volume.
    if (head.length === 512 && head.some((x) => x !== 0)) parts.push({ p, head })
  }
  const letters: string[] = []
  const unchecked: string[] = []
  const matched = new Set<PartitionInfo>()
  if (!parts.length) return { letters, unchecked, unmatched: [] }
  for (const l of io.probeLetters ?? 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('')) {
    let vol: BlockDevice
    try {
      vol = await open(`\\\\.\\${l}:`, { size: 4096, sectorSize: 512 })
    } catch (e) {
      // No such drive, or a drive without media: nothing there to overwrite.
      if (errCode(e) === 'EACCES' || errCode(e) === 'EPERM') unchecked.push(l)
      continue
    }
    try {
      const b = await vol.read(0, 512)
      if (b.length !== 512) continue
      const at = volumePlacement(b)
      const hits = parts.filter(({ p, head }) => head.equals(b) || (at !== null && at.offset === p.offset && at.length <= p.size && p.size - at.length <= PLACEMENT_SLACK))
      if (hits.length) {
        letters.push(l)
        for (const h of hits) matched.add(h.p)
      }
    } catch {
      // Opened but unreadable: can't rule it out, so the caller warns about it.
      unchecked.push(l)
    } finally {
      await vol.close()
    }
  }
  const unmatched = parts.filter(({ p }) => p.fs === null && !matched.has(p)).map(({ p }) => p.index)
  return { letters, unchecked, unmatched }
}

function warnLetters(io: CliIo, r: { unchecked: string[]; unmatched: number[] }): void {
  if (r.unchecked.length) io.stderr(`Warning: could not read ${r.unchecked.map((l) => `${l}:`).join(' ')} to check whether they are on this disk. Do not save recovered files there.\n`)
  if (r.unmatched.length) io.stderr(`Warning: partition ${r.unmatched.join(', ')} on this disk has a file system DriveKit can't read (for example BitLocker or ReFS) and could not be tied to a drive letter. Do not save recovered files to a drive that may be on this disk.\n`)
}

async function sourceLetters(io: CliIo, o: Opened, layout: DeviceLayout): Promise<string[]> {
  if (o.spec.kind === 'volume') return [o.spec.letter!]
  if (o.spec.kind !== 'disk') return []
  const r = await findLetters(io, o.dev, layout)
  warnLetters(io, r)
  return r.letters
}

// ------------------------------------------------------------------ output helpers

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`
  const u = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024
    i++
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${u[i]}`
}

const FS_NAME: Record<string, string> = { ntfs: 'NTFS', fat12: 'FAT12', fat16: 'FAT16', fat32: 'FAT32', exfat: 'exFAT', hfsplus: 'HFS+' }

function partitionLine(p: PartitionInfo): string {
  const type = p.scheme === 'gpt' ? p.type : p.type ? `type ${p.type}` : ''
  return `  ${String(p.index).padStart(2)}  offset ${String(p.offset).padStart(14)}  ${fmtBytes(p.size).padStart(8)}  ${(p.fs ? FS_NAME[p.fs] : 'unknown').padEnd(7)}  ${type}${p.name ? `  "${p.name}"` : ''}`
}

function sizeLine(o: Opened): string {
  const g = o.guess
  if (!g) return `Size: ${fmtBytes(o.dev.size)} (${o.dev.size} bytes)`
  return `Size: ${g.exact ? '' : 'at least '}${fmtBytes(g.size)} (${g.size} bytes, from the ${g.how})`
}

function printLayout(io: CliIo, layout: DeviceLayout): void {
  const scheme = { gpt: 'GPT', mbr: 'MBR', none: 'no partition table' }[layout.scheme]
  io.stdout(`Partition table: ${scheme}\n`)
  if (!layout.partitions.length) io.stdout('  (no partitions found)\n')
  for (const p of layout.partitions) io.stdout(partitionLine(p) + '\n')
}

const STATUS_NAME = { deleted: 'deleted', existing: 'existing', carved: 'by content' }

function fileLine(f: FoundFile): string {
  const path = [f.volume, f.dir, f.name].filter(Boolean).join('/')
  return `${String(f.id).padStart(6)}  ${STATUS_NAME[f.status].padEnd(10)}  ${fmtBytes(f.size).padStart(8)}  ${f.quality.padEnd(11)}  ${path}`
}

// ------------------------------------------------------------------ commands

async function cmdList(io: CliIo, a: Args): Promise<number> {
  if (a.pos.length) throw new UsageError('list takes no arguments')
  const open = io.open ?? openDevice
  let found = 0
  for (let n = 0; n <= (io.maxDisk ?? 31); n++) {
    const path = `\\\\.\\PhysicalDrive${n}`
    let probe: BlockDevice
    try {
      probe = await open(path, { size: PROVISIONAL_SIZE, sectorSize: 512 })
    } catch (e) {
      if (errCode(e) === 'ENOENT') continue
      if (errCode(e) === 'EACCES' || errCode(e) === 'EPERM') {
        io.stderr(`Access to ${path} was denied. Run this tool as administrator.\n`)
        return 1
      }
      io.stdout(`Disk ${n}: can't open (${(e as Error).message})\n`)
      continue
    }
    found++
    try {
      let size: string
      try {
        const g = await discoverSize(probe)
        size = `${g.exact ? '' : 'at least '}${fmtBytes(g.size)}`
      } catch (e) {
        size = `size unknown: ${(e as Error).message}`
      }
      const layout = await readLayout(probe)
      const parts = layout.partitions.map((p) => `${p.index}:${p.fs ? FS_NAME[p.fs] : '?'} ${fmtBytes(p.size)}`).join(', ')
      io.stdout(`Disk ${n}  ${size}  ${{ gpt: 'GPT', mbr: 'MBR', none: 'no table' }[layout.scheme]}  ${parts || 'no partitions'}\n`)
    } finally {
      await probe.close()
    }
  }
  if (!found) io.stdout('No disks found.\n')
  return 0
}

async function withSource<T>(io: CliIo, a: Args, fn: (o: Opened, layout: DeviceLayout) => Promise<T>): Promise<T> {
  if (a.pos.length !== 1) throw new UsageError('Give exactly one source: a disk number, drive letter or image file')
  const sector = flagBytes(a, 'sector') ?? 512
  if (sector < 512 || sector > 65536 || (sector & (sector - 1)) !== 0) throw new UsageError('--sector must be a power of two from 512 to 65536')
  const o = await openSource(io, resolveSource(a.pos[0]!), flagBytes(a, 'disk-size'), sector)
  try {
    return await fn(o, await readLayout(o.dev))
  } finally {
    await o.dev.close()
  }
}

async function cmdLayout(io: CliIo, a: Args): Promise<number> {
  return withSource(io, a, async (o, layout) => {
    io.stdout(`${o.dev.path}\n${sizeLine(o)}\n`)
    printLayout(io, layout)
    if (o.spec.kind !== 'image') {
      const letters = await sourceLetters(io, o, layout)
      if (letters.length) io.stdout(`Drive letters on this source: ${letters.map((l) => `${l}:`).join(' ')}\n`)
    }
    return 0
  })
}

interface Stage {
  name: string
  mode: 'quick' | 'deep'
  offset: number
  size: number
  volume?: string
}

async function cmdScan(io: CliIo, a: Args): Promise<number> {
  let quick = a.flags.get('quick') === true
  let deep = a.flags.get('deep') === true
  if (!quick && !deep) quick = deep = true
  const includeExisting = a.flags.get('existing') === true
  const out = resolve(io.cwd ?? '.', (a.flags.get('out') as string | undefined) ?? 'drivekit-results.json')
  return withSource(io, a, async (o, layout) => {
    const dev = o.dev
    const offset = flagBytes(a, 'offset') ?? 0
    const size = flagBytes(a, 'size') ?? dev.size - offset
    if (size <= 0 || offset + size > dev.size) throw new UsageError(`Scan range ${offset}+${size} is outside the source (${dev.size} bytes)`)
    const letters = await sourceLetters(io, o, layout)
    // The results file is written too, so it gets the same "not onto the source drive" check.
    await checkTarget(dirname(out), letters, io.guidsOf ?? volumeGuids)

    io.stdout(`${dev.path}\n${sizeLine(o)}\n`)
    const inRange = (p: PartitionInfo) => p.offset >= offset && p.offset + p.size <= offset + size
    const wholeDisk = !layout.partitions.some((p) => p.offset === offset && p.size === size)
    const stages: Stage[] = []
    const notes: string[] = []
    if (quick) {
      const parts = layout.partitions.filter(inRange)
      for (const p of parts) {
        const label = `Partition ${p.index}`
        if (p.fs === 'ntfs') notes.push(`${label}: Quick Scan does not support NTFS yet, so only Deep Scan covers it.`)
        else if (p.fs === null) notes.push(`${label}: no FAT or exFAT file system found, so only Deep Scan covers it.`)
        else stages.push({ name: `Quick Scan, ${label}`, mode: 'quick', offset: p.offset, size: p.size, volume: wholeDisk ? label : undefined })
      }
      if (!parts.length) notes.push('No partitions were found in this range, so Quick Scan had nothing to read.')
    }
    if (deep) stages.push({ name: 'Deep Scan', mode: 'deep', offset, size })

    const files: FoundFile[] = []
    const quickStarts = new Set<number>()
    const errors: string[] = []
    let nextId = 1
    for (let i = 0; i < stages.length && !io.signal?.aborted; i++) {
      const st = stages[i]!
      io.stderr(`[${i + 1}/${stages.length}] ${st.name}\n`)
      const slice = new SliceDevice(dev, st.offset, st.size)
      let lastPct = -1
      const onProgress = (done: number, total: number) => {
        const pct = total ? Math.floor((done / total) * 10) * 10 : 100
        if (pct > lastPct) {
          lastPct = pct
          io.stderr(`  ${pct}%\n`)
        }
      }
      const add = (f: FileEntry) => {
        const e = { ...f, extents: shiftExtents(f.extents, st.offset) }
        const first = e.extents[0]?.offset
        if (st.mode === 'quick' && first !== undefined && first >= 0) quickStarts.add(first)
        // Deep Scan finds many files Quick Scan already named; keep the named copy.
        if (st.mode === 'deep' && first !== undefined && quickStarts.has(first)) return
        files.push({ ...e, id: nextId++, ...(st.volume ? { volume: st.volume } : {}) })
      }
      try {
        if (st.mode === 'quick') {
          await quickScan(slice, { includeExisting, signal: io.signal, onFound: add, onProgress })
        } else {
          await carve(slice, {
            signal: io.signal,
            onProgress,
            onFound: (h) =>
              add({
                origin: 'carved',
                status: 'carved',
                name: `file_${h.offset.toString(16).padStart(10, '0')}.${h.ext}`,
                dir: h.ext,
                ext: h.ext,
                category: categoryOf(h.ext),
                size: h.length,
                quality: h.truncated ? 'partial' : 'unknown',
                extents: [{ offset: h.offset, length: h.length }],
                note: h.truncated ? 'Cut off at the end of the scanned area' : undefined
              })
          })
        }
      } catch (e) {
        errors.push(`${st.name}: ${(e as Error).message}`)
      }
    }

    const source: ResultsSource = { path: dev.path, kind: o.spec.kind, size: dev.size, sectorSize: o.sectorSize, letters }
    const results: ResultsFile = { format: RESULTS_FORMAT, version: 1, createdAt: new Date().toISOString(), source, range: { offset, size }, files }
    await mkdir(dirname(out), { recursive: true })
    await writeFile(out, JSON.stringify(results), 'utf8')

    if (files.length) {
      io.stdout(`${'#'.padStart(6)}  ${'Found'.padEnd(10)}  ${'Size'.padStart(8)}  ${'Quality'.padEnd(11)}  Path\n`)
      for (const f of files) io.stdout(fileLine(f) + '\n')
    }
    for (const n of notes) io.stdout(`Note: ${n}\n`)
    for (const e of errors) io.stderr(`Error: ${e}\n`)
    if (io.signal?.aborted) io.stdout('Scan stopped early; the results so far were saved.\n')
    io.stdout(`${files.length} file(s) found. Results saved to ${out}\n`)
    if (files.length) io.stdout(`Recover with: drivekit-cli recover "${out}" all <folder on another drive>\n`)
    return errors.length && !files.length ? 1 : 0
  })
}

async function cmdRecover(io: CliIo, a: Args): Promise<number> {
  if (a.pos.length !== 3) throw new UsageError('recover needs <results.json> <all|numbers> <outDir>')
  const [resultsPath, idSpec, outArg] = a.pos as [string, string, string]
  const results = parseResults(await readFile(resolve(io.cwd ?? '.', resultsPath), 'utf8'))
  const ids = parseIds(idSpec, new Set(results.files.map((f) => f.id)))
  const files = ids === 'all' ? results.files : results.files.filter((f) => ids.includes(f.id))
  if (!files.length) throw new Error('The results file lists no files')
  const outDir = resolve(io.cwd ?? '.', outArg)
  const src = results.source
  const raw = isRawDevicePath(src.path)
  if (src.kind !== 'image' && !raw) throw new Error(`Not a valid DriveKit results file: source ${src.path} is not a raw device`)
  const open = io.open ?? openDevice
  const dev = await open(src.path, raw ? { size: src.size, sectorSize: src.sectorSize } : {})
  try {
    if (dev.size < src.size) throw new Error(`${src.path} is now smaller than when it was scanned (${dev.size} < ${src.size} bytes). Is it the same disk?`)
    // Letters can change between scan and recovery (and WinPE assigns its own), so look again.
    const letters = new Set(src.letters)
    if (src.kind === 'volume') letters.add(/^\\\\\.\\([A-Z]):$/i.exec(src.path)![1]!.toUpperCase())
    if (src.kind === 'disk') {
      const r = await findLetters(io, dev, await readLayout(dev))
      warnLetters(io, r)
      for (const l of r.letters) letters.add(l)
    }
    await checkTarget(outDir, [...letters], io.guidsOf ?? volumeGuids)
    let lastPct = -1
    const r = await recoverFiles(
      files,
      outDir,
      (f, off, len) => readLogical(dev, f.extents, off, len),
      (done, total) => {
        const pct = Math.floor((done / total) * 10) * 10
        if (pct > lastPct) {
          lastPct = pct
          io.stderr(`  ${done}/${total} files\n`)
        }
      },
      io.signal
    )
    io.stdout(`Recovered ${r.recovered} of ${files.length} file(s), ${fmtBytes(r.bytes)}, into ${r.folder}\n`)
    for (const f of r.failed) io.stdout(`  Failed: ${f.name}: ${f.error}\n`)
    return r.failed.length ? 1 : 0
  } finally {
    await dev.close()
  }
}

/** Runs one CLI command. `argv` is the arguments after the script name. Resolves with the exit code. */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const [cmd, ...rest] = argv
  try {
    switch (cmd) {
      case 'list':
        return await cmdList(io, parseArgs(rest, [], []))
      case 'layout':
        return await cmdLayout(io, parseArgs(rest, ['disk-size', 'sector'], []))
      case 'scan':
        return await cmdScan(io, parseArgs(rest, ['offset', 'size', 'out', 'disk-size', 'sector'], ['quick', 'deep', 'existing']))
      case 'recover':
        return await cmdRecover(io, parseArgs(rest, [], []))
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        io.stdout(HELP)
        return cmd === undefined ? 2 : 0
      default:
        throw new UsageError(`Unknown command "${cmd}"`)
    }
  } catch (e) {
    if (e instanceof UsageError) {
      io.stderr(`${e.message}\nRun "drivekit-cli help" for usage.\n`)
      return 2
    }
    io.stderr(`Error: ${(e as Error).message}\n`)
    return 1
  }
}
