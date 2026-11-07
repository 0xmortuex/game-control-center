// Wire layer: length-prefixed records over TCP, the pairing handshake, and the encrypted channel.
//
// Every record on the wire is: u32 big-endian length | body.
// The first two records in each direction are plaintext JSON (hello, confirm). After that every
// body is AES-256-GCM ciphertext || 16-byte tag, and its plaintext is one frame from shared/frames.
//
// ---------------------------------------------------------------------------- security argument
// This is NOT a PAKE (no SPAKE2/OPAQUE: those are easy to get subtly wrong without a vetted library).
// It is an X25519 exchange authenticated by the pairing code, which is the only shared secret:
//
//   T        = SHA-256("drivekit-transfer-v1" | senderPub | senderNonce | receiverPub | receiverNonce)
//   codeKey  = scrypt(code, salt = T, N = 2^15, r = 8, p = 1)
//   keys     = HKDF-SHA256(ikm = X25519 secret | codeKey, salt = T, info = label) -> 4 x 32 bytes:
//              sender->receiver key, receiver->sender key, sender confirm key, receiver confirm key
//   confirm  = HMAC-SHA256(confirmKey, role | T). The sender proves first; the receiver answers only
//              after checking it.
//
// What this gives, honestly:
// - Passive eavesdropper: sees only public keys, nonces, MACs and ciphertext. Without an X25519
//   private key it cannot derive the session keys, even if it later learns the code.
// - Active attacker posing as the SENDER (anyone on the LAN can connect to the receiver): one guess
//   per connection. A wrong guess fails the sender MAC check, the receiver reveals nothing that
//   depends on the code, and after 5 failed attempts the code is dead. Only one handshake runs at a
//   time, so parallel connections can't race past the counter. Chance of success: 5 in 2^60.
//   Holding the single handshake slot is bounded too: each handshake has one overall deadline
//   (20 s from connect, not per message), and any handshake that does not pair - wrong code,
//   timeout, garbage, or a connection that just drops - counts as one of the 5 failures. So a
//   connection that stalls ("slowloris") can block pairing for at most 5 x 20 s before the code is
//   dead and the user has to get a new one. Connections that arrive while the slot is taken get a
//   "busy" error and are closed without their data ever being read.
// - Active attacker posing as the RECEIVER (the user typed its address, or it hijacked the
//   connection): it gets the sender's MAC, which lets it test code guesses OFFLINE. A real PAKE
//   would prevent that. Here each guess costs one scrypt (32 MiB, ~0.1 s) over a 60-bit space
//   (~5.8 * 10^17 guesses on average). A guessed code is only useful against the real receiver
//   while it still waits for a sender with that code: the code dies when a pairing happens, after
//   5 failed attempts, when the user asks for a new code, or when the receiver stops (stop() also
//   aborts a handshake already in flight, so it can no longer pair). Each Receive screen gets a
//   fresh code. We judge that out of reach, but it is this design's weak point.
// - After pairing: per-direction keys, record counters as GCM nonces (never sent, so a replayed,
//   dropped or reordered record fails authentication), and any failure ends the session.
// - Not hidden: that two PCs are talking, and roughly how much data moves (record sizes).
//   Pre-auth error messages (like "wrong code") are unauthenticated: an attacker can fake them to
//   disrupt a pairing (denial of service), but not to read or inject data.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  scrypt,
  timingSafeEqual,
  type KeyObject
} from 'node:crypto'
import type { Socket } from 'node:net'
import { encodeFrame, type Frame } from '../../shared/frames'

const LABEL = 'drivekit-transfer-v1'
const SPKI_X25519 = Buffer.from('302a300506032b656e032100', 'hex')
export const HANDSHAKE_RECORD_MAX = 4096
export const CHUNK = 1024 * 1024
export const RECORD_MAX = CHUNK + 64 * 1024 + 16
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }

export class IntegrityError extends Error {}

/** Upper bound on records parsed but not yet consumed; reading pauses long before this. */
export const MAX_QUEUED_BYTES = 4 * RECORD_MAX

