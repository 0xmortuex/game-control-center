// Length-prefixed frames for the app <-> helper pipe:
//   u32 json length | json | u32 binary length | binary
// so file bytes travel as raw binary instead of base64.

export interface Frame {
  msg: Record<string, unknown>
  bin?: Buffer
}

export const MAX_JSON = 64 * 1024 * 1024
export const MAX_BIN = 64 * 1024 * 1024

export function encodeFrame(msg: object, bin?: Buffer): Buffer {
  const json = Buffer.from(JSON.stringify(msg), 'utf8')
  if (json.length > MAX_JSON) throw new Error(`Message too large (${json.length} bytes)`)
  const b = bin ?? Buffer.alloc(0)
  if (b.length > MAX_BIN) throw new Error(`Binary payload too large (${b.length} bytes)`)
  const head = Buffer.alloc(4)
  head.writeUInt32LE(json.length)
  const binHead = Buffer.alloc(4)
  binHead.writeUInt32LE(b.length)
  return Buffer.concat([head, json, binHead, b])
}

export class FrameDecoder {
  private buf: Buffer = Buffer.alloc(0)

  /** Feeds bytes; returns complete frames. Throws on a malformed stream. */
  push(chunk: Buffer): Frame[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    const out: Frame[] = []
    for (;;) {
      if (this.buf.length < 4) break
      const jl = this.buf.readUInt32LE(0)
      if (jl > MAX_JSON) throw new Error(`Frame JSON length ${jl} exceeds limit`)
      if (this.buf.length < 8 + jl) break
      const bl = this.buf.readUInt32LE(4 + jl)
      if (bl > MAX_BIN) throw new Error(`Frame binary length ${bl} exceeds limit`)
      if (this.buf.length < 8 + jl + bl) break
      const parsed: unknown = JSON.parse(this.buf.toString('utf8', 4, 4 + jl))
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Frame is not a JSON object')
      const bin = bl ? Buffer.from(this.buf.subarray(8 + jl, 8 + jl + bl)) : undefined
      out.push({ msg: parsed as Record<string, unknown>, bin })
      this.buf = this.buf.subarray(8 + jl + bl)
    }
    return out
  }
}
