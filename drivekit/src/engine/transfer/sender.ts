// The old PC's side: connects to the address the user typed, proves it knows the pairing code,
// sends the list of items, and streams files only after the receiver accepts.

import { createHash } from 'node:crypto'
import { open, stat } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { normalizeCode } from './code'
import { isFileProblemList, type FileProblem, type ItemKind, type Offer, type Progress, type SendResult } from './protocol'
import { CHUNK, deriveKeys, helloMessage, macMatches, newKeyPair, parseHello, RecordSocket, SecureChannel } from './wire'
import type { Frame } from '../../shared/frames'

export interface SourceFile {
  /** Path as it should appear on the new PC, '/'-separated, e.g. "Documents/Taxes/2025.pdf". */
  rel: string
  size: number
  mtime?: number
  /** A file on disk ... */
  abs?: string
  /** ... or generated content (the installed-apps report). */
  data?: Buffer
}

export interface SendItem {
  kind: ItemKind
  label: string
  files: SourceFile[]
  bytes: number
  /** Things the scan could not include (unreadable folders, skipped links). Shown to the user. */
  problems: string[]
}

export interface SendOptions {
  host: string
  port: number
  code: string
  from: string
  items: SendItem[]
  onStage?(stage: 'connecting' | 'pairing' | 'waiting' | 'sending'): void
  onProgress?(p: Progress): void
  signal?: AbortSignal
  /** Test seam that plays a modified sender: rewrites the offer before it is sent. */
  tamperOffer?(o: Offer): Offer
}

const TIMEOUT = 20_000

function errorFrom(m: Record<string, unknown>): Error {
  const text = typeof m.message === 'string' ? m.message.slice(0, 300) : 'The new PC refused the connection'
  return Object.assign(new Error(text), { code: typeof m.code === 'string' ? m.code : 'error' })
}

function openSocket(host: string, port: number, signal?: AbortSignal): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = connect({ host, port })
    const timer = setTimeout(() => {
      s.destroy()
      reject(new Error(`No answer from ${host}:${port}. Check the address, that the new PC is on the Receive screen, and that Windows Firewall allows DriveKit there.`))
    }, TIMEOUT)
    const abort = () => s.destroy(new Error('Cancelled'))
    signal?.addEventListener('abort', abort, { once: true })
    s.once('connect', () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      s.setNoDelay(true)
      resolve(s)
    })
    s.once('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      reject(e.code === 'ECONNREFUSED' ? new Error(`${host}:${port} refused the connection. Is DriveKit on the new PC showing the Receive screen?`) : e)
    })
  })
}

export function buildOffer(from: string, items: SendItem[]): Offer {
  const out = items.map((i) => ({ kind: i.kind, label: i.label, files: i.files.length, bytes: i.files.reduce((a, f) => a + f.size, 0) }))
  return { from, items: out, totalFiles: out.reduce((a, b) => a + b.files, 0), totalBytes: out.reduce((a, b) => a + b.bytes, 0) }
}

/** Pairs, offers and sends. Throws on pairing or connection errors; returns rejected/cancelled outcomes. */
export async function sendTransfer(o: SendOptions): Promise<SendResult> {
  const code = normalizeCode(o.code)
  o.onStage?.('connecting')
  const sock = await openSocket(o.host, o.port, o.signal)
  const rs = new RecordSocket(sock)
  const onAbort = () => sock.destroy()
  o.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    o.onStage?.('pairing')
    const mine = newKeyPair()
    await rs.writeJson(helloMessage(mine.hello))
    const hello = await rs.nextJson(TIMEOUT)
    if (hello.t === 'error') throw errorFrom(hello)
    const keys = await deriveKeys('sender', mine, parseHello(hello), code)
    await rs.writeJson({ t: 'confirm', mac: keys.myConfirm.toString('base64') })
    const reply = await rs.nextJson(TIMEOUT)
    if (reply.t === 'error') throw errorFrom(reply)
    if (reply.t !== 'confirm' || !macMatches(keys.peerConfirm, reply.mac)) {
      throw new Error('The other computer could not prove it knows the pairing code. It may not be your new PC. Nothing was sent.')
    }
    const ch = new SecureChannel(rs, keys)
    // Only the offer's totals are sent up front: the receiver shows them and must accept first.
    const offer = o.tamperOffer ? o.tamperOffer(buildOffer(o.from, o.items)) : buildOffer(o.from, o.items)
    await ch.send({ t: 'offer', ...offer })
    o.onStage?.('waiting')
    const answer = await ch.recv()
    if (answer.msg.t === 'reject') {
      return { outcome: 'rejected', sent: 0, bytes: 0, skipped: [], receiverFailed: [], reason: String(answer.msg.reason ?? 'The new PC declined').slice(0, 300) }
    }
    if (answer.msg.t === 'cancel') return { outcome: 'cancelled', sent: 0, bytes: 0, skipped: [], receiverFailed: [], reason: 'The new PC stopped receiving' }
    if (answer.msg.t !== 'accept') throw new Error(`The new PC answered with "${String(answer.msg.t).slice(0, 40)}" instead of accepting`)
    o.onStage?.('sending')
    return await stream(ch, offer, o)
  } catch (e) {
    if (o.signal?.aborted) return { outcome: 'cancelled', sent: 0, bytes: 0, skipped: [], receiverFailed: [], reason: 'You cancelled the transfer' }
    throw e
  } finally {
    o.signal?.removeEventListener('abort', onAbort)
    sock.end()
  }
}

