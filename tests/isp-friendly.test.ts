import { describe, expect, it } from 'vitest'
import { explainRouteFailure, ispSummaryText, routeTone, routeZoneText } from '../src/shared/friendly'

describe('ISP wording', () => {
  it('says nothing is collected yet before any measurement', () => {
    const s = ispSummaryText({ measuredWindows: 0, problemWindows: 0, days: 0 })
    expect(s.tone).toBe('info')
    expect(s.text).toMatch(/Quality monitor/)
  })
  it('says no problems, or counts the problem minutes without blaming anyone', () => {
    expect(ispSummaryText({ measuredWindows: 120, problemWindows: 0, days: 1 }).tone).toBe('ok')
    const s = ispSummaryText({ measuredWindows: 200, problemWindows: 5, days: 3 })
    expect(s.tone).toBe('warn')
    expect(s.title).toBe('5 problem minutes seen')
    expect(s.text).toContain('2.5%')
    expect(s.text).not.toMatch(/fault|blame/i)
  })
  it('colours route verdicts: real problems red, mid-route noise green', () => {
    expect(routeTone('real-loss')).toBe('danger')
    expect(routeTone('transient')).toBe('ok')
    expect(routeTone('suspect-loss')).toBe('warn')
    expect(routeTone('inconclusive')).toBe('info')
    expect(routeZoneText('isp')).toMatch(/guess/)
  })
  it('explains a stopped, unreadable or failed route check', () => {
    expect(explainRouteFailure('The route check was cancelled.').what).toMatch(/stopped/)
    expect(explainRouteFailure('tracert printed no hop table that could be read. First line: "x"').what).toMatch(/could not be understood/)
    expect(explainRouteFailure('boom').what).toMatch(/did not work/)
  })
})
