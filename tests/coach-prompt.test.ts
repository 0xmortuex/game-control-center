import { describe, expect, it } from 'vitest'
import {
  buildCoachPrompt,
  CoachAnswerError,
  coachSubjectSchema,
  MAX_FACT_CHARS,
  MAX_PROMPT_CHARS,
  maskExtra,
  parseCoachAnswer,
  type CoachSubject
} from '../src/shared/coach'
import { createRedactor } from '../src/main/doctor/redact'
import { boostFailureSubject, bottleneckSubject, doctorFindingSubject, flightCauseSubject, lagIncidentSubject, throttleSubject } from '../src/shared/coach-subjects'
import type { LagIncident } from '../src/shared/lag'
import type { DoctorCheck } from '../src/shared/doctor'
import type { BottleneckVerdict } from '../src/shared/bottleneck'
import { emptyReading, summarizeThrottle } from '../src/shared/throttle'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en')

const redact = createRedactor({ userName: 'FadiRaad', homeDir: 'C:\\Users\\FadiRaad', computerName: 'FADI-DESKTOP' })

function subject(over: Partial<CoachSubject> = {}): CoachSubject {
  return { kind: 'doctor-finding', title: 'Helper is not running', facts: ['Result: failed'], ruleBased: null, actions: ['settings'], ...over }
}

describe('what the coach is given is masked', () => {
  it('hides the user name, the profile folder, the PC name, e-mail, IP and MAC addresses and paths', () => {
    const p = buildCoachPrompt(
      subject({
        title: 'Log at C:\\Users\\FadiRaad\\AppData\\gcc.log',
        facts: [
          'FadiRaad on FADI-DESKTOP wrote D:\\Games\\Thing\\save.dat',
          'Router 192.168.1.1 and gateway fe80::1ff:fe23:4567:890a, mac 00:1A:2B:3C:4D:5E, mail me@example.com',
          'Share \\\\NAS\\games\\x',
          'password=hunter2hunter2'
        ],
        ruleBased: { summary: 'See C:\\Users\\FadiRaad\\Desktop', steps: ['Open D:\\Games\\Thing'] }
      }),
      redact
    )
    const all = `${p.system}\n${p.user}`
    for (const secret of ['FadiRaad', 'FADI-DESKTOP', 'D:\\Games', 'C:\\Users', '192.168.1.1', 'fe80', '00:1A:2B', 'me@example.com', 'NAS', 'hunter2']) {
      expect(all).not.toContain(secret)
    }
    expect(p.user).toContain('<ip>')
    expect(p.facts.join('\n')).not.toContain('FadiRaad')
  })

  it('does not treat a version number or an exe name as an address or a path', () => {
    expect(maskExtra('Windows 10.0.26300.1 runs game.exe at 93%')).toBe('Windows 10.0.26300.1 runs game.exe at 93%')
    expect(maskExtra('router 10.0.0.1.')).toContain('<ip>')
    expect(maskExtra('at 10:30:45 it spiked')).toBe('at 10:30:45 it spiked')
  })

  it('treats the subject as untrusted: it masks even when the page forgot to', () => {
    const p = buildCoachPrompt(subject({ facts: ['C:\\Users\\Someone Else\\x.txt'] }), redact)
    expect(p.user).not.toContain('Someone Else')
    expect(p.user).not.toContain('Else')
    const q = buildCoachPrompt(subject({ facts: ['log written to C:\\Users\\Probe User\\AppData\\probe.log by 10.20.30.40'] }), redact)
    expect(q.user).toContain('log written to <path> by <ip>')
  })
})

describe('size bounds', () => {
  it('never builds a question over the limit and keeps the instructions whole', () => {
    const long = 'x'.repeat(MAX_FACT_CHARS)
    const p = buildCoachPrompt(
      subject({ facts: Array.from({ length: 12 }, (_, i) => `${i} ${long}`), ruleBased: { summary: 's'.repeat(400), steps: Array.from({ length: 6 }, () => 'y'.repeat(300)) } }),
      redact
    )
    expect(p.user.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS)
    expect(p.truncated).toBe(true)
    expect(p.system).toContain('EXPLANATION:')
    expect(p.facts.length).toBeGreaterThan(0)
  })

  it('refuses a subject that is too big for the IPC schema', () => {
    expect(coachSubjectSchema.safeParse(subject({ facts: Array.from({ length: 13 }, () => 'a') })).success).toBe(false)
    expect(coachSubjectSchema.safeParse(subject({ facts: ['a'.repeat(MAX_FACT_CHARS + 1)] })).success).toBe(false)
    expect(coachSubjectSchema.safeParse({ ...subject(), extra: 1 }).success).toBe(false)
  })
})

