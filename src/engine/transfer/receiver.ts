// The new PC's side: listens for one sender, checks the pairing code, shows the offer, and writes
// accepted files into the chosen folder. It stops accepting connections as soon as one sender has
// paired, and the code is single-use: after a pairing (or 5 failed attempts of any kind: wrong
// code, timeout, or a connection that broke off) a new code is needed.

import { createHash } from 'node:crypto'
import { createServer, type Server, type Socket } from 'node:net'
import { utimes } from 'node:fs/promises'
import { newPairingCode, normalizeCode } from './code'
import { Destination, freeBytes, type OpenedFile } from './dest'
import { DEFAULT_PORT, MAX_FAILED_ATTEMPTS, parseOffer, type FileProblem, type Offer, type Progress, type ReceiveResult } from './protocol'
import { deriveKeys, type SessionKeys, helloMessage, IntegrityError, macMatches, newKeyPair, parseHello, RecordSocket, refuse, SecureChannel } from './wire'
import { APP_LIST_PATH, MAX_APP_LIST_BYTES } from './winget'
import type { Frame } from '../../shared/frames'

/** Space kept free on the destination drive beyond the offer's size. */
export const FREE_SPACE_RESERVE = 64 * 1024 * 1024
/** One deadline for the whole pairing handshake, counted from the moment the connection arrives. */
export const HANDSHAKE_TIMEOUT = 20_000
/** File dates outside this range are not applied (the file is still saved). */
const MIN_MTIME = Date.UTC(1980, 0, 1)
const MAX_MTIME = Date.UTC(2100, 0, 1)
const MAX_NOTES = 1000

export interface ReceiverEvents {
  onOffer?(offer: Offer): void
  onProgress?(p: Progress): void
  onDone?(r: ReceiveResult): void
  /** A pairing attempt finished: wrong code (failures counts up) or a connection that broke off. */
  onAttempt?(a: { failures: number; locked: boolean; message: string }): void
}

export interface ReceiverOptions extends ReceiverEvents {
  /** '0.0.0.0' in the app; tests use '127.0.0.1'. */
  host: string
  /** Defaults to 48620; if that is taken the OS picks a free port. */
  port?: number
  /** Test seam: overall handshake deadline in ms (default HANDSHAKE_TIMEOUT). */
  handshakeTimeoutMs?: number
}

type Decision = { accept: true; dest: Destination } | { accept: false; reason: string }
type Settled = { ok: true; f: Frame } | { ok: false; e: Error }

interface Incoming {
  rel: string
  size: number
  got: number
  mtime: number
  /** The sender sent a date that can't be right; the file keeps today's date. */
  badMtime: boolean
  hash: ReturnType<typeof createHash>
  file: OpenedFile | null
  /** Set when the file can't be saved; its data is then read and dropped. */
  problem: string | null
  /** The winget app list is also kept in memory, for the new PC's reinstall screen. */
  keep: Buffer[] | null
}

export class Receiver {
  code = newPairingCode()
  failures = 0
  port = 0
  state: 'idle' | 'listening' | 'offer' | 'receiving' | 'finished' = 'idle'
  offer: Offer | null = null
  private server: Server | null = null
  private handshaking = false
  /** The connection currently pairing (and, after pairing, the session's connection). */
  private handshakeSock: Socket | null = null
  private paired = false
  private channel: SecureChannel | null = null
  private decide: ((d: Decision) => void) | null = null
  private cancelled = false

  constructor(private opts: ReceiverOptions) {}

  get locked(): boolean {
    return this.failures >= MAX_FAILED_ATTEMPTS
  }

  async start(): Promise<{ port: number; code: string }> {
    if (this.server) throw new Error('Already listening')
    const server = createServer((s) => this.onConnection(s))
    const listen = (port: number) =>
      new Promise<void>((resolve, reject) => {
        const fail = (e: Error) => reject(e)
        server.once('error', fail)
        server.listen(port, this.opts.host, () => {
          server.off('error', fail)
          resolve()
        })
      })
    const wanted = this.opts.port ?? DEFAULT_PORT
    try {
      await listen(wanted)
    } catch (e) {
      // The usual port is taken (maybe another app): let the OS choose; the UI shows the real port.
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE' || wanted === 0) throw e
      await listen(0)
    }
    server.on('error', (e) => this.opts.onAttempt?.({ failures: this.failures, locked: this.locked, message: `Listening failed: ${e.message}` }))
    this.server = server
    const addr = server.address()
    if (addr === null || typeof addr === 'string') throw new Error('Could not read the listening port')
    this.port = addr.port
    this.state = 'listening'
    return { port: this.port, code: this.code }
  }

