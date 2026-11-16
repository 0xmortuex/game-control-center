// Generates build/icon.png (512x512): a rounded teal-to-blue square with a white disk platter.
import { writeFileSync } from 'node:fs'
import { deflateSync, crc32 } from 'node:zlib'

const S = 512
const px = Buffer.alloc(S * S * 4)
const lerp = (a, b, t) => Math.round(a + (b - a) * t)
for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    const i = (y * S + x) * 4
    // Rounded square mask (radius 96) with 1px anti-aliasing.
    const r = 96, m = 24
    const cx = Math.min(Math.max(x, m + r), S - m - r), cy = Math.min(Math.max(y, m + r), S - m - r)
    const d = Math.hypot(x - cx, y - cy) - r
    const inSq = x >= m && x < S - m && y >= m && y < S - m
    const alpha = inSq ? Math.max(0, Math.min(1, 0.5 - d)) : 0
    const t = (x + y) / (2 * S)
    let R = lerp(0x3f, 0x2d, t), G = lerp(0xb6, 0x6f, t), B = lerp(0xa8, 0xb8, t)
    // Platter: white ring + hub, centred.
    const dist = Math.hypot(x - S / 2, y - S / 2)
    const ring = Math.max(0, Math.min(1, 0.5 - Math.abs(dist - 150) + 14))
    const hub = Math.max(0, Math.min(1, 0.5 - (dist - 34)))
    const w = Math.max(ring, hub)
    R = lerp(R, 255, w); G = lerp(G, 255, w); B = lerp(B, 255, w)
    // Read head: a white bar from the corner towards the platter.
    const hx = x - 360, hy = y - 360
    const along = (hx + hy) / Math.SQRT2, across = Math.abs(hx - hy) / Math.SQRT2
    if (along > -120 && along < 40 && across < 16) { R = 255; G = 255; B = 255 }
    px[i] = R; px[i + 1] = G; px[i + 2] = B; px[i + 3] = Math.round(alpha * 255)
  }
}
const raw = Buffer.alloc((S * 4 + 1) * S)
for (let y = 0; y < S; y++) px.copy(raw, y * (S * 4 + 1) + 1, y * S * 4, (y + 1) * S * 4)
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, c])
}
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4); ihdr[8] = 8; ihdr[9] = 6
writeFileSync(new URL('./icon.png', import.meta.url), Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]))
console.log('wrote build/icon.png')
