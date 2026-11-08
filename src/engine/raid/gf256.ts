// GF(2^8) arithmetic as Linux md raid6 uses it (lib/raid6): polynomial x^8 + x^4 + x^3 + x^2 + 1
// (0x11d), generator g = 2. Q = sum over data disks z of g^z * D_z, with z the disk's syndrome index.

const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    EXP[i] = x
    LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  // Doubled so a sum of two logs indexes without a modulo.
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]!
}

/** g^e for any whole e >= 0. */
export function gfPow2(e: number): number {
  return EXP[e % 255]!
}

export function gfMul(a: number, b: number): number {
  return a && b ? EXP[LOG[a]! + LOG[b]!]! : 0
}

export function gfInv(a: number): number {
  if (!a) throw new Error('GF(2^8): zero has no inverse')
  return EXP[255 - LOG[a]!]!
}

/** out ^= c * src, byte by byte. */
export function gfMulXor(out: Buffer, src: Buffer, c: number): void {
  if (!c) return
  const lc = LOG[c]!
  for (let i = 0; i < out.length; i++) {
    const s = src[i]!
    if (s) out[i]! ^= EXP[LOG[s]! + lc]!
  }
}

/** b = c * b, in place. */
export function gfScale(b: Buffer, c: number): void {
  if (c === 1) return
  if (!c) {
    b.fill(0)
    return
  }
  const lc = LOG[c]!
  for (let i = 0; i < b.length; i++) {
    const s = b[i]!
    if (s) b[i] = EXP[LOG[s]! + lc]!
  }
}