  /** A fresh code, e.g. after 5 wrong tries. Only while still waiting for a sender. */
  newCode(): string {
    if (this.paired) throw new Error('A sender is already connected')
    this.code = newPairingCode()
    this.failures = 0
    return this.code
  }

  private closeServer(): void {
    this.server?.close()
    this.server = null
  }

  private onConnection(sock: Socket): void {
    sock.setNoDelay(true)
    if (this.paired || this.handshaking || this.state !== 'listening') {
      // One pairing at a time, so parallel guesses can't race past the attempt counter. The
      // connection is turned away without reading anything it sends.
      refuse(sock, { t: 'error', code: 'busy', message: 'The new PC is busy with another connection. Try again in a moment.' })
      return
    }
    this.handshaking = true
    this.handshakeSock = sock
    this.handshake(sock).then(
      () => {
        this.handshaking = false
        this.handshakeSock = null
      },
      (e: Error) => {
        this.handshaking = false
        this.handshakeSock = null
        sock.destroy()
        if (this.paired) {
          this.finish({ outcome: 'failed', error: e.message })
        } else if (this.state === 'listening') {
          // Timeouts, garbage and dropped connections use up the code's budget too, so a stalled
          // connection can't hold the only handshake slot forever.
          this.failures++
          this.opts.onAttempt?.({ failures: this.failures, locked: this.locked, message: `A connection attempt broke off: ${e.message}` })
        }
      }
    )
  }

  /** stop() may run at any await of the handshake; after it, nothing may pair. */
  private ensureListening(): void {
    if (this.state !== 'listening') throw new Error('The new PC stopped receiving')
  }

  private async handshake(sock: Socket): Promise<void> {
    const rs = new RecordSocket(sock)
    const deadline = setTimeout(() => sock.destroy(new Error('The other PC took too long to pair')), this.opts.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT)
    deadline.unref()
    let keys: SessionKeys
    try {
      const peer = parseHello(await rs.nextJson())
      this.ensureListening()
      if (this.locked) {
        await rs.writeJson({ t: 'error', code: 'locked', message: 'Too many wrong codes. Get a new code on the new PC and try again.' })
        rs.close()
        return
      }
      const code = this.code
      const mine = newKeyPair()
      await rs.writeJson(helloMessage(mine.hello))
      keys = await deriveKeys('receiver', mine, peer, normalizeCode(code))
      const confirm = await rs.nextJson()
      this.ensureListening()
      // The code may have been renewed while we waited; then this attempt counts as wrong.
      if (confirm.t !== 'confirm' || code !== this.code || !macMatches(keys.peerConfirm, confirm.mac)) {
        this.failures++
        const left = Math.max(0, MAX_FAILED_ATTEMPTS - this.failures)
        this.opts.onAttempt?.({ failures: this.failures, locked: this.locked, message: 'Someone tried to connect with a wrong code' })
        await rs.writeJson({ t: 'error', code: 'wrong-code', left, message: left ? `Wrong pairing code. ${left} tries left.` : 'Wrong pairing code. No tries left: get a new code on the new PC.' })
        rs.close()
        return
      }
      await rs.writeJson({ t: 'confirm', mac: keys.myConfirm.toString('base64') })
      // stop() may have run while the confirmation was being written.
      this.ensureListening()
    } finally {
      clearTimeout(deadline)
    }
    // Paired: the code is used up and nobody else may connect.
    this.paired = true
    this.closeServer()
    this.channel = new SecureChannel(rs, keys)
    await this.session(this.channel)
  }

  /** User accepted the offer. Checks the folder and free space first; throws if they don't fit. */
  async accept(destDir: string): Promise<void> {
    if (this.state !== 'offer' || !this.offer || !this.decide) throw new Error('There is no offer to accept')
    const dest = await Destination.open(destDir)
    const free = await freeBytes(dest.root)
    if (free < this.offer.totalBytes + FREE_SPACE_RESERVE) {
      throw new Error(`Not enough free space in ${dest.root}: the transfer needs ${this.offer.totalBytes} bytes plus a ${FREE_SPACE_RESERVE / 1048576} MB reserve, but only ${free} bytes are free.`)
    }
    this.decide({ accept: true, dest })
  }

  reject(reason = 'The new PC declined the transfer'): void {
    if (this.state !== 'offer' || !this.decide) throw new Error('There is no offer to reject')
    this.decide({ accept: false, reason })
  }

