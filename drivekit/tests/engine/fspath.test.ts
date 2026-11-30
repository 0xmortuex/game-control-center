import { describe, expect, it } from 'vitest'
import { fsPath } from '../../src/engine/device'

describe('raw device paths for fs.open', () => {
  it('passes device-namespace paths as an exact Buffer, so Node cannot append a trailing backslash', () => {
    for (const p of ['\\\\.\\PhysicalDrive2', '\\\\.\\E:', '\\\\?\\GLOBALROOT\\Device\\HarddiskVolumeShadowCopy3']) {
      const v = fsPath(p)
      expect(Buffer.isBuffer(v)).toBe(true)
      expect((v as Buffer).toString('utf8')).toBe(p)
    }
  })

  it('leaves ordinary file paths as strings', () => {
    expect(fsPath('D:\\Claude code free\\disk2.img')).toBe('D:\\Claude code free\\disk2.img')
    expect(fsPath('relative.img')).toBe('relative.img')
  })
})
