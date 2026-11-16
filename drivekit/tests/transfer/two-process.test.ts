// PC Transfer with the sender in a separate OS process (its own Node runtime, keys and sockets),
// talking to the receiver over TCP on 127.0.0.1. Closer to two PCs than the in-process tests.

import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ReceiveResult } from '../../src/engine/transfer/protocol'
import { Receiver } from '../../src/engine/transfer/receiver'

let base: string
let senderJs: string

const SENDER_SRC = `
import { scanFolder } from ${JSON.stringify(resolve('src/engine/transfer/items.ts').replace(/\\/g, '/'))}
import { sendTransfer } from ${JSON.stringify(resolve('src/engine/transfer/sender.ts').replace(/\\/g, '/'))}

const [port, code, dir] = process.argv.slice(2)
const item = await scanFolder(dir, 'Documents')
const res = await sendTransfer({ host: '127.0.0.1', port: Number(port), code, from: 'OLD-PC', items: [item] })
process.stdout.write(JSON.stringify({ pid: process.pid, res }))
`

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'dk-transfer-2p-'))
  const entry = join(base, 'sender-entry.mjs')
  await writeFile(entry, SENDER_SRC)
  senderJs = join(base, 'sender.mjs')
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', target: 'node20', outfile: senderJs, logLevel: 'error' })
})

afterAll(async () => {
  await rm(base, { recursive: true, force: true })
})

function runSender(args: string[]): Promise<{ pid: number; res: { outcome: string; sent: number } }> {
  return new Promise((res, rej) =>
    execFile(process.execPath, [senderJs, ...args], { timeout: 60000 }, (err, stdout, stderr) => (err ? rej(new Error(`${err.message}\n${stderr}`)) : res(JSON.parse(stdout))))
  )
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex')

describe('PC Transfer between two processes', () => {
  it('sends a folder tree from another process, byte-identical', async () => {
    const src = join(base, 'old-pc')
    const dest = join(base, 'new-pc')
    await mkdir(join(src, 'Photos', '2024'), { recursive: true })
    await mkdir(dest)
    const files: Record<string, Buffer> = {
      'Photos/2024/beach.jpg': randomBytes(3 * 1024 * 1024 + 17),
      'Photos/notes.txt': Buffer.from('Ünïcödé notes ✓'),
      'empty.bin': Buffer.alloc(0)
    }
    for (const [rel, data] of Object.entries(files)) await writeFile(join(src, rel), data)

    let resolveDone!: (r: ReceiveResult) => void
    const done = new Promise<ReceiveResult>((r) => (resolveDone = r))
    const r: Receiver = new Receiver({ host: '127.0.0.1', port: 0, onOffer: () => void r.accept(dest), onDone: (d) => resolveDone(d) })
    const { port, code } = await r.start()

    const sender = await runSender([String(port), code, src])
    const got = await done
    expect(sender.pid).not.toBe(process.pid)
    expect(sender.res.outcome).toBe('done')
    expect(sender.res.sent).toBe(3)
    expect(got.outcome).toBe('done')
    expect(got.received).toBe(3)
    for (const [rel, data] of Object.entries(files)) expect(sha(await readFile(join(dest, 'Documents', rel)))).toBe(sha(data))
  })

  it('refuses a sender in another process that has the wrong code', async () => {
    const src = join(base, 'old-pc-2')
    await mkdir(src)
    await writeFile(join(src, 'a.txt'), 'x')
    const r = new Receiver({ host: '127.0.0.1', port: 0, onOffer: () => {}, onDone: () => {} })
    const { port, code } = await r.start()
    const wrong = code.replace(/[A-Z2-7]/, (c) => (c === 'A' ? 'B' : 'A'))
    await expect(runSender([String(port), wrong, src])).rejects.toThrow()
    r.stop()
  })
})