/** Encodes one length-prefixed record. */
export function encodeRecord(body: Buffer): Buffer {
  const head = Buffer.alloc(4)
  head.writeUInt32BE(body.length)
  return Buffer.concat([head, body])
}

/**
 * Turns a connection away without reading anything it sends: writes one JSON error record,
 * half-closes, and destroys the socket after `graceMs` whether or not the peer has hung up.
 */
export function refuse(socket: Socket, msg: object, graceMs = 1000): void {
  socket.on('error', () => undefined) // a reset from a peer we are turning away is expected
  const timer = setTimeout(() => socket.destroy(), graceMs)
  timer.unref()
  socket.once('close', () => clearTimeout(timer))
  socket.end(encodeRecord(Buffer.from(JSON.stringify(msg), 'utf8')))
}

/**
 * Buffers socket data into length-prefixed records and hands them out in order.
 * Backpressure: while parsed records wait to be consumed the socket is paused, so a peer that
 * sends faster than we consume (a fast sender meeting a slow disk, or an unpaired peer streaming
 * junk) is held back by TCP instead of filling memory.
 */
export class RecordSocket {
  maxRecord = HANDSHAKE_RECORD_MAX
  private buf: Buffer = Buffer.alloc(0)
  private queue: Buffer[] = []
  private queueBytes = 0
  private waiters: { resolve: (b: Buffer) => void; reject: (e: Error) => void }[] = []
  private failure: Error | null = null
  private readonly onDataBound = (d: Buffer) => this.onData(d)

  constructor(readonly socket: Socket) {
    socket.on('data', this.onDataBound)
    socket.on('error', (e) => this.fail(e))
    socket.on('close', () => this.fail(new Error('The other PC closed the connection')))
  }

  get closed(): boolean {
    return this.failure !== null
  }

  /** Records and bytes parsed but not yet consumed (for tests and diagnostics). */
  get queued(): { records: number; bytes: number } {
    return { records: this.queue.length, bytes: this.queueBytes + this.buf.length }
  }

  private onData(d: Buffer): void {
    if (this.failure) return
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32BE(0)
      if (len > this.maxRecord) {
        this.fail(new Error(`The other PC sent a record of ${len} bytes, more than allowed`))
        this.socket.destroy()
        return
      }
      if (this.buf.length < 4 + len) break
      const rec = Buffer.from(this.buf.subarray(4, 4 + len))
      this.buf = this.buf.subarray(4 + len)
      const w = this.waiters.shift()
      if (w) {
        w.resolve(rec)
      } else {
        this.queue.push(rec)
        this.queueBytes += rec.length
      }
    }
    if (this.queue.length) this.socket.pause()
    if (this.queueBytes + this.buf.length > MAX_QUEUED_BYTES) {
      // Only reachable if pausing didn't hold the peer back; never grow without bound.
      this.fail(new Error('The other PC sent more data than DriveKit can hold'))
      this.socket.destroy()
    }
  }

  private fail(e: Error): void {
    if (this.failure) return
    this.failure = e
    for (const w of this.waiters.splice(0)) w.reject(e)
  }

  /**
   * Stops reading for good (anything still unread is dropped), half-closes so an error already
   * written can reach the peer, and destroys the socket after `graceMs`.
   */
  close(graceMs = 1000): void {
    this.fail(new Error('The connection was closed'))
    this.socket.off('data', this.onDataBound)
    this.socket.pause()
    this.queue = []
    this.queueBytes = 0
    this.buf = Buffer.alloc(0)
    const timer = setTimeout(() => this.socket.destroy(), graceMs)
    timer.unref()
    this.socket.once('close', () => clearTimeout(timer))
    this.socket.end()
  }

  /** Next record; rejects once the connection fails, or after `timeoutMs` (and then closes it). */
  next(timeoutMs?: number): Promise<Buffer> {
    const q = this.queue.shift()
    if (q) {
      this.queueBytes -= q.length
      if (!this.queue.length && !this.failure) this.socket.resume()
      return Promise.resolve(q)
    }
    if (this.failure) return Promise.reject(this.failure)
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const w = {
        resolve: (b: Buffer) => {
          clearTimeout(timer)
          resolve(b)
        },
        reject: (e: Error) => {
          clearTimeout(timer)
          reject(e)
        }
      }
      if (timeoutMs) {
        timer = setTimeout(() => {
          this.waiters = this.waiters.filter((x) => x !== w)
          reject(new Error('The other PC did not answer in time'))
          this.socket.destroy()
        }, timeoutMs)
      }
      this.waiters.push(w)
    })
  }

  /** Writes one record, waiting for the socket to drain so a large transfer doesn't pile up in memory. */
  async write(body: Buffer): Promise<void> {
    if (this.failure) throw this.failure
    if (this.socket.write(encodeRecord(body))) return
    await new Promise<void>((resolve, reject) => {
      const done = () => {
        this.socket.off('close', closed)
        resolve()
      }
      const closed = () => {
        this.socket.off('drain', done)
        reject(this.failure ?? new Error('The connection closed'))
      }
      this.socket.once('drain', done)
      this.socket.once('close', closed)
    })
  }

  async writeJson(msg: object): Promise<void> {
    await this.write(Buffer.from(JSON.stringify(msg), 'utf8'))
  }

  async nextJson(timeoutMs?: number): Promise<Record<string, unknown>> {
    const rec = await this.next(timeoutMs)
    let v: unknown
    try {
      v = JSON.parse(rec.toString('utf8'))
    } catch (e) {
      throw new Error(`The other PC sent something that is not a DriveKit message (${(e as Error).message})`)
    }
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new Error('The other PC sent something that is not a DriveKit message')
    return v as Record<string, unknown>
  }
}

