// Block-level disk image backups, stored in a backup set next to the same header, key, lock and
// run folders the file backups use.
//
// A source (disk, partition, or a disk read partly from shadow copies) is cut into fixed blocks
// (4 MiB by default). Every run reads the whole source and hashes every block (SHA-256):
//   full          stores every non-zero block
//   incremental   stores blocks whose hash differs from the previous complete run of any kind
//   differential  stores blocks whose hash differs from the last complete full run
// All-zero blocks are never stored (there is deliberately no file system parser, so free space is
// imaged too; zeroed free space costs nothing). Every run's index maps EVERY block of the source,
// pointing at the run that holds its bytes, so restoring any run needs only that run's index, and
// pruning keeps exactly the packs a kept run references (an older full stays as long as anything
// depends on it).
//
// Layout inside the set folder:
//   <runId>/blobs/<n>.blk   pack files: block records back to back, each in the backup blob
//                           format (codec.ts encodeRecord: "DKB2" | flags | [iv] | data | [tag]),
//                           gzip when it helps, AES-256-GCM with the set key when encrypted. The
//                           GCM binding is "<setId>/<runId>/<n>.blk@<offset>", so a record only
//                           decrypts in the slot it was written to.
//   <runId>/manifest.json   written last, atomically; marks the run complete.
// Manifest, plain set:
//   { format: 2, kind: "image", setId, runId, mode, base, startedAt, finishedAt, encrypted: false,
//     summary, blobs, image: ImageContent }
// Manifest, encrypted set (same outer format and MAC as file manifests, see store.ts):
//   { format: 2, encrypted: true, body, mac }, body = { kind: "image", setId, runId, mode, base,
//     startedAt, finishedAt, summary, blobs, sealed }, sealed = AES-256-GCM of ImageContent with
//     AAD "DKI2|<setId>|<runId>". Block hashes are inside the sealed part.
// summary uses the file-run fields: files = blocks, totalBytes = image size, stored = blocks stored
// by this run, storedBytes = bytes of this run's packs. blobs lists every pack the run needs, with
// its size and SHA-256, so packs can be checked and pruned without the password.

