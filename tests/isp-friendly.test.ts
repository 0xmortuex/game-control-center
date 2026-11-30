import { describe, expect, it } from 'vitest'
import { explainRouteFailure, ispSummaryText, routeFailureMessage, routeTone, routeZoneText } from '../src/shared/friendly'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en')

describe('ISP wording', () => {
  it('says nothing is collected yet before any measurement', () => {
    const s = ispSummaryText({ measuredWindows: 0, problemWindows: 0, days: 0 }, en)
    expect(s.tone).toBe('info')
    expect(s.text).toMatch(/Quality monitor/)
  })
  it('says no problems, or counts the problem minutes without blaming anyone', () => {
    expect(ispSummaryText({ measuredWindows: 120, problemWindows: 0, days: 1 }, en).tone).toBe('ok')
    const s = ispSummaryText({ measuredWindows: 200, problemWindows: 5, days: 3 }, en)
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
    expect(routeZoneText('isp', en.t)).toMatch(/guess/)
  })
  it('explains a stopped, unreadable or failed route check', () => {
    // The kind travels as a code in front of the message; the message itself is never read.
    expect(explainRouteFailure(routeFailureMessage('cancelled', 'The route check was cancelled.'), en.t).what).toMatch(/stopped/)
    const unreadable = explainRouteFailure(routeFailureMessage('unreadable', 'tracert printed no hop table that could be read. First line: "x"'), en.t)
    expect(unreadable.what).toMatch(/could not be understood/)
    expect(unreadable.detail).toBe('tracert printed no hop table that could be read. First line: "x"')
    expect(explainRouteFailure('boom', en.t).what).toMatch(/did not work/)
    expect(explainRouteFailure("Error invoking remote method 'isp:route': Error: cancel", en.t).what).toMatch(/did not work/)
  })
})
