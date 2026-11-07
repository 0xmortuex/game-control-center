// Blob format, one per stored file:
//   "DKB1" | flags (1 byte: bit0 gzip, bit1 encrypted) | [12-byte IV] | data | [16-byte GCM tag]
// The magic and flags are authenticated as AAD, so a flipped flag fails decryption instead of
// silently changing how the bytes are read. Data is streamed so large files don't fill memory.

import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, type Hash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { PassThrough, Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'

const MAGIC = Buffer.from('DKB1', 'ascii')
const FLAG_GZ = 1
const FLAG_ENC = 2
const IV_LEN = 12
const TAG_LEN = 16
const CHECK_TEXT = Buffer.from('DriveKit backup key check v1', 'utf8')

export const KDF_DEFAULTS = { N: 1 << 15, r: 8, p: 1 }

export function deriveKey(password: string, salt: Buffer, params: { N: number; r: number; p: number } = KDF_DEFAULTS): Promise<Buffer> {
  if (!password) return Promise.reject(new Error('A password is required for this encrypted backup set'))
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, { ...params, maxmem: 256 * params.N * params.r }, (err, key) => (err ? reject(err) : resolve(key)))
  })
}

/** Encrypts a fixed text so a password can be checked before any backup or restore starts. */
export function makeKeyCheck(key: Buffer): string {
  const iv = randomBytes(IV_LEN)
  const c = createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([c.update(CHECK_TEXT), c.final()])
  return Buffer.concat([iv, body, c.getAuthTag()]).toString('base64')
}

export function keyMatches(key: Buffer, check: string): boolean {
  const raw = Buffer.from(check, 'base64')
  if (raw.length < IV_LEN + TAG_LEN) throw new Error('The set header key check is damaged')
  const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, IV_LEN))
  d.setAuthTag(raw.subarray(raw.length - TAG_LEN))
  let out: Buffer
  try {
    out = Buffer.concat([d.update(raw.subarray(IV_LEN, raw.length - TAG_LEN)), d.final()])
  } catch {
    // A GCM authentication failure is exactly the "wrong key" answer here.
    return false
  }
  return out.equals(CHECK_TEXT)
}

function tap(hash: Hash, count: { n: number }): Transform {
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk)
      count.n += chunk.length
      cb(null, chunk)
    }
  })
}

/** A writable that appends to an open file handle, so the caller can keep writing after the pipeline. */
function handleSink(fh: FileHandle): Writable {
  return new Writable({
    write(chunk: Buffer, _enc, cb) {
      fh.write(chunk).then(() => cb(), cb)
    }
  })
}

export interface EncodeResult {
  sha256: string
  size: number
  blobSha256: string
  blobSize: number
}

/** Reads `src`, writes the blob to `dest` (created exclusively) and hashes both sides. */
export async function encodeFile(src: string, dest: string, opts: { gzip: boolean; key: Buffer | null; signal?: AbortSignal }): Promise<EncodeResult> {
  const flags = (opts.gzip ? FLAG_GZ : 0) | (opts.key ? FLAG_ENC : 0)
  const header = Buffer.from([...MAGIC, flags])
  const iv = opts.key ? randomBytes(IV_LEN) : null
  const plainHash = createHash('sha256')
  const blobHash = createHash('sha256')
  const plainCount = { n: 0 }
  const blobCount = { n: 0 }
  const fh = await open(dest, 'wx')
  try {
    const prefix = iv ? Buffer.concat([header, iv]) : header
    blobHash.update(prefix)
    blobCount.n += prefix.length
    await fh.write(prefix)
    const cipher = opts.key && iv ? createCipheriv('aes-256-gcm', opts.key, iv) : null
    cipher?.setAAD(header)
    const stages: NodeJS.ReadWriteStream[] = [tap(plainHash, plainCount)]
    if (opts.gzip) stages.push(createGzip({ level: 6 }))
    if (cipher) stages.push(cipher)
    stages.push(tap(blobHash, blobCount))
    await pipeline([createReadStream(src), ...stages, handleSink(fh)], { signal: opts.signal })
    if (cipher) {
      const tag = cipher.getAuthTag()
      blobHash.update(tag)
      blobCount.n += tag.length
      await fh.write(tag)
    }
  } finally {
    await fh.close()
  }
  return { sha256: plainHash.digest('hex'), size: plainCount.n, blobSha256: blobHash.digest('hex'), blobSize: blobCount.n }
}

