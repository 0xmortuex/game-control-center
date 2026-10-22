/**
 * Splits a long list into pieces that each fit in one helper message. The pipe's line limit is
 * 64 KiB (helper/protocol.ts MAX_LINE_BYTES) and a message longer than that closes the
 * connection, so the pieces are cut by their encoded size, not by a fixed count.
 */

/** What an event's fixed parts (type, job number, braces) add to the pieces inside it. */
export const EVENT_OVERHEAD_BYTES = 200
/** Pieces stay well below the 64 KiB limit: names are measured as UTF-8 bytes, but escapes can grow them. */
export const MAX_PIECE_BYTES = 40_000
/** No piece holds more entries than the receiver's schema accepts. */
export const MAX_PIECE_ITEMS = 400

export function* chunkByBytes<T>(items: readonly T[], maxBytes: number = MAX_PIECE_BYTES, maxItems: number = MAX_PIECE_ITEMS): Generator<T[]> {
  let piece: T[] = []
  let bytes = EVENT_OVERHEAD_BYTES
  for (const item of items) {
    const size = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1
    if (size + EVENT_OVERHEAD_BYTES > maxBytes) throw new Error(`An entry is ${size} bytes, more than one message can carry.`)
    if (piece.length > 0 && (bytes + size > maxBytes || piece.length >= maxItems)) {
      yield piece
      piece = []
      bytes = EVENT_OVERHEAD_BYTES
    }
    piece.push(item)
    bytes += size
  }
  if (piece.length > 0) yield piece
}