import { createHash } from 'node:crypto'
import { lstat, mkdir, open, rm, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { writeSidecar } from '../clone/image'
import { openWritable, type WritableDevice } from '../clone/writable'
import type { BlockDevice } from '../device'
import { blobBinding, decodeRecord, encodeRecord, hashStream, hmacHex, openText, sealText } from './codec'
import { writeJsonAtomic } from './config'
import { stamp } from './run'
import {
  blobPath,
  checkIndexFields,
  checkRunFields,
  ensureSetDir,
  listRunFolders,
  openSet,
  readManifestJson,
  readRunIndex,
  readSealedBody,
  resolveKey,
  RUN_ID_RE,
  withLock,
  type BlobRef
} from './store'
import type { BackupMode, BackupSetConfig, ProgressFn, RunResult, SetHeader } from './types'

export const IMAGE_BLOCK_SIZE = 4 * 1024 * 1024
/** A pack file is closed and the next one started before it would grow past this. */
export const PACK_LIMIT = 1024 * 1024 * 1024
const MIN_BLOCK = 64 * 1024
const MAX_BLOCK = 16 * 1024 * 1024
/** Header, IV and tag around a record's data (codec.ts). */
const RECORD_OVERHEAD = 5 + 12 + 16
const MAX_BLOCKS = 50_000_000
const HEX64 = /^[a-f0-9]{64}$/

/** Where the imaged bytes came from, recorded in every run. */
export interface ImageSourceInfo {
  description: string
  kind: 'disk' | 'partition'
  disk: number | null
  partition: number | null
  /** Byte offset of the partition on its disk (0 for a whole disk). */
  offset: number
  sectorSize: number
  uniqueId: string | null
  /** Drive letters that were read from Volume Shadow Copy snapshots. */
  snapshots: string[]
}

/** What a run images: the bytes (`dev`) and a description of them. */
export interface ImageSource {
  dev: BlockDevice
  info: ImageSourceInfo
}

/** [index into runs, pack number, offset in the pack, record length, SHA-256 of the block]. null = all zeros. */
export type BlockRef = [number, number, number, number, string]

export interface ImageContent {
  source: ImageSourceInfo
  size: number
  blockSize: number
  /** SHA-256 of the whole image (zero blocks included). */
  sha256: string
  /** Run ids the block refs point into. */
  runs: string[]
  blocks: (BlockRef | null)[]
  notes: string[]
}

export interface ImageManifest {
  setId: string
  runId: string
  mode: BackupMode
  base: string | null
  startedAt: number
  finishedAt: number
  summary: { files: number; totalBytes: number; stored: number; storedBytes: number; errors: number }
  blobs: BlobRef[]
  content: ImageContent
}

export interface ImageRunOptions {
  mode: BackupMode
  password?: string
  key?: Buffer | null
  onProgress?: ProgressFn
  signal?: AbortSignal
  /** Block size for a new chain (tests use small blocks). Default IMAGE_BLOCK_SIZE. */
  blockSize?: number
  /** For tests: pack file size limit. */
  packLimit?: number
  /** For tests: fixed clock. */
  now?: () => Date
}

export interface ImageRunResult extends RunResult {
  kind: 'image'
  size: number
  blockSize: number
  zeroBlocks: number
  /** Blocks that matched the base run and point at its stored bytes. */
  reusedBlocks: number
  sha256: string
}

const imageAad = (setId: string, runId: string) => `DKI2|${setId}|${runId}`
const packName = (n: number) => `${n}.blk`
const recordBind = (setId: string, runId: string, pack: number, offset: number) => blobBinding(setId, runId, `${packName(pack)}@${offset}`)
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex')
const stampOf = (runId: string) => RUN_ID_RE.exec(runId)?.[1] ?? ''

function blockCount(size: number, blockSize: number): number {
  return Math.ceil(size / blockSize)
}

function blockLen(c: Pick<ImageContent, 'size' | 'blockSize'>, i: number): number {
  return Math.min(c.blockSize, c.size - i * c.blockSize)
}

function checkBlockSize(bs: number): number {
  if (!Number.isSafeInteger(bs) || bs < MIN_BLOCK || bs > MAX_BLOCK || (bs & (bs - 1)) !== 0) throw new Error(`Image block size must be a power of two from ${MIN_BLOCK} to ${MAX_BLOCK} bytes`)
  return bs
}

let zeroBuf = Buffer.alloc(0)

/** A shared all-zero buffer of `n` bytes. Callers only read it. */
function zerosOf(n: number): Buffer {
  if (zeroBuf.length < n) zeroBuf = Buffer.alloc(n)
  return zeroBuf.subarray(0, n)
}

// ------------------------------------------------------------------ manifest

function int(v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max
}

function parseSource(v: unknown, runId: string): ImageSourceInfo {
  const bad = () => new Error(`Manifest of run ${runId} has an invalid image source`)
  if (!v || typeof v !== 'object') throw bad()
  const o = v as Record<string, unknown>
  if (typeof o.description !== 'string' || o.description.length > 1000) throw bad()
  if (o.kind !== 'disk' && o.kind !== 'partition') throw bad()
  if (o.disk !== null && !int(o.disk, 0, 999)) throw bad()
  if (o.partition !== null && !int(o.partition, 0, 999)) throw bad()
  if (!int(o.offset) || !int(o.sectorSize, 1, 65536)) throw bad()
  if (o.uniqueId !== null && (typeof o.uniqueId !== 'string' || o.uniqueId.length > 512)) throw bad()
  if (!Array.isArray(o.snapshots) || !o.snapshots.every((s) => typeof s === 'string' && /^[A-Z]$/.test(s))) throw bad()
  return {
    description: o.description,
    kind: o.kind,
    disk: o.disk as number | null,
    partition: o.partition as number | null,
    offset: o.offset,
    sectorSize: o.sectorSize,
    uniqueId: o.uniqueId as string | null,
    snapshots: o.snapshots as string[]
  }
}

/** Validates an image run's content (untrusted: read from the backup folder) against its pack list. */
function parseContent(v: unknown, runId: string, blobs: BlobRef[]): ImageContent {
  const bad = (what: string) => new Error(`Manifest of run ${runId} is damaged (${what})`)
  if (!v || typeof v !== 'object') throw bad('no image record')
  const o = v as Record<string, unknown>
  const source = parseSource(o.source, runId)
  if (!int(o.size, 1)) throw bad('size')
  if (!int(o.blockSize, MIN_BLOCK, MAX_BLOCK) || (o.blockSize & (o.blockSize - 1)) !== 0) throw bad('block size')
  const size = o.size
  const blockSize = o.blockSize
  if (typeof o.sha256 !== 'string' || !HEX64.test(o.sha256)) throw bad('image hash')
  if (!Array.isArray(o.runs) || o.runs.length > 100_000 || !o.runs.every((r) => typeof r === 'string' && RUN_ID_RE.test(r))) throw bad('run list')
  const runs = o.runs as string[]
  const own = stampOf(runId)
  // A run can only point at itself or at runs made before it.
  if (runs.some((r) => stampOf(r) > own)) throw bad('refers to a later run')
  const n = blockCount(size, blockSize)
  if (n > MAX_BLOCKS || !Array.isArray(o.blocks) || o.blocks.length !== n) throw bad('block count')
  const packs = new Map(blobs.map((b) => [`${b.run}/${b.blob}`, b]))
  const blocks = o.blocks as unknown[]
  for (let i = 0; i < n; i++) {
    const e = blocks[i]
    if (e === null) continue
    if (!Array.isArray(e) || e.length !== 5) throw bad(`block ${i}`)
    const [r, p, off, len, h] = e as unknown[]
    if (!int(r, 0, runs.length - 1) || !int(p, 1, 999_999_999) || !int(off) || !int(len, 1, blockSize + RECORD_OVERHEAD) || typeof h !== 'string' || !HEX64.test(h)) throw bad(`block ${i}`)
    const pack = packs.get(`${runs[r]}/${packName(p)}`)
    if (!pack) throw bad(`block ${i} points at a pack that is not listed`)
    if (off + len > pack.blobSize) throw bad(`block ${i} lies outside its pack`)
  }
  const notes = Array.isArray(o.notes) ? o.notes.filter((x): x is string => typeof x === 'string') : []
  return { source, size, blockSize, sha256: o.sha256, runs, blocks: blocks as (BlockRef | null)[], notes }
}

/** Writes an image run's manifest atomically: sealed and authenticated for encrypted sets, plain otherwise. */
export async function writeImageManifest(setDir: string, header: SetHeader, m: ImageManifest, key: Buffer | null): Promise<void> {
  const file = join(setDir, m.runId, 'manifest.json')
  const common = { setId: m.setId, runId: m.runId, mode: m.mode, base: m.base, startedAt: m.startedAt, finishedAt: m.finishedAt, summary: m.summary, blobs: m.blobs }
  if (!header.encryption) return writeJsonAtomic(file, { format: 2, kind: 'image', ...common, encrypted: false, image: m.content }, { compact: true })
  if (!key) throw new Error('Internal error: writing an encrypted manifest needs the key')
  const text = JSON.stringify({ kind: 'image', ...common, sealed: sealText(key, imageAad(m.setId, m.runId), JSON.stringify(m.content)) })
  await writeJsonAtomic(file, { format: 2, encrypted: true, body: text, mac: hmacHex(key, text) })
}

/** Reads and checks an image run's manifest. Encrypted sets need the key (the MAC is checked first). */
export async function readImageManifest(setDir: string, runId: string, header: SetHeader, key: Buffer | null): Promise<ImageManifest> {
  const outer = await readManifestJson(setDir, runId)
  let fields: Record<string, unknown>
  let rawContent: unknown
  if (!header.encryption) {
    if (outer.encrypted === true) throw new Error(`Manifest of run ${runId} is encrypted although the set is not`)
    if (outer.kind !== 'image') throw new Error(`Run ${runId} is not a disk image run`)
    checkRunFields(outer, header.id, runId)
    checkIndexFields(outer, runId)
    fields = outer
    rawContent = outer.image
  } else {
    if (!key) throw new Error('This backup set is encrypted: enter its password')
    const body = readSealedBody(outer, header, runId, key)
    if (body.kind !== 'image') throw new Error(`Run ${runId} is not a disk image run`)
    try {
      rawContent = JSON.parse(openText(key, imageAad(header.id, runId), body.sealed))
    } catch (e) {
      throw new Error(`Manifest of run ${runId}: ${(e as Error).message}`)
    }
    fields = body as unknown as Record<string, unknown>
  }
  const blobs = fields.blobs as BlobRef[]
  return {
    setId: header.id,
    runId,
    mode: fields.mode as BackupMode,
    base: fields.base as string | null,
    startedAt: fields.startedAt as number,
    finishedAt: fields.finishedAt as number,
    summary: fields.summary as ImageManifest['summary'],
    blobs,
    content: parseContent(rawContent, runId, blobs)
  }
}

// ------------------------------------------------------------------ backup

/** Appends records to numbered pack files in a run's blobs folder, hashing every byte written. */
class PackWriter {
  private fh: FileHandle | null = null
  private no = 0
  private pos = 0
  private hash = createHash('sha256')
  readonly done: BlobRef[] = []

  constructor(
    private dir: string,
    private runId: string,
    private limit: number,
    private maxRecord: number
  ) {}

  /** Where the next record (at most maxRecord bytes) goes. Starts a new pack when this one is full. */
  async reserve(): Promise<{ pack: number; offset: number }> {
    if (this.fh && this.pos > 0 && this.pos + this.maxRecord > this.limit) await this.closePack()
    if (!this.fh) {
      this.no++
      this.fh = await open(join(this.dir, packName(this.no)), 'wx')
      this.pos = 0
      this.hash = createHash('sha256')
    }
    return { pack: this.no, offset: this.pos }
  }

  async append(rec: Buffer): Promise<void> {
    if (!this.fh) throw new Error('Internal error: no pack is open')
    if (rec.length > this.maxRecord) throw new Error('Internal error: record larger than reserved')
    let done = 0
    while (done < rec.length) {
      const { bytesWritten } = await this.fh.write(rec, done, rec.length - done, this.pos + done)
      if (bytesWritten <= 0) throw new Error(`Writing ${packName(this.no)} stopped`)
      done += bytesWritten
    }
    this.hash.update(rec)
    this.pos += rec.length
  }

  private async closePack(): Promise<void> {
    const fh = this.fh!
    this.fh = null
    try {
      // The manifest that points into this pack is written later; the pack must reach the disk first.
      await fh.sync()
    } catch (e) {
      try {
        await fh.close()
      } catch (closeErr) {
        throw new Error(`${(e as Error).message}. Also could not close ${packName(this.no)}: ${(closeErr as Error).message}`)
      }
      throw e
    }
    await fh.close()
    this.done.push({ run: this.runId, blob: packName(this.no), blobSha256: this.hash.digest('hex'), blobSize: this.pos })
  }

  async finish(): Promise<void> {
    if (this.fh) await this.closePack()
  }

  async abort(): Promise<void> {
    const fh = this.fh
    this.fh = null
    await fh?.close()
  }

  get storedBytes(): number {
    return this.done.reduce((a, b) => a + b.blobSize, 0)
  }
}

/**
 * Images `source` into the set. The run folder is removed again if the run fails or is cancelled
 * (signal), so earlier runs are never affected. A base run whose manifest can't be read, or whose
 * size or block size differs from the source, is not used (a full run is made instead, with a note).
 */
export async function runImageBackup(cfg: BackupSetConfig, source: ImageSource, opts: ImageRunOptions): Promise<ImageRunResult> {
  if (cfg.kind !== 'image') throw new Error(`"${cfg.name}" is not a disk image set`)
  const dev = source.dev
  if (!Number.isSafeInteger(dev.size) || dev.size <= 0) throw new Error(`The image source ${dev.path} has no size`)
  const { dir: setDir, header } = await ensureSetDir(cfg)
  const key = await resolveKey(header, { password: opts.password, key: opts.key })
  return withLock(setDir, async () => {
    const complete = (await listRunFolders(setDir)).filter((f) => f.state === 'complete').map((f) => f.id)
    const notes: string[] = []
    let mode = opts.mode
    let base: ImageManifest | null = null
    let blockSize = checkBlockSize(opts.blockSize ?? IMAGE_BLOCK_SIZE)
    if (mode !== 'full') {
      const unreadable = new Set<string>()
      const tryRead = async (id: string): Promise<ImageManifest | null> => {
        if (unreadable.has(id)) return null
        try {
          return await readImageManifest(setDir, id, header, key)
        } catch (e) {
          notes.push(`Run ${id} could not be read (${(e as Error).message}), so it was not used as the base.`)
          unreadable.add(id)
          return null
        }
      }
      let lastFull: ImageManifest | null = null
      for (const id of [...complete].reverse()) if (id.endsWith('-full') && (lastFull = await tryRead(id))) break
      if (!lastFull) {
        notes.push(`${complete.some((id) => id.endsWith('-full')) ? 'No readable full backup was found' : 'No full backup existed yet'}, so this ${mode} run was made as a full backup.`)
        mode = 'full'
      } else if (mode === 'differential') base = lastFull
      else {
        for (const id of [...complete].reverse()) {
          if (id === lastFull.runId) break
          if ((base = await tryRead(id))) break
        }
        base ??= lastFull
      }
      if (base && base.content.size !== dev.size) {
        notes.push(`The source is now ${dev.size} bytes but was ${base.content.size} bytes in run ${base.runId}, so this run was made as a full backup.`)
        base = null
        mode = 'full'
      }
      if (base) blockSize = base.content.blockSize
    }

    const now = opts.now ?? (() => new Date())
    let started = now()
    let runId = ''
    let runDir = ''
    for (let i = 0; i < 1000; i++) {
      runId = `${stamp(new Date(started.getTime() + i))}-${mode}`
      runDir = join(setDir, runId)
      try {
        await mkdir(runDir)
        break
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
        runId = ''
      }
    }
    if (!runId) throw new Error('Could not create a run folder (too many runs at the same time)')
    started = now()

    const packs = new PackWriter(join(runDir, 'blobs'), runId, Math.max(opts.packLimit ?? PACK_LIMIT, blockSize + RECORD_OVERHEAD), blockSize + RECORD_OVERHEAD)
    try {
      await mkdir(join(runDir, 'blobs'))
      const size = dev.size
      const n = blockCount(size, blockSize)
      const runs: string[] = []
      const runIndex = new Map<string, number>()
      const ref = (id: string) => {
        let i = runIndex.get(id)
        if (i === undefined) {
          i = runs.length
          runs.push(id)
          runIndex.set(id, i)
        }
        return i
      }
      const whole = createHash('sha256')
      const blocks: (BlockRef | null)[] = []
      let zeroBlocks = 0
      let reused = 0
      let stored = 0
      const read = (i: number) => {
        const p = dev.read(i * blockSize, Math.min(blockSize, size - i * blockSize))
        // Awaited on the next turn of the loop or drained below; this only stops an early exit from leaving it unhandled.
        p.catch(() => undefined)
        return p
      }
      // The one read started ahead of the loop, if any. Every exit waits for it, so the caller can
      // close the disk or release its snapshot as soon as this returns or throws.
      let next: Promise<Buffer> | null = null
      opts.onProgress?.({ phase: 'backing up', done: 0, total: size, bytes: 0 })
      try {
        for (let i = 0; i < n; i++) {
          opts.signal?.throwIfAborted()
          const len = Math.min(blockSize, size - i * blockSize)
          const cur: Promise<Buffer> = next ?? read(i)
          next = null
          const data = await cur
          // Read the next block while this one is hashed, compressed and written.
          // No read may start once the run is cancelled (the signal can fire while the read above is awaited).
          opts.signal?.throwIfAborted()
          if (i + 1 < n) next = read(i + 1)
          if (data.length !== len) throw new Error(`Short read from ${dev.path} at byte ${i * blockSize}: got ${data.length} of ${len} bytes`)
          whole.update(data)
          if (data.equals(zerosOf(len))) {
            blocks.push(null)
            zeroBlocks++
          } else {
            const h = sha256(data)
            const prev = base?.content.blocks[i]
            if (base && prev && prev[4] === h) {
              blocks.push([ref(base.content.runs[prev[0]]!), prev[1], prev[2], prev[3], h])
              reused++
            } else {
              const at = await packs.reserve()
              const rec = await encodeRecord(data, { gzip: cfg.compression, key, bind: recordBind(cfg.id, runId, at.pack, at.offset) })
              await packs.append(rec)
              blocks.push([ref(runId), at.pack, at.offset, rec.length, h])
              stored++
            }
          }
          opts.onProgress?.({ phase: 'backing up', done: i * blockSize + len, total: size, bytes: i * blockSize + len })
        }
      } finally {
        if (next) await Promise.allSettled([next])
      }
      await packs.finish()

      // Every pack the index points into, with size and hash (this run's from the writer, older ones from the base).
      const known = new Map<string, BlobRef>([...(base?.blobs ?? []), ...packs.done].map((b) => [`${b.run}/${b.blob}`, b]))
      const used = new Map<string, BlobRef>()
      for (const b of blocks) {
        if (!b) continue
        const k = `${runs[b[0]]}/${packName(b[1])}`
        if (used.has(k)) continue
        const info = known.get(k)
        if (!info) throw new Error(`Internal error: pack ${k} is not known`)
        used.set(k, info)
      }
      const sha = whole.digest('hex')
      const manifest: ImageManifest = {
        setId: cfg.id,
        runId,
        mode,
        base: base?.runId ?? null,
        startedAt: started.getTime(),
        finishedAt: now().getTime(),
        summary: { files: n, totalBytes: size, stored, storedBytes: packs.storedBytes, errors: 0 },
        blobs: [...used.values()],
        content: { source: source.info, size, blockSize, sha256: sha, runs, blocks, notes }
      }
      await writeImageManifest(setDir, header, manifest, key)
      return {
        kind: 'image',
        runId,
        mode,
        files: n,
        totalBytes: size,
        stored,
        storedBytes: packs.storedBytes,
        errors: [],
        skipped: [],
        notes,
        size,
        blockSize,
        zeroBlocks,
        reusedBlocks: reused,
        sha256: sha
      }
    } catch (e) {
      const problems: string[] = []
      try {
        await packs.abort()
      } catch (cleanup) {
        problems.push(`could not close the unfinished pack: ${(cleanup as Error).message}`)
      }
      // The run never got a manifest, so nothing references its folder: remove it.
      try {
        await rm(runDir, { recursive: true, force: true })
      } catch (cleanup) {
        problems.push(`could not remove the unfinished run folder ${runDir}: ${(cleanup as Error).message}`)
      }
      if (problems.length) throw new Error(`${(e as Error).message}. Also ${problems.join('; ')}`)
      throw e
    }
  })
}

// ------------------------------------------------------------------ reading blocks back

/** Reads records out of pack files, keeping each pack open until close(). */
class PackReader {
  private open = new Map<string, FileHandle>()

  constructor(private setDir: string) {}

  async record(run: string, pack: number, offset: number, length: number): Promise<Buffer> {
    const k = `${run}/${packName(pack)}`
    let fh = this.open.get(k)
    if (!fh) {
      fh = await open(blobPath(this.setDir, { run, blob: packName(pack) }), 'r')
      this.open.set(k, fh)
    }
    const buf = Buffer.alloc(length)
    let done = 0
    while (done < length) {
      const { bytesRead } = await fh.read(buf, done, length - done, offset + done)
      if (bytesRead === 0) throw new Error(`Pack ${k} is shorter than its index says (truncated)`)
      done += bytesRead
    }
    return buf
  }

  async close(): Promise<void> {
    const all = [...this.open.values()]
    this.open.clear()
    for (const fh of all) await fh.close()
  }
}

/** Decodes block `i` of an image run and checks it against the index hash. */
async function readBlock(reader: PackReader, m: ImageManifest, i: number, key: Buffer | null): Promise<Buffer> {
  const len = blockLen(m.content, i)
  const b = m.content.blocks[i]
  if (!b) return zerosOf(len)
  const run = m.content.runs[b[0]]!
  let data: Buffer
  try {
    const rec = await reader.record(run, b[1], b[2], b[3])
    data = await decodeRecord(rec, key, { bind: recordBind(m.setId, run, b[1], b[2]), size: len })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`Block ${i} is stored in ${run}/${packName(b[1])}, which is missing`)
    throw new Error(`Block ${i} (stored in ${run}/${packName(b[1])}): ${(e as Error).message}`)
  }
  if (sha256(data) !== b[4]) throw new Error(`Block ${i} (stored in ${run}/${packName(b[1])}) does not match its checksum (damaged)`)
  return data
}