  /** Stops listening and ends any session in progress. */
  async stop(): Promise<void> {
    this.closeServer()
    if (this.state === 'offer' && this.decide) {
      this.decide({ accept: false, reason: 'The new PC stopped receiving' })
      return
    }
    if (this.state === 'receiving' && this.channel) {
      this.cancelled = true
      const ch = this.channel
      // The receive loop sees `cancelled` on its next message and cleans up; the timer covers a
      // sender that has gone quiet, so stopping never hangs.
      setTimeout(() => ch.rs.socket.destroy(), 3000).unref()
      await ch.send({ t: 'cancel' })
      return
    }
    if (this.state === 'listening' || this.state === 'idle') {
      this.state = 'finished'
      // A handshake in flight (or a paired sender that hasn't sent its offer yet) ends here.
      this.handshakeSock?.destroy()
    }
  }

  private finish(r: Partial<ReceiveResult> & { outcome: ReceiveResult['outcome'] }): ReceiveResult {
    const full: ReceiveResult = { received: 0, bytes: 0, renamed: 0, failed: [], notes: [], folder: null, ...r }
    if (this.state === 'finished') return full
    this.state = 'finished'
    this.closeServer()
    this.channel?.rs.socket.end()
    this.opts.onDone?.(full)
    return full
  }

  private async session(ch: SecureChannel): Promise<void> {
    const first = await ch.recv(60_000)
    this.ensureListening()
    this.offer = parseOffer(first.msg)
    const decision = new Promise<Decision>((resolve) => (this.decide = resolve))
    this.state = 'offer'
    // Keep listening while the user decides, so a cancel from the sender is noticed.
    const settle = (p: Promise<Frame>): Promise<Settled> => p.then((f) => ({ ok: true as const, f }), (e: Error) => ({ ok: false as const, e }))
    const pending = settle(ch.recv())
    this.opts.onOffer?.(this.offer)
    const answer = await Promise.race([decision.then((d) => ({ d })), pending.then((s) => ({ s }))])
    this.decide = null
    if ('s' in answer) {
      const s = answer.s
      if (s.ok && s.f.msg.t === 'cancel') return void this.finish({ outcome: 'cancelled', error: 'The old PC cancelled the transfer' })
      return void this.finish({ outcome: 'failed', error: s.ok ? `Unexpected message "${String(s.f.msg.t)}" before the offer was answered` : s.e.message })
    }
    const d = answer.d
    if (!d.accept) {
      await ch.send({ t: 'reject', reason: d.reason })
      return void this.finish({ outcome: 'rejected', error: d.reason })
    }
    await ch.send({ t: 'accept' })
    this.state = 'receiving'
    await this.receive(ch, d.dest, this.offer, pending)
  }

