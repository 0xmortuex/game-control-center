import { describe, expect, it } from 'vitest'
import { pingTargetSchema } from '../src/shared/schemas'
import { MAX_TARGETS, newPingTarget } from '../src/renderer/src/pages/network-logic'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en').t

const existing = [
  { id: 'cloudflare', label: 'Cloudflare', host: '1.1.1.1' },
  { id: 'google', label: 'Google', host: '8.8.8.8' }
]

describe('newPingTarget', () => {
  it('builds a target the settings schema accepts', () => {
    const r = newPingTarget('Game server', ' 185.199.108.153 ', existing, en)
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.target).toEqual({ id: 'game-server', label: 'Game server', host: '185.199.108.153' })
      expect(pingTargetSchema.safeParse(r.target).success).toBe(true)
    }
  })

  it('uses the host as the name when none is typed', () => {
    const r = newPingTarget('  ', 'dns.google', existing, en)
    expect(r.ok && r.target.label).toBe('dns.google')
  })

  it('gives a second target with the same name a different id, so removing one cannot remove both', () => {
    const r = newPingTarget('Google', 'dns.google', existing, en)
    expect(r.ok && r.target.id).toBe('google-2')
    const again = newPingTarget('Google', '8.8.4.4', [...existing, { id: 'google-2', label: 'Google', host: 'dns.google' }], en)
    expect(again.ok && again.target.id).toBe('google-3')
  })

  it('refuses a host that is already watched, in any letter case', () => {
    const r = newPingTarget('Again', 'DNS.google', [...existing, { id: 'g', label: 'Google DNS', host: 'dns.google' }], en)
    expect(r).toEqual({ ok: false, problem: 'dns.google is already watched as "Google DNS".' })
  })

  it('explains URLs, spaces, ports and empty hosts', () => {
    for (const bad of ['http://example.com/x', 'exa mple.com', 'example.com:443', 'example.com/path']) {
      const r = newPingTarget('x', bad, existing, en)
      expect(r.ok, bad).toBe(false)
      if (!r.ok) expect(r.problem, bad).toContain('host name')
    }
    expect(newPingTarget('x', '  ', existing, en)).toEqual({ ok: false, problem: 'Enter a host name or an IPv4 address.' })
  })

  it('refuses a name past the 40 characters the settings accept', () => {
    const r = newPingTarget('n'.repeat(41), 'example.com', existing, en)
    expect(r.ok).toBe(false)
  })

  it('says so when the list is full', () => {
    const full = Array.from({ length: MAX_TARGETS }, (_, i) => ({ id: `t${i}`, label: `T${i}`, host: `10.0.0.${i + 1}` }))
    const r = newPingTarget('One more', '10.0.1.1', full, en)
    expect(r).toEqual({ ok: false, problem: 'At most 8 targets can be watched. Remove one to add another.' })
  })
})