export interface ImageRestoreOptions {
  /** Whether DriveKit's own settings say the set is encrypted. */
  expectEncrypted: boolean
  password?: string
  key?: Buffer | null
  onProgress?: ProgressFn
  signal?: AbortSignal
  /** The target is a new, zero-filled file, so all-zero blocks are not written. */
  zeroed?: boolean
  /** Read the target back afterwards and compare every block (default true). */
  verify?: boolean
}

export interface ImageRestoreResult {
  runId: string
  size: number
  sha256: string
  bytesWritten: number
  zeroBlocks: number
  verified: boolean
  source: ImageSourceInfo
}

/** Closes the reader after the work failed; a close failure is added to the original error, never replaces it. */
async function closeAfterFailure(reader: { close(): Promise<void> }, e: unknown): Promise<never> {
  try {
    await reader.close()
  } catch (closeErr) {
    throw new Error(`${(e as Error).message}. Also could not close the backup packs: ${(closeErr as Error).message}`)
  }
  throw e
}

async function restoreInto(setDir: string, m: ImageManifest, key: Buffer | null, target: WritableDevice, opts: ImageRestoreOptions): Promise<ImageRestoreResult> {
  const c = m.content
  if (target.size !== c.size) throw new Error(`The target is ${target.size} bytes but the image is ${c.size} bytes`)
  const n = c.blocks.length
  const reader = new PackReader(setDir)
  const whole = createHash('sha256')
  let written = 0
  let zeroBlocks = 0
  try {
    opts.onProgress?.({ phase: 'restoring', done: 0, total: c.size, bytes: 0 })
    for (let i = 0; i < n; i++) {
      opts.signal?.throwIfAborted()
      const data = await readBlock(reader, m, i, key)
      whole.update(data)
      if (!c.blocks[i]) zeroBlocks++
      if (c.blocks[i] || !opts.zeroed) {
        await target.write(i * c.blockSize, data)
        written += data.length
      }
      opts.onProgress?.({ phase: 'restoring', done: i * c.blockSize + data.length, total: c.size, bytes: written })
    }
  } catch (e) {
    await closeAfterFailure(reader, e)
  }
  await reader.close()
  await target.flush()
  const sha = whole.digest('hex')
  if (sha !== c.sha256) throw new Error('The rebuilt image does not match the SHA-256 recorded when it was backed up (damaged or tampered)')
  let verified = false
  if (opts.verify !== false) {
    const bad: number[] = []
    for (let i = 0; i < n; i++) {
      opts.signal?.throwIfAborted()
      const len = blockLen(c, i)
      const got = await target.read(i * c.blockSize, len)
      const want = c.blocks[i]
      const ok = got.length === len && (want ? sha256(got) === want[4] : got.equals(zerosOf(len)))
      if (!ok) bad.push(i)
      opts.onProgress?.({ phase: 'verifying', done: i * c.blockSize + len, total: c.size, bytes: written })
    }
    if (bad.length) throw new Error(`Verification failed: ${bad.length} block(s) read back from the target differ from the backup (first at byte ${bad[0]! * c.blockSize})`)
    verified = true
  }
  return { runId: m.runId, size: c.size, sha256: sha, bytesWritten: written, zeroBlocks, verified, source: c.source }
}