  private async receive(ch: SecureChannel, dest: Destination, offer: Offer, firstFrame: Promise<Settled>): Promise<void> {
    const res: ReceiveResult = { outcome: 'done', received: 0, bytes: 0, renamed: 0, failed: [], notes: [], folder: dest.root }
    const note = (n: string) => res.notes.length < MAX_NOTES && res.notes.push(n)
    const failed: FileProblem[] = res.failed
    let committed = 0
    let filesSeen = 0
    let cur: Incoming | null = null
    let lastProgress = 0
    const progress = (force = false) => {
      const now = Date.now()
      if (!force && now - lastProgress < 100) return
      lastProgress = now
      this.opts.onProgress?.({ files: filesSeen, totalFiles: offer.totalFiles, bytes: res.bytes, totalBytes: offer.totalBytes, current: cur?.rel ?? '' })
    }
    const next = async (): Promise<Frame> => {
      const s = await firstFrame
      firstFrame = settleNext()
      if (!s.ok) throw s.e
      return s.f
    }
    const settleNext = (): Promise<Settled> => ch.recv().then((f) => ({ ok: true as const, f }), (e: Error) => ({ ok: false as const, e }))
    const dropCurrent = async () => {
      if (cur?.file) await dest.discard(cur.file)
      cur = null
    }
    try {
      for (;;) {
        const { msg, bin } = await next()
        if (this.cancelled) throw new Error('Stopped')
        if (msg.t === 'file') {
          if (cur) throw new Error('The old PC started a file before finishing the previous one')
          const rel = msg.path
          const size = msg.size
          if (typeof rel !== 'string' || rel.length === 0 || rel.length > 4096) throw new Error('The old PC sent a file without a valid name')
          if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) throw new Error('The old PC sent a file with an invalid size')
          filesSeen++
          if (filesSeen > offer.totalFiles) throw new Error('The old PC sent more files than it offered')
          if (committed + size > offer.totalBytes) throw new Error('The old PC tried to send more data than you accepted. The transfer was stopped.')
          committed += size
          // A date the file system can't store (like 1e300) would make utimes throw: don't apply it.
          const mtime = typeof msg.mtime === 'number' && msg.mtime >= MIN_MTIME && msg.mtime <= MAX_MTIME ? msg.mtime : 0
          const keep = rel === APP_LIST_PATH && size <= MAX_APP_LIST_BYTES && offer.items.some((i) => i.kind === 'apps') ? [] : null
          cur = { rel, size, got: 0, mtime, badMtime: msg.mtime !== undefined && mtime === 0, hash: createHash('sha256'), file: null, problem: null, keep }
          try {
            cur.file = await dest.create(rel)
          } catch (e) {
            cur.problem = (e as Error).message
          }
        } else if (msg.t === 'data') {
          if (!cur) throw new Error('The old PC sent data outside a file')
          const chunk = bin ?? Buffer.alloc(0)
          cur.got += chunk.length
          if (cur.got > cur.size) throw new Error(`The old PC sent more data for ${cur.rel} than it announced. The transfer was stopped.`)
          cur.hash.update(chunk)
          cur.keep?.push(chunk)
          if (cur.file && !cur.problem) {
            try {
              await cur.file.fh.write(chunk)
            } catch (e) {
              cur.problem = `Writing failed: ${(e as Error).message}`
              await dest.discard(cur.file)
              cur.file = null
            }
          }
          res.bytes += chunk.length
          progress()
        } else if (msg.t === 'end') {
          if (!cur) throw new Error('The old PC ended a file it never started')
          const f: Incoming = cur
          let problem = f.problem
          if (!problem && typeof msg.error === 'string') problem = `The old PC could not read it: ${msg.error}`
          if (!problem && f.got !== f.size) problem = `Incomplete: got ${f.got} of ${f.size} bytes`
          if (!problem && msg.sha256 !== f.hash.digest('hex')) problem = 'Checksum mismatch'
          cur = null
          if (problem) {
            if (f.file) await dest.discard(f.file)
            failed.push({ path: f.rel, error: problem })
          } else if (f.file) {
            // Verified: only now does it get its real name.
            let saved
            try {
              saved = await dest.commit(f.file)
            } catch (e) {
              await dest.discard(f.file)
              failed.push({ path: f.rel, error: `Saving failed: ${(e as Error).message}` })
              progress()
              continue
            }
            res.received++
            if (saved.renamed) res.renamed++
            if (f.keep) res.appList = Buffer.concat(f.keep).toString('utf8')
            if (f.badMtime) {
              note(`${f.rel}: the old PC sent an impossible date, so the file has today's date`)
            } else if (f.mtime > 0) {
              try {
                await utimes(saved.path, new Date(f.mtime), new Date(f.mtime))
              } catch (e) {
                note(`${f.rel}: saved, but its date could not be set (${(e as Error).message})`)
              }
            }
          }
          progress()
        } else if (msg.t === 'skip') {
          if (cur) throw new Error('The old PC skipped a file in the middle of another')
          // A skipped file is one of the offered files, so skips can't exceed the offered count either.
          filesSeen++
          if (filesSeen > offer.totalFiles) throw new Error('The old PC sent more files than it offered')
          failed.push({ path: String(msg.path ?? '?').slice(0, 4096), error: `Not sent: ${String(msg.error ?? 'unknown reason').slice(0, 500)}` })
        } else if (msg.t === 'done') {
          if (cur) throw new Error('The old PC ended the transfer in the middle of a file')
          progress(true)
          await ch.send({ t: 'result', received: res.received, bytes: res.bytes, failed: failed.slice(0, 2000) })
          this.finish(res)
          return
        } else if (msg.t === 'cancel') {
          await dropCurrent()
          this.finish({ ...res, outcome: 'cancelled', error: 'The old PC cancelled the transfer' })
          return
        } else if (msg.t === 'error') {
          throw new Error(`The old PC stopped: ${String(msg.message ?? 'unknown error').slice(0, 500)}`)
        } else {
          throw new Error(`The old PC sent an unknown message "${String(msg.t).slice(0, 40)}"`)
        }
      }
    } catch (e) {
      await dropCurrent()
      if (this.cancelled) return void this.finish({ ...res, outcome: 'cancelled', error: 'You stopped the transfer' })
      let error = (e as Error).message
      if (!(e instanceof IntegrityError) && !ch.rs.closed) {
        // Tell the sender why, so it doesn't keep streaming into a closed session.
        await ch.send({ t: 'error', message: error }).catch((e2: Error) => (error += ` (the old PC could not be told: ${e2.message})`))
      }
      this.finish({ ...res, outcome: 'failed', error })
    }
  }
}