async function stream(ch: SecureChannel, offer: Offer, o: SendOptions): Promise<SendResult> {
  const res: SendResult = { outcome: 'done', sent: 0, bytes: 0, skipped: [], receiverFailed: [] }
  // The receiver only talks again at the end (result) or to stop us (cancel/error): watch for it.
  let early: Frame | null = null
  let watchErr: Error | null = null
  const watch = ch.recv().then(
    (f) => {
      early = f
      return f
    },
    (e: Error) => {
      watchErr = e
      throw e
    }
  )
  watch.catch(() => undefined) // observed below via watchErr/early; this only marks it handled
  const checkPeer = () => {
    const f = early as Frame | null
    if (f && f.msg.t === 'cancel') throw new Error('The new PC stopped the transfer')
    if (f && f.msg.t === 'error') throw new Error(`The new PC stopped the transfer: ${String(f.msg.message ?? '').slice(0, 500)}`)
    if (f) throw new Error(`The new PC sent "${String(f.msg.t).slice(0, 40)}" during the transfer`)
    if (watchErr) throw watchErr
  }
  const total = offer.totalFiles
  let budget = offer.totalBytes
  let files = 0
  let last = 0
  const progress = (current: string, force = true) => {
    const now = Date.now()
    if (!force && now - last < 100) return
    last = now
    o.onProgress?.({ files, totalFiles: total, bytes: res.bytes, totalBytes: offer.totalBytes, current })
  }
  try {
    await sendFiles()
  } catch (e) {
    // A write failing because the receiver hung up: report the receiver's reason if it gave one.
    checkPeer()
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ERR_STREAM_WRITE_AFTER_END') throw new Error(`The connection to the new PC was lost (${code})`)
    throw e
  }
  checkPeer()
  await ch.send({ t: 'done' })
  progress('')
  const end = await Promise.race([watch, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('The new PC did not confirm the end of the transfer')), 60_000).unref())])
  if (end.msg.t !== 'result') checkPeer()
  const failed: FileProblem[] = isFileProblemList(end.msg.failed) ? end.msg.failed : []
  res.receiverFailed = failed
  return res

  async function sendFiles(): Promise<void> {
    for (const item of o.items) {
      for (const f of item.files) {
        checkPeer()
        files++
        progress(f.rel, false)
        if (f.data) {
          await ch.send({ t: 'file', path: f.rel, size: f.size, mtime: f.mtime ?? Date.now() })
          for (let off = 0; off < f.data.length; off += CHUNK) {
            const chunk = f.data.subarray(off, off + CHUNK)
            await ch.send({ t: 'data' }, chunk)
            res.bytes += chunk.length
          }
          await ch.send({ t: 'end', sha256: createHash('sha256').update(f.data).digest('hex') })
          budget -= f.size
          res.sent++
          continue
        }
        if (!f.abs) throw new Error(`Item ${f.rel} has no source`)
        let size: number
        let mtime: number
        try {
          const st = await stat(f.abs)
          size = st.size
          mtime = st.mtimeMs
        } catch (e) {
          res.skipped.push({ path: f.rel, error: (e as Error).message })
          await ch.send({ t: 'skip', path: f.rel, error: (e as Error).message })
          continue
        }
        if (size > budget) {
          // It grew since the scan; the receiver only accepted the scanned total.
          const error = 'The file grew after it was scanned. Scan again to include it.'
          res.skipped.push({ path: f.rel, error })
          await ch.send({ t: 'skip', path: f.rel, error })
          continue
        }
        let fh
        try {
          fh = await open(f.abs, 'r')
        } catch (e) {
          res.skipped.push({ path: f.rel, error: (e as Error).message })
          await ch.send({ t: 'skip', path: f.rel, error: (e as Error).message })
          continue
        }
        budget -= size
        const hash = createHash('sha256')
        let readError: string | null = null
        try {
          await ch.send({ t: 'file', path: f.rel, size, mtime })
          let off = 0
          while (off < size) {
            checkPeer()
            const buf = Buffer.allocUnsafe(Math.min(CHUNK, size - off))
            let n: number
            try {
              n = (await fh.read(buf, 0, buf.length, off)).bytesRead
            } catch (e) {
              readError = (e as Error).message
              break
            }
            if (n === 0) {
              readError = 'The file got shorter while it was being sent'
              break
            }
            const chunk = buf.subarray(0, n)
            hash.update(chunk)
            await ch.send({ t: 'data' }, chunk)
            off += n
            res.bytes += n
            progress(f.rel, false)
          }
        } finally {
          await fh.close()
        }
        if (readError) {
          res.skipped.push({ path: f.rel, error: readError })
          await ch.send({ t: 'end', error: readError })
        } else {
          await ch.send({ t: 'end', sha256: hash.digest('hex') })
          res.sent++
        }
      }
    }
  }
}