async function openImageRun(setDir: string, runId: string, opts: Pick<ImageRestoreOptions, 'expectEncrypted' | 'password' | 'key'>): Promise<{ m: ImageManifest; key: Buffer | null }> {
  const header = await openSet(setDir, opts.expectEncrypted)
  const key = await resolveKey(header, { password: opts.password, key: opts.key })
  return { m: await readImageManifest(setDir, runId, header, key), key }
}

/** Rebuilds the full image of a run onto `target` (exactly the image size), checks the whole-image hash and, by default, reads it back. */
export async function restoreImageRun(setDir: string, runId: string, target: WritableDevice, opts: ImageRestoreOptions): Promise<ImageRestoreResult> {
  const { m, key } = await openImageRun(setDir, runId, opts)
  return restoreInto(setDir, m, key, target, opts)
}

export interface ImageExportResult extends ImageRestoreResult {
  path: string
  sidecarPath: string
}

/**
 * Rebuilds a run as a raw .img file plus the .json description Clone & Migrate's "Restore image"
 * checks (SHA-256), so the image can be written to a disk through Clone's confirmed write path.
 * A failed or cancelled export removes the file.
 */
export async function exportImageRun(
  setDir: string,
  runId: string,
  path: string,
  opts: Omit<ImageRestoreOptions, 'zeroed'> & { overwrite: boolean }
): Promise<ImageExportResult> {
  const { m, key } = await openImageRun(setDir, runId, opts)
  const target = await openWritable(path, { create: { size: m.content.size, overwrite: opts.overwrite } })
  let res: ImageRestoreResult
  try {
    res = await restoreInto(setDir, m, key, target, { ...opts, zeroed: true })
  } catch (e) {
    const problems: string[] = []
    try {
      await target.close()
    } catch (cleanup) {
      problems.push(`could not close ${path}: ${(cleanup as Error).message}`)
    }
    try {
      await rm(path, { force: true })
    } catch (cleanup) {
      problems.push(`could not remove ${path}: ${(cleanup as Error).message}`)
    }
    if (problems.length) throw new Error(`${(e as Error).message}. Also ${problems.join('; ')}`)
    throw e
  }
  await target.close()
  const sidecarPath = await writeSidecar(path, {
    format: 'drivekit-image',
    version: 1,
    createdAt: new Date().toISOString(),
    source: { description: `${m.content.source.description} (backup run ${runId})`, kind: m.content.source.kind, size: m.content.size, scheme: 'unknown' },
    size: m.content.size,
    mode: 'sector',
    sha256: res.sha256
  })
  return { ...res, path, sidecarPath }
}

