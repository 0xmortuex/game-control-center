import { describe, expect, it } from 'vitest'
import { isTrustedUrl } from '../../src/main/trusted'

describe('IPC sender check', () => {
  it('accepts only the DriveKit page', () => {
    expect(isTrustedUrl('file:///C:/Program%20Files/DriveKit/resources/app.asar/out/renderer/index.html', undefined)).toBe(true)
    expect(isTrustedUrl('http://localhost:5173/', 'http://localhost:5173')).toBe(true)
    expect(isTrustedUrl('http://localhost:5174/', 'http://localhost:5173')).toBe(false)
    expect(isTrustedUrl('https://evil.example/', undefined)).toBe(false)
    expect(isTrustedUrl('file:///C:/Users/x/Downloads/page.html', undefined)).toBe(false)
    expect(isTrustedUrl('', undefined)).toBe(false)
  })
})
