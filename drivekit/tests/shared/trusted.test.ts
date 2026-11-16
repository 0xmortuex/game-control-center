import { describe, expect, it } from 'vitest'
import { isTrustedUrl } from '../../src/main/trusted'

const RENDERER = 'C:\\Program Files\\DriveKit\\resources\\app.asar\\out\\renderer\\index.html'

describe('IPC sender check', () => {
  it('accepts exactly the DriveKit page', () => {
    expect(isTrustedUrl('file:///C:/Program%20Files/DriveKit/resources/app.asar/out/renderer/index.html', undefined, RENDERER)).toBe(true)
    expect(isTrustedUrl('file:///c:/program%20files/drivekit/resources/app.asar/out/renderer/index.html#x', undefined, RENDERER)).toBe(true)
    expect(isTrustedUrl('http://localhost:5173/', 'http://localhost:5173', RENDERER)).toBe(true)
  })

  it('refuses any other page, including a look-alike renderer/index.html elsewhere', () => {
    expect(isTrustedUrl('file:///C:/Users/x/Downloads/out/renderer/index.html', undefined, RENDERER)).toBe(false)
    expect(isTrustedUrl('file:///C:/Users/x/Downloads/page.html', undefined, RENDERER)).toBe(false)
    expect(isTrustedUrl('http://localhost:5174/', 'http://localhost:5173', RENDERER)).toBe(false)
    expect(isTrustedUrl('https://evil.example/', undefined, RENDERER)).toBe(false)
    expect(isTrustedUrl('', undefined, RENDERER)).toBe(false)
  })
})