// ------------------------------------------------------------------ verify

export interface ImageVerifyResult {
  runs: string[]
  /** True when blocks were decoded and compared with their checksums (needs the password of an encrypted set). */
  deep: boolean
  packs: number
  blocks: number
  damaged: { run: string; block: number | null; pack: string; problem: string }[]
  /** Runs whose manifest could not be read or authenticated. */
  unreadable: { run: string; problem: string }[]
}

/**
 * Checks every pack the given runs (default: every complete run) need: size and SHA-256 of the
 * stored bytes. With the password (or for plain sets) every stored block is also decoded and its
 * content hash compared; a record shared by several runs is decoded once and reported for each.
 */
export async function verifyImageSet(
  setDir: string,
  opts: { expectEncrypted: boolean; password?: string; key?: Buffer | null; runIds?: string[]; onProgress?: ProgressFn; signal?: AbortSignal }
): Promise<ImageVerifyResult> {
  const header = await openSet(setDir, opts.expectEncrypted)
  const deep = !header.encryption || !!opts.key || !!opts.password
  const key = deep ? await resolveKey(header, { password: opts.password, key: opts.key }) : null
  const runIds = opts.runIds ?? (await listRunFolders(setDir)).filter((f) => f.state === 'complete').map((f) => f.id)
  const result: ImageVerifyResult = { runs: runIds, deep, packs: 0, blocks: 0, damaged: [], unreadable: [] }
  const packs = new Map<string, BlobRef>()
  const manifests: ImageManifest[] = []
  for (const id of runIds) {
    try {
      if (deep) {
        const m = await readImageManifest(setDir, id, header, key)
        manifests.push(m)
        for (const b of m.blobs) packs.set(`${b.run}/${b.blob}`, b)
      } else {
        for (const b of (await readRunIndex(setDir, id, header, null)).blobs) packs.set(`${b.run}/${b.blob}`, b)
      }
    } catch (e) {
      result.unreadable.push({ run: id, problem: (e as Error).message })
    }
  }
  const users = (k: string) => (deep ? manifests.filter((m) => m.blobs.some((b) => `${b.run}/${b.blob}` === k)).map((m) => m.runId) : runIds)
  const records = new Map<string, { m: ImageManifest; i: number }[]>()
  for (const m of manifests)
    m.content.blocks.forEach((b, i) => {
      if (!b) return
      const k = `${m.content.runs[b[0]]}/${packName(b[1])}@${b[2]}`
      const list = records.get(k)
      if (list) list.push({ m, i })
      else records.set(k, [{ m, i }])
    })
  const total = packs.size + records.size
  let done = 0
  for (const [k, p] of packs) {
    opts.signal?.throwIfAborted()
    opts.onProgress?.({ phase: 'verifying', done: done++, total, bytes: 0, current: k })
    let problem: string | null = null
    try {
      const file = blobPath(setDir, p)
      const st = await lstat(file)
      if (st.size !== p.blobSize) problem = `Stored size is ${st.size} bytes, expected ${p.blobSize}`
      else if ((await hashStream(file)) !== p.blobSha256) problem = 'Stored bytes do not match their checksum'
    } catch (e) {
      problem = (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'Stored pack is missing' : (e as Error).message
    }
    result.packs++
    if (problem) for (const run of users(k)) result.damaged.push({ run, block: null, pack: k, problem })
  }
  const reader = new PackReader(setDir)
  try {
    for (const [k, list] of records) {
      opts.signal?.throwIfAborted()
      opts.onProgress?.({ phase: 'verifying', done: done++, total, bytes: 0, current: k })
      const { m, i } = list[0]!
      let problem: string | null = null
      try {
        await readBlock(reader, m, i, key)
      } catch (e) {
        problem = (e as Error).message
      }
      result.blocks++
      if (problem) for (const u of list) result.damaged.push({ run: u.m.runId, block: u.i, pack: k.split('@')[0]!, problem })
    }
  } catch (e) {
    await closeAfterFailure(reader, e)
  }
  await reader.close()
  opts.onProgress?.({ phase: 'verifying', done: total, total, bytes: 0 })
  return result
}
