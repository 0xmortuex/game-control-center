/**
 * perf.tabcost: the cross-product culprit line (Vex writes it, GCC explains lag with it).
 * Real writer and reader in a throwaway folder (never the real PCBlackBox).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { describeEvent, kindLabel } from '../src/shared/blackbox-logic'
import {
  CONFIDENCE_CAP_CORROBORATED,
  CONFIDENCE_CAP_NO_BASELINE,
  CONFIDENCE_CAP_ONE_SIGNAL,
  tabCulpritFor
} from '../src/shared/lag-engine'
import { MAX_LINE_BYTES, createWriter, isKnownKind, queryEvents, type PcbbEvent } from '../src/shared/pcbb'
import { i18nFor } from '../src/shared/i18n'

const I18N_EN = i18nFor('en')

let dir: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-tabcost-'))
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

const T = '2026-10-14T18:10:00.000Z'
const line = (over: Record<string, unknown> = {}) => ({
  windowMs: 300000,
  spanMs: 240000,
  totalCpuSec: 60.5,
  cpuMeasured: true,
  verdict: 'notable',
  top: [{ kind: 'site', name: 'youtube.com', cpuPct: 31.4, cpuShare: 0.61, memMB: 640, tabs: 2 }],
  ...over
})

describe('perf.tabcost in the registry', () => {
  it('is a known kind with a label and a plain-English timeline line', () => {
    expect(isKnownKind('perf.tabcost')).toBe(true)
    expect(kindLabel(I18N_EN.t, 'perf.tabcost')).toBe('Browser tab load')
    const w = createWriter({ dir, src: 'vex', now: () => new Date(T) })
    expect(w.emit({ kind: 'perf.tabcost', data: line() }).ok).toBe(true)
    const [e] = queryEvents(dir, { kinds: ['perf.tabcost'] }).events
    expect(e?.src).toBe('vex')
    const d = describeEvent(I18N_EN, e as PcbbEvent)
    expect(d.title).toBe('A browser tab on youtube.com was using about 31% of a core')
    expect(d.tone).toBe('warn')
  })

  it('strips unknown fields, keeps at most 5 rows and stays under the line limit', () => {
    const top = Array.from({ length: 5 }, (_, i) => ({ kind: 'site', name: `site${i}.example.com`, cpuPct: 10 + i, cpuShare: 0.1, memMB: 1, tabs: 1, title: 'Secret title', url: 'https://x.test/a' }))
    const w = createWriter({ dir, src: 'vex', now: () => new Date(T) })
    expect(w.emit({ kind: 'perf.tabcost', data: line({ top, extra: 'x' }) }).ok).toBe(true)
    const raw = fs.readFileSync(path.join(dir, 'events-2026-10-14.ndjson'), 'utf8')
    expect(raw).not.toContain('Secret title')
    expect(raw).not.toContain('https://')
    expect(Buffer.byteLength(raw.trim(), 'utf8')).toBeLessThan(MAX_LINE_BYTES)
    // six rows is refused, not truncated silently
    expect(w.emit({ kind: 'perf.tabcost', data: line({ top: [...top, top[0]] }) }).ok).toBe(false)
  })

  it('never keeps a name or tab count on a private, unknown or closed row', () => {
    const w = createWriter({ dir, src: 'vex', now: () => new Date(T) })
    const top = [
      { kind: 'private', name: 'bank.example.com', cpuPct: 20, cpuShare: 0.4, memMB: 100, tabs: 3 },
      { kind: 'unknown', name: 'something', cpuPct: 1, cpuShare: 0.1, memMB: 1, tabs: 1 }
    ]
    expect(w.emit({ kind: 'perf.tabcost', data: line({ top }) }).ok).toBe(true)
    const raw = fs.readFileSync(path.join(dir, 'events-2026-10-14.ndjson'), 'utf8')
    expect(raw).not.toContain('bank.example.com')
    expect(raw).not.toContain('something')
    const [e] = queryEvents(dir, { kinds: ['perf.tabcost'] }).events
    for (const r of (e?.data['top'] as { tabs: number }[]) ?? []) expect(r.tabs).toBe(0)
    // and the timeline never names a private row
    expect(describeEvent(I18N_EN, e as PcbbEvent).title).toBe('Vex measured what its tabs were using')
  })

  it('an old reader keeps the kind as unknown', () => {
    fs.writeFileSync(path.join(dir, 'events-2026-10-14.ndjson'), JSON.stringify({ v: 1, id: 'x', t: T, src: 'vex', kind: 'perf.future', data: {} }) + '\n')
    expect(queryEvents(dir, {}).events).toHaveLength(1)
    expect(describeEvent(I18N_EN, { v: 1, id: 'x', t: T, src: 'vex', kind: 'perf.future', data: {} }).title).toContain('newer version')
  })
})

function ev(t: string, data: Record<string, unknown>): { t: string; kind: string; data: Record<string, unknown> } {
  return { t, kind: 'perf.tabcost', data }
}
const noCpu = { at: T, causes: [{ kind: 'disk' }] }
const cpuCause = { at: T, causes: [{ kind: 'cpu-bound' }] }

describe('tabCulpritFor: the correlation window and the wording', () => {
  it('names the host when the reading was written just after the incident and its span covers it', () => {
    const c = tabCulpritFor(I18N_EN, [ev('2026-10-14T18:10:40.000Z', line({ spanMs: 120000 }))], noCpu)
    expect(c?.host).toBe('youtube.com')
    expect(c?.text).toBe('A browser tab on youtube.com was using about 31% of a core')
    expect(c?.evidence.join(' ')).toContain('averaged over 2 minutes')
  })

  it('ignores a reading whose span ended before the incident or began after it', () => {
    expect(tabCulpritFor(I18N_EN, [ev('2026-10-14T18:09:00.000Z', line({ spanMs: 30000 }))], noCpu)).toBeNull()
    expect(tabCulpritFor(I18N_EN, [ev('2026-10-14T18:12:00.000Z', line({ spanMs: 30000 }))], noCpu)).toBeNull()
  })

  it('ignores private rows, panels and sites under the notable threshold', () => {
    const top = [
      { kind: 'private', cpuPct: 90, cpuShare: 0.9, memMB: 1, tabs: 0 },
      { kind: 'panel', name: 'AI panel', cpuPct: 50, cpuShare: 0.5, memMB: 1, tabs: 0 },
      { kind: 'site', name: 'quiet.example.com', cpuPct: 3, cpuShare: 0.05, memMB: 1, tabs: 1 }
    ]
    expect(tabCulpritFor(I18N_EN, [ev(T, line({ top }))], noCpu)).toBeNull()
  })

  it('picks the busiest site across readings', () => {
    const a = ev(T, line({ top: [{ kind: 'site', name: 'a.example.com', cpuPct: 12, cpuShare: 0.3, memMB: 1, tabs: 1 }] }))
    const b = ev(T, line({ top: [{ kind: 'site', name: 'b.example.com', cpuPct: 44, cpuShare: 0.6, memMB: 1, tabs: 1 }] }))
    expect(tabCulpritFor(I18N_EN, [a, b], noCpu)?.host).toBe('b.example.com')
  })
})

describe('tabCulpritFor: confidence never above the existing caps', () => {
  it('alone it is capped like an analysis with no baseline', () => {
    const c = tabCulpritFor(I18N_EN, [ev(T, line({ top: [{ kind: 'site', name: 'hot.example.com', cpuPct: 400, cpuShare: 1, memMB: 1, tabs: 1 }] }))], noCpu)
    expect(c?.confidence).toBeLessThanOrEqual(CONFIDENCE_CAP_NO_BASELINE)
    expect(c?.confidence).toBeLessThanOrEqual(CONFIDENCE_CAP_ONE_SIGNAL)
  })

  it('with the incident\'s own CPU reading it may be higher but stays under the corroborated cap', () => {
    const hot = line({ top: [{ kind: 'site', name: 'hot.example.com', cpuPct: 60, cpuShare: 0.9, memMB: 1, tabs: 1 }] })
    const solo = tabCulpritFor(I18N_EN, [ev(T, hot)], noCpu)
    const both = tabCulpritFor(I18N_EN, [ev(T, hot)], cpuCause)
    expect(both?.confidence).toBeGreaterThan(solo?.confidence ?? 1)
    expect(both?.confidence).toBeLessThanOrEqual(CONFIDENCE_CAP_CORROBORATED)
  })
})