describe('instructions', () => {
  it('say the coach cannot change anything and list only the pages this finding allows', () => {
    const p = buildCoachPrompt(subject({ actions: ['doctor', 'boost'] }), redact)
    expect(p.system).toMatch(/cannot change anything/)
    expect(p.system).toContain('doctor = Open Doctor')
    expect(p.system).not.toContain('network =')
    expect(buildCoachPrompt(subject({ actions: [] }), redact).system).toContain('Do not add any [open: ...] tag.')
  })
})

describe('reading the answer', () => {
  it('keeps an open tag only for an allowed page', () => {
    const r = parseCoachAnswer(
      'EXPLANATION: The helper is off.\nTRY:\n1. Start it. [open: settings]\n2. Reboot [open: delete-everything]\n3. Look at the network [open: network]',
      ['settings'],
      redact
    , en.t)
    expect(r.explanation).toBe('The helper is off.')
    expect(r.steps.map((s) => s.action)).toEqual(['settings', null, null])
    expect(r.steps[1]?.text).toBe('Reboot')
  })

  it('accepts a model that ignores the format, masks its answer and refuses an empty one', () => {
    const r = parseCoachAnswer('It is probably the disk. See C:\\Users\\FadiRaad\\x and 10.1.2.3', [], redact, en.t)
    expect(r.steps).toEqual([])
    expect(r.explanation).toContain('<ip>')
    expect(r.explanation).not.toContain('FadiRaad')
    expect(() => parseCoachAnswer('   ', [], redact, en.t)).toThrow(CoachAnswerError)
  })

  it('caps the steps', () => {
    const many = ['EXPLANATION: x', 'TRY:', ...Array.from({ length: 12 }, (_, i) => `${i + 1}. step ${i}`)].join('\n')
    expect(parseCoachAnswer(many, [], redact, en.t).steps.length).toBe(5)
  })
})

describe('the pages build valid subjects from what they already show', () => {
  const check: DoctorCheck = { id: 'helper', group: 'helper', title: 'Admin helper', status: 'fail', detail: 'It is not running.', todo: 'Start it in Settings.' }
  const incident: LagIncident = {
    id: 'i1',
    at: '2026-01-01T10:00:00.000Z',
    kind: 'frametime',
    value: 180,
    normal: 8,
    seconds: 2,
    verdict: 'dominant',
    headline: 'A long frame while the disk was busy',
    details: ['Disk 98% busy'],
    causes: [{ kind: 'disk', score: 0.9, text: 'The disk was saturated', confidence: 0.8, evidence: ["Disk 'TiWorker' 90% for 6 s"] }],
    suspects: [{ name: 'TiWorker', what: 'disk', share: 90 }],
    suggestion: 'Let Windows Update finish.',
    timeline: { startOffset: -10, frametimeMs: [], fps: [], pingMs: [], cpu: [], gpu: [], disk: [] }
  }
  it('Doctor finding, lag incident and flight-recorder cause', () => {
    expect(coachSubjectSchema.safeParse(doctorFindingSubject(check)).success).toBe(true)
    expect(coachSubjectSchema.safeParse(lagIncidentSubject(incident)).success).toBe(true)
    const c = incident.causes[0]
    if (!c) throw new Error('fixture')
    const s = flightCauseSubject(incident, c)
    expect(coachSubjectSchema.safeParse(s).success).toBe(true)
    expect(s.kind).toBe('flight-cause')
    expect(s.facts.join(' ')).toContain('TiWorker')
  })
  it('boost failure, throttle and bottleneck', () => {
    expect(coachSubjectSchema.safeParse(boostFailureSubject('Game', ['Could not set the GPU priority.'])).success).toBe(true)
    const verdict = {
      kind: 'gpu-bound',
      level: 'high',
      confidence: 0.9,
      secondary: null,
      activeSec: 600,
      inferred: false,
      missing: [],
      evidence: { fpsAvg: 80, frametimeCv: 0.1, gpuAvg: 97, gpuHighSec: 400, maxCoreP95: 50, cpuAvg: 40, ramFreeMinPct: 40, commitMaxPct: 50, diskAvg: 5, diskP95: 10, spikeSec: 0, spikeDiskSec: 0, gpuTempMax: 70, cpuTempMax: null, clockRatioMin: 0.99, pingAvg: null, pingP95: null, capFps: null }
    } as unknown as BottleneckVerdict
    expect(coachSubjectSchema.safeParse(bottleneckSubject(verdict, en.t)).success).toBe(true)
    const sec = { w: 1, play: true, core: { gpuLoad: 99, cpuLoad: 30, gpuTemp: 88, cpuTemp: null, clock: 1000, clockMax: 2000 }, thr: { ...emptyReading(), gpuVendor: 'nvidia' as const } }
    const th = summarizeThrottle(Array.from({ length: 60 }, () => sec), en.t)
    expect(th).not.toBeNull()
    if (th) expect(coachSubjectSchema.safeParse(throttleSubject(th, en.t)).success).toBe(true)
  })
})
