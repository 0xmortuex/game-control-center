// Blob format (format 2), one per stored file:
//   "DKB2" | flags (1 byte: bit0 gzip, bit1 encrypted) | [12-byte IV] | data | [16-byte GCM tag]
// For encrypted blobs the GCM AAD is magic + flags + a binding string "<setId>/<runId>/<blob>",
// so a blob only decrypts in the exact slot it was written for: it can't be moved to another
// blob number, run or set, and a flipped flag fails decryption instead of silently changing how
// the bytes are read. Unencrypted "DKB1" blobs (format 1 plain sets) are still readable.
// Data is streamed so large files don't fill memory.

import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, scrypt, timingSafeEqual, type Hash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { PassThrough, Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { createGunzip, createGzip, gunzip, gzip } from 'node:zlib'

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)

const MAGIC_V1 = Buffer.from('DKB1', 'ascii')
const MAGIC = Buffer.from('DKB2', 'ascii')
const FLAG_GZ = 1
const FLAG_ENC = 2
const IV_LEN = 12
const TAG_LEN = 16
const CHECK_TEXT = Buffer.from('DriveKit backup key check v1', 'utf8')

/** scrypt cost for new sets. Existing sets keep the (bounded) parameters stored in their header. */
export const KDF_DEFAULTS = { N: 1 << 17, r: 8, p: 1 }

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

/** Separate key for manifest HMACs (HKDF from the set key), so MAC and cipher never share key bytes. */
function macKeyOf(key: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'DriveKit manifest MAC v2', 32))
}

export function hmacHex(key: Buffer, data: string): string {
  return createHmac('sha256', macKeyOf(key)).update(data, 'utf8').digest('hex')
}

export function hmacMatches(key: Buffer, data: string, mac: string): boolean {
  const want = Buffer.from(hmacHex(key, data), 'hex')
  const got = Buffer.from(mac, 'hex')
  return got.length === want.length && timingSafeEqual(got, want)
}

/** AES-256-GCM for small in-memory data (the sealed manifest part). Output: base64(iv | ciphertext | tag). */
export function sealText(key: Buffer, aad: string, text: string): string {
  const iv = randomBytes(IV_LEN)
  const c = createCipheriv('aes-256-gcm', key, iv)
  c.setAAD(Buffer.from(aad, 'utf8'))
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()])
  return Buffer.concat([iv, body, c.getAuthTag()]).toString('base64')
}

export function openText(key: Buffer, aad: string, sealed: string): string {
  const raw = Buffer.from(sealed, 'base64')
  if (raw.length < IV_LEN + TAG_LEN) throw new Error('Encrypted record is truncated')
  const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, IV_LEN))
  d.setAAD(Buffer.from(aad, 'utf8'))
  d.setAuthTag(raw.subarray(raw.length - TAG_LEN))
  try {
    return Buffer.concat([d.update(raw.subarray(IV_LEN, raw.length - TAG_LEN)), d.final()]).toString('utf8')
  } catch {
    throw new Error('Encrypted record failed its integrity check (damaged or tampered)')
  }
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

/** Fails the pipeline as soon as more than `max` bytes pass, so a gzip bomb can't fill the disk. */
function cap(max: number): Transform {
  let n = 0
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      n += chunk.length
      if (n > max) return cb(new Error('Stored data decodes to more bytes than the backup record says (damaged or tampered)'))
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

function blobAad(flags: number, bind: string): Buffer {
  return Buffer.concat([MAGIC, Buffer.from([flags]), Buffer.from(bind, 'utf8')])
}

/** The identity an encrypted blob is bound to. */
export function blobBinding(setId: string, runId: string, blob: string): string {
  return `${setId}/${runId}/${blob}`
}

export interface EncodeResult {
  sha256: string
  size: number
  blobSha256: string
  blobSize: number
}

/**
 * Reads `src`, writes the blob to `dest` (created exclusively), flushes it to disk and hashes
 * both sides. `bind` (see blobBinding) is authenticated together with encrypted data.
 */
export async function encodeFile(src: string, dest: string, opts: { gzip: boolean; key: Buffer | null; bind: string; signal?: AbortSignal }): Promise<EncodeResult> {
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
    cipher?.setAAD(blobAad(flags, opts.bind))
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
    // The manifest that points at this blob is written later; the blob must reach the disk first.
    await fh.sync()
  } finally {
    await fh.close()
  }
  return { sha256: plainHash.digest('hex'), size: plainCount.n, blobSha256: blobHash.digest('hex'), blobSize: blobCount.n }
}

export interface DecodeResult {
  sha256: string
  size: number
}

export interface DecodeOptions {
  /** Binding the blob was encoded with (see blobBinding); required for encrypted blobs. */
  bind?: string
  /** Decoding stops with an error as soon as more than this many bytes come out. */
  maxSize?: number
  signal?: AbortSignal
}

/**
 * Decodes a blob into `out` and returns the hash of the decoded bytes. Callers must compare that
 * hash with the manifest before trusting the output: GCM only authenticates at the very end,
 * after bytes have already been written.
 */
