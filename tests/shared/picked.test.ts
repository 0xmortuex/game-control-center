import { describe, expect, it } from 'vitest'
import { PickedPaths } from '../../src/main/picked'

describe('picked paths', () => {
  it('accepts only picked files, and paths inside picked output folders', () => {
    const p = new PickedPaths()
    p.add('C:\\Users\\me\\Pictures\\a.jpg')
    p.addFolder('D:\\Recovered')
    expect(p.has('c:\\users\\me\\pictures\\A.JPG')).toBe(true)
    expect(p.has('D:\\Recovered\\Deep Scan\\x.jpg')).toBe(true)
    expect(p.has('D:\\RecoveredOther\\x.jpg')).toBe(false)
    expect(p.has('C:\\Users\\me\\Pictures\\b.jpg')).toBe(false)
    expect(p.has('D:\\Recovered\\..\\Windows\\x.dll')).toBe(false)
    expect(() => p.assert('C:\\Windows\\System32\\x.dll', 'file')).toThrow(/file dialog/)
    expect(() => p.assert(42, 'output folder')).toThrow(/Choose the output folder/)
  })
})
