// Generates resources/icon.png (256 px, app + installer) and resources/tray.png (32 px).
// A rounded square with a violet-to-cyan gradient and a white "control ring".
// Run: node scripts/make-icons.mjs
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})

function crc32(buf) {
  let c = 0xffffffff
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}

function png(size, pixel) {
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixel(x + 0.5, y + 0.5, size)
      const o = y * (size * 4 + 1) + 1 + x * 4
      raw[o] = r
      raw[o + 1] = g
      raw[o + 2] = b
      raw[o + 3] = a
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0))
  ])
}

const clamp = (v) => Math.max(0, Math.min(1, v))

function pixel(x, y, size) {
  const s = size
  const u = x / s
  const v = y / s
  // rounded square, radius 22%
  const r = 0.22
  const dx = Math.max(Math.abs(u - 0.5) - (0.5 - r), 0)
  const dy = Math.max(Math.abs(v - 0.5) - (0.5 - r), 0)
  const dist = Math.sqrt(dx * dx + dy * dy) - r
  const aa = 1.2 / s
  const inside = clamp(0.5 - dist / aa)
  if (inside <= 0) return [0, 0, 0, 0]
  // gradient violet (#6d5dfc) -> cyan (#22d3ee) along the diagonal
  const t = clamp((u + v) / 2)
  let R = 0x6d + (0x22 - 0x6d) * t
  let G = 0x5d + (0xd3 - 0x5d) * t
  let B = 0xfc + (0xee - 0xfc) * t
  // white ring with a gap at the top and a centre dot
  const cx = u - 0.5
  const cy = v - 0.5
  const rr = Math.sqrt(cx * cx + cy * cy)
  const ringR = 0.27
  const ringW = 0.055
  const angle = Math.atan2(cx, -cy) // 0 = straight up
  const gap = Math.abs(angle) < 0.42
  const ring = gap ? 0 : clamp(0.5 - (Math.abs(rr - ringR) - ringW / 2) / aa)
  const stem = Math.abs(cx) < 0.03 && cy < -0.08 && cy > -0.34 ? 1 : 0
  const dot = clamp(0.5 - (rr - 0.07) / aa)
  const white = Math.max(ring, stem, dot)
  R = R + (255 - R) * white
  G = G + (255 - G) * white
  B = B + (255 - B) * white
  return [Math.round(R), Math.round(G), Math.round(B), Math.round(255 * inside)]
}

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'resources')
fs.mkdirSync(out, { recursive: true })
fs.writeFileSync(path.join(out, 'icon.png'), png(256, pixel))
fs.writeFileSync(path.join(out, 'tray.png'), png(32, pixel))
console.log('wrote', path.join(out, 'icon.png'), 'and tray.png')