// ---------------------------------------------------------------------------- handshake pieces

export interface Hello {
  pub: Buffer
  nonce: Buffer
}

export interface KeyPair {
  privateKey: KeyObject
  hello: Hello
}

export function newKeyPair(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('x25519')
  const der = publicKey.export({ format: 'der', type: 'spki' })
  return { privateKey, hello: { pub: Buffer.from(der.subarray(der.length - 32)), nonce: randomBytes(32) } }
}

export function helloMessage(h: Hello): Record<string, unknown> {
  return { t: 'hello', v: 1, pub: h.pub.toString('base64'), nonce: h.nonce.toString('base64') }
}

export function parseHello(m: Record<string, unknown>): Hello {
  if (m.t !== 'hello') throw new Error('The other PC did not start a DriveKit transfer')
  if (m.v !== 1) throw new Error('The other PC runs an incompatible DriveKit version')
  const pub = typeof m.pub === 'string' ? Buffer.from(m.pub, 'base64') : Buffer.alloc(0)
  const nonce = typeof m.nonce === 'string' ? Buffer.from(m.nonce, 'base64') : Buffer.alloc(0)
  if (pub.length !== 32 || nonce.length !== 32) throw new Error('The other PC sent a malformed greeting')
  return { pub, nonce }
}

export interface SessionKeys {
  sendKey: Buffer
  recvKey: Buffer
  myConfirm: Buffer
  peerConfirm: Buffer
}

function scryptAsync(code: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => scrypt(code, salt, 32, SCRYPT, (e, k) => (e ? reject(e) : resolve(k))))
}

