// Fuzz-style robustness check: a signature's magic followed by a cut-off or random header (as at the
// end of a disk) must be rejected or reported, never throw out of probe()/length().

import { describe, expect, it } from 'vitest'
import { SIGNATURES, type Signature } from '../../src/engine/carve/signatures'
import { carve } from '../../src/engine/carve/carver'
import { BufferDevice, type Reader } from '../../src/engine/device'

const HEAD = 4096

function rng(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function readerOf(b: Buffer): Reader {
  return {
    size: b.length,
    read: async (off, len) => (off < 0 || off >= b.length ? Buffer.alloc(0) : Buffer.from(b.subarray(off, Math.min(b.length, off + len))))
  }
}

async function exercise(sig: Signature, file: Buffer): Promise<void> {
  const head = file.subarray(0, HEAD)
  const ext = sig.probe ? sig.probe(head) : sig.ext
  if (!ext) return
  if (sig.length) await sig.length(readerOf(file), 0, Math.min(sig.maxSize, file.length), head)
  if (sig.trim) sig.trim(file)
}

function withMagic(sig: Signature, tail: Buffer, prefix: Buffer): Buffer {
  return Buffer.concat([prefix.subarray(0, sig.at), sig.magic, tail])
}

/** Headers that pass a probe gated on more than the magic, so their truncations reach the field reads. */
function seeds(): Buffer[] {
  const raf = Buffer.alloc(0x6c)
  raf.write('FUJIFILMCCD-RAW 0100', 'latin1')
  raf.writeUInt32BE(0x6c, 0x54)
  raf.writeUInt32BE(0x10, 0x58)
  const rf64 = Buffer.alloc(40)
  rf64.write('RF64\xff\xff\xff\xffWAVEds64', 'latin1')
  rf64.writeUInt32LE(100, 20)
  const pst = Buffer.alloc(0xc0)
  pst.write('!BDN\0\0\0\0SM', 'latin1')
  pst.writeUInt16LE(23, 10)
  const tif = Buffer.from('49492a0008000000', 'hex')
  const cr2 = Buffer.from('49492a00100000004352020000000000', 'hex')
  // FLV: the probe checks the version byte, then the header length at offset 5.
  const flv = Buffer.from('464c5601050000000900000000', 'hex')
  return [raf, rf64, pst, tif, cr2, flv]
}

describe('signatures survive truncated headers', () => {
  it('truncations of probe-passing headers', async () => {
    const rand = rng(42)
    for (const seed of seeds()) {
      const sigs = SIGNATURES.filter((s) => seed.subarray(s.at, s.at + s.magic.length).equals(s.magic))
      expect(sigs.length).toBeGreaterThan(0)
      for (const sig of sigs) {
        for (let n = 0; n <= seed.length; n++) {
          const cut = seed.subarray(0, n)
          await expect(exercise(sig, cut)).resolves.toBeUndefined()
          const tail = Buffer.from(Array.from({ length: 1 + Math.floor(rand() * 64) }, () => Math.floor(rand() * 256)))
          await expect(exercise(sig, Buffer.concat([cut, tail]))).resolves.toBeUndefined()
        }
      }
    }
  })

  const N = 160
  for (const sig of SIGNATURES) {
    it(`${sig.ext} @${sig.at} ${sig.magic.toString('hex')}`, async () => {
      const rand = rng(sig.magic.readUInt8(0) * 7919 + sig.magic.length)
      const random = (n: number) => Buffer.from(Array.from({ length: n }, () => Math.floor(rand() * 256)))
      const prefix = Buffer.alloc(sig.at)
      for (let n = 0; n <= N; n++) {
        await expect(exercise(sig, withMagic(sig, Buffer.alloc(n), prefix))).resolves.toBeUndefined()
        await expect(exercise(sig, withMagic(sig, Buffer.alloc(n, 0xff), prefix))).resolves.toBeUndefined()
        await expect(exercise(sig, withMagic(sig, random(n), prefix))).resolves.toBeUndefined()
      }
      for (let k = 0; k < 40; k++) {
        await expect(exercise(sig, withMagic(sig, random(N + Math.floor(rand() * 2048)), random(sig.at)))).resolves.toBeUndefined()
      }
    })
  }

  it('a 20-byte RAF header at the end of a disk does not abort Deep Scan', async () => {
    const img = Buffer.concat([Buffer.alloc(512), Buffer.from('FUJIFILMCCD-RAW 0100', 'latin1')])
    const res = await carve(new BufferDevice(img), { onFound: () => {} })
    expect(res.cancelled).toBe(false)
  })
})