export interface DecodeResult {
  sha256: string
  size: number
}

/**
 * Decodes a blob into `out` and returns the hash of the decoded bytes. Callers must compare that
 * hash with the manifest before trusting the output: GCM only authenticates at the very end,
 * after bytes have already been written.
 */
export async function decodeBlob(blobPath: string, out: Writable, key: Buffer | null, signal?: AbortSignal): Promise<DecodeResult> {
  const fh = await open(blobPath, 'r')
  let flags: number
  let iv: Buffer | null = null
  let tag: Buffer | null = null
  let size: number
  try {
    size = (await fh.stat()).size
    const head = Buffer.alloc(MAGIC.length + 1)
    if (size < head.length || (await fh.read(head, 0, head.length, 0)).bytesRead !== head.length) throw new Error('Stored data is truncated')
    if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Stored data has an unknown format')
    flags = head[MAGIC.length]!
    if (flags & ~(FLAG_GZ | FLAG_ENC)) throw new Error('Stored data has unknown flags')
    if (flags & FLAG_ENC) {
      if (!key) throw new Error('This file is encrypted and no password was given')
      if (size < head.length + IV_LEN + TAG_LEN) throw new Error('Stored data is truncated')
      iv = Buffer.alloc(IV_LEN)
      tag = Buffer.alloc(TAG_LEN)
      await fh.read(iv, 0, IV_LEN, head.length)
      await fh.read(tag, 0, TAG_LEN, size - TAG_LEN)
    } else if (key) {
      // The set is encrypted, so an unencrypted blob means someone swapped it.
      throw new Error('Stored data is not encrypted although the set is: it may have been replaced')
    }
  } finally {
    await fh.close()
  }
  const start = MAGIC.length + 1 + (iv ? IV_LEN : 0)
  const end = size - (tag ? TAG_LEN : 0)
  const hash = createHash('sha256')
  const count = { n: 0 }
  const stages: NodeJS.ReadWriteStream[] = []
  if (iv && tag && key) {
    const d = createDecipheriv('aes-256-gcm', key, iv)
    d.setAAD(Buffer.from([...MAGIC, flags]))
    d.setAuthTag(tag)
    stages.push(d)
  }
  if (flags & FLAG_GZ) stages.push(createGunzip())
  stages.push(tap(hash, count))
  // createReadStream's `end` is inclusive, so an empty body needs an empty stream instead.
  const body = end > start ? createReadStream(blobPath, { start, end: end - 1 }) : emptyStream()
  try {
    await pipeline([body, ...stages, out], { signal })
  } catch (e) {
    const m = (e as Error).message
    if (/unable to authenticate|unsupported state/i.test(m)) throw new Error('Stored data failed its integrity check (damaged or tampered)')
    if ((e as NodeJS.ErrnoException).code?.startsWith('Z_')) throw new Error(`Stored data is damaged: ${m}`)
    throw e
  }
  return { sha256: hash.digest('hex'), size: count.n }
}

function emptyStream(): PassThrough {
  const t = new PassThrough()
  t.end()
  return t
}

/** A writable that discards everything, for decode-only checks. */
export function nullSink(): Writable {
  return new Writable({ write: (_c, _e, cb) => cb() })
}

export async function hashStream(path: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(path), tap(hash, { n: 0 }), nullSink())
  return hash.digest('hex')
}