/** Derives both directions' keys and confirmation MACs. `code` must already be normalised. */
export async function deriveKeys(role: 'sender' | 'receiver', mine: KeyPair, peer: Hello, code: string): Promise<SessionKeys> {
  const [s, r] = role === 'sender' ? [mine.hello, peer] : [peer, mine.hello]
  const transcript = createHash('sha256').update(LABEL).update(s.pub).update(s.nonce).update(r.pub).update(r.nonce).digest()
  const peerKey = createPublicKey({ key: Buffer.concat([SPKI_X25519, peer.pub]), format: 'der', type: 'spki' })
  const shared = diffieHellman({ privateKey: mine.privateKey, publicKey: peerKey })
  // A low-order public key forces an all-zero secret; refuse it rather than lean on the code alone.
  if (shared.every((b) => b === 0)) throw new Error('The other PC sent an invalid key')
  const codeKey = await scryptAsync(code, transcript)
  const okm = Buffer.from(hkdfSync('sha256', Buffer.concat([shared, codeKey]), transcript, Buffer.from(`${LABEL} keys`), 128))
  const mac = (k: Buffer, who: string) => createHmac('sha256', k).update(`${who} confirm`).update(transcript).digest()
  const s2r = okm.subarray(0, 32)
  const r2s = okm.subarray(32, 64)
  const sMac = mac(okm.subarray(64, 96), 'sender')
  const rMac = mac(okm.subarray(96, 128), 'receiver')
  return role === 'sender'
    ? { sendKey: s2r, recvKey: r2s, myConfirm: sMac, peerConfirm: rMac }
    : { sendKey: r2s, recvKey: s2r, myConfirm: rMac, peerConfirm: sMac }
}

export function macMatches(expected: Buffer, got: unknown): boolean {
  const b = typeof got === 'string' ? Buffer.from(got, 'base64') : Buffer.alloc(0)
  return b.length === expected.length && timingSafeEqual(b, expected)
}

// ---------------------------------------------------------------------------- encrypted channel

function nonce(counter: bigint): Buffer {
  const n = Buffer.alloc(12)
  n.writeBigUInt64BE(counter, 4)
  return n
}

/** Decodes exactly one shared/frames frame and rejects trailing bytes. */
function decodeOne(p: Buffer): Frame {
  if (p.length < 8) throw new Error('truncated')
  const jl = p.readUInt32LE(0)
  if (8 + jl > p.length) throw new Error('truncated')
  const bl = p.readUInt32LE(4 + jl)
  if (8 + jl + bl !== p.length) throw new Error('bad length')
  const msg: unknown = JSON.parse(p.toString('utf8', 4, 4 + jl))
  if (typeof msg !== 'object' || msg === null || Array.isArray(msg)) throw new Error('not a JSON object')
  return { msg: msg as Record<string, unknown>, bin: bl ? Buffer.from(p.subarray(8 + jl)) : undefined }
}

/** AES-256-GCM with a per-direction key and an implicit record counter as the nonce. */
export class SecureChannel {
  private sendCtr = 0n
  private recvCtr = 0n
  private broken: Error | null = null

  constructor(
    readonly rs: RecordSocket,
    private keys: SessionKeys
  ) {
    rs.maxRecord = RECORD_MAX
  }

  async send(msg: Record<string, unknown>, bin?: Buffer): Promise<void> {
    if (this.broken) throw this.broken
    const c = createCipheriv('aes-256-gcm', this.keys.sendKey, nonce(this.sendCtr++))
    const body = Buffer.concat([c.update(encodeFrame(msg, bin)), c.final(), c.getAuthTag()])
    await this.rs.write(body)
  }

  async recv(timeoutMs?: number): Promise<Frame> {
    if (this.broken) throw this.broken
    const rec = await this.rs.next(timeoutMs)
    if (rec.length < 16) this.breakWith('A message from the other PC was cut short. The transfer was stopped.')
    const d = createDecipheriv('aes-256-gcm', this.keys.recvKey, nonce(this.recvCtr++))
    d.setAuthTag(rec.subarray(rec.length - 16))
    let plain: Buffer
    try {
      plain = Buffer.concat([d.update(rec.subarray(0, rec.length - 16)), d.final()])
    } catch {
      // Tampered, replayed, dropped or reordered: the counter no longer matches, so GCM fails.
      this.breakWith('A message from the other PC failed its integrity check (tampered, replayed or out of order). The transfer was stopped.')
    }
    try {
      return decodeOne(plain)
    } catch (e) {
      this.breakWith(`The other PC sent a malformed message (${(e as Error).message}). The transfer was stopped.`)
    }
  }

  private breakWith(msg: string): never {
    this.broken = new IntegrityError(msg)
    this.rs.socket.destroy()
    throw this.broken
  }
}