export async function decodeBlob(blobPath: string, out: Writable, key: Buffer | null, opts: DecodeOptions = {}): Promise<DecodeResult> {
  const fh = await open(blobPath, 'r')
  let flags: number
  let iv: Buffer | null = null
  let tag: Buffer | null = null
  let size: number
  try {
    size = (await fh.stat()).size
    const head = Buffer.alloc(MAGIC.length + 1)
    if (size < head.length || (await fh.read(head, 0, head.length, 0)).bytesRead !== head.length) throw new Error('Stored data is truncated')
    const magic = head.subarray(0, MAGIC.length)
    const v1 = magic.equals(MAGIC_V1)
    if (!v1 && !magic.equals(MAGIC)) throw new Error('Stored data has an unknown format')
    flags = head[MAGIC.length]!
    if (flags & ~(FLAG_GZ | FLAG_ENC)) throw new Error('Stored data has unknown flags')
    if (flags & FLAG_ENC) {
      if (v1) throw new Error('This file was encrypted by an older DriveKit backup format that is no longer supported')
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
    if (opts.bind === undefined) throw new Error('Internal error: no binding given for an encrypted blob')
    const d = createDecipheriv('aes-256-gcm', key, iv)
    d.setAAD(blobAad(flags, opts.bind))
    d.setAuthTag(tag)
    stages.push(d)
  }
  if (flags & FLAG_GZ) stages.push(createGunzip())
  if (opts.maxSize !== undefined) stages.push(cap(opts.maxSize))
  stages.push(tap(hash, count))
  // createReadStream's `end` is inclusive, so an empty body needs an empty stream instead.
  const body = end > start ? createReadStream(blobPath, { start, end: end - 1 }) : emptyStream()
  try {
    await pipeline([body, ...stages, out], { signal: opts.signal })
  } catch (e) {
    const m = (e as Error).message
    if (/unable to authenticate|unsupported state/i.test(m)) throw new Error('Stored data failed its integrity check (damaged, tampered or moved)')
    if ((e as NodeJS.ErrnoException).code?.startsWith('Z_')) throw new Error(`Stored data is damaged: ${m}`)
    throw e
  }
  return { sha256: hash.digest('hex'), size: count.n }
}

/**
 * In-memory form of the same blob format, used for disk image blocks (stored back to back in pack
 * files, see image.ts). Same magic, flags, AES-256-GCM, AAD and binding as encodeFile. Compression
 * is kept only when it makes the block smaller; the flag records which was used.
 */
export async function encodeRecord(data: Buffer, opts: { gzip: boolean; key: Buffer | null; bind: string }): Promise<Buffer> {
  let body = data
  let gz = false
  if (opts.gzip) {
    const packed = await gzipAsync(data, { level: 6 })
    if (packed.length < data.length) {
      body = packed
      gz = true
    }
  }
  const flags = (gz ? FLAG_GZ : 0) | (opts.key ? FLAG_ENC : 0)
  const header = Buffer.from([...MAGIC, flags])
  if (!opts.key) return Buffer.concat([header, body])
  const iv = randomBytes(IV_LEN)
  const c = createCipheriv('aes-256-gcm', opts.key, iv)
  c.setAAD(blobAad(flags, opts.bind))
  const enc = Buffer.concat([c.update(body), c.final()])
  return Buffer.concat([header, iv, enc, c.getAuthTag()])
}

/**
 * Decodes a record written by encodeRecord. `size` is the exact number of bytes it must decode to.
 * As with decodeBlob, callers still compare the content hash with the (authenticated) index.
 */
export async function decodeRecord(rec: Buffer, key: Buffer | null, opts: { bind: string; size: number }): Promise<Buffer> {
  const head = MAGIC.length + 1
  if (rec.length < head) throw new Error('Stored data is truncated')
  if (!rec.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Stored data has an unknown format')
  const flags = rec[MAGIC.length]!
  if (flags & ~(FLAG_GZ | FLAG_ENC)) throw new Error('Stored data has unknown flags')
  let body: Buffer
  if (flags & FLAG_ENC) {
    if (!key) throw new Error('This data is encrypted and no password was given')
    if (rec.length < head + IV_LEN + TAG_LEN) throw new Error('Stored data is truncated')
    const d = createDecipheriv('aes-256-gcm', key, rec.subarray(head, head + IV_LEN))
    d.setAAD(blobAad(flags, opts.bind))
    d.setAuthTag(rec.subarray(rec.length - TAG_LEN))
    try {
      body = Buffer.concat([d.update(rec.subarray(head + IV_LEN, rec.length - TAG_LEN)), d.final()])
    } catch {
      throw new Error('Stored data failed its integrity check (damaged, tampered or moved)')
    }
  } else {
    if (key) throw new Error('Stored data is not encrypted although the set is: it may have been replaced')
    body = rec.subarray(head)
  }
  let out = body
  if (flags & FLAG_GZ) {
    try {
      out = await gunzipAsync(body, { maxOutputLength: Math.max(1, opts.size) })
    } catch (e) {
      throw new Error(`Stored data is damaged: ${(e as Error).message}`)
    }
  }
  if (out.length !== opts.size) throw new Error(`Stored data decodes to ${out.length} bytes, expected ${opts.size} (damaged or tampered)`)
  return out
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
