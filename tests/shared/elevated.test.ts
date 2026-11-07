import { describe, expect, it } from 'vitest'
import { decodeText } from '../../src/main/elevated'

describe('elevated task output decoding', () => {
  it('reads UTF-16LE (PowerShell *> redirection), UTF-8 with BOM and plain UTF-8', () => {
    const text = 'Disk 2 bereit: Größe ✓'
    expect(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]))).toBe(text)
    expect(decodeText(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]))).toBe(text)
    expect(decodeText(Buffer.from(text, 'utf8'))).toBe(text)
  })
})
