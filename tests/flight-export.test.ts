/**
 * Flight recorder export: a masked Markdown file for a support person. Only named, allow-listed
 * fields are read; program names pass a character allow-list; the Doctor's redactor runs on top.
 */
import { describe, expect, it } from 'vitest'
import { createRedactor } from '../src/main/doctor/redact'
import type { LagIncident } from '../src/shared/lag'
import { exportFileName, incidentMarkdown, safeProcessName, safeText, sessionIncidentsMarkdown } from '../src/shared/lag-export'
import { i18nFor } from '../src/shared/i18n'

const I18N_EN = i18nFor('en')

function incident(over: Record<string, unknown> = {}): LagIncident {
  return {
    id: 'l-1',
    at: '2026-10-14T18:10:00.000Z',
    kind: 'frametime',
    value: 168,
    normal: 7,
    seconds: 1,
    verdict: 'dominant',
    headline: 'A frame took 168 ms (usually about 7 ms). The disk was 100% busy; that is the most likely reason.',
    details: ['Also: whole CPU was at 40%.'],
    causes: [
      { kind: 'disk', score: 0.9, confidence: 0.82, text: 'The disk was 100% busy, mostly TiWorker.exe', evidence: ['disk 100% busy', 'disk queue 9.0', "'TiWorker' 95.0 MB/s of disk traffic"] }
    ],
    suspects: [{ name: 'TiWorker', what: 'disk', share: 98 }],
    suggestion: 'Windows Update ran during the game: pause updates while gaming.',
    timeline: { startOffset: -10, frametimeMs: [8, 8, 168], fps: [140, 140, 40], pingMs: [20, null, 20], cpu: [30, 30, 40], gpu: [70, 70, 70], disk: [5, 5, 100] },
    context: { frametimeLongMs: [8.5, 168], longStartOffset: -90, gpuClockPct: [100, 100, 80], perfLimit: [100, 100, 100] },
    ...over
  } as LagIncident
}

const header = { gameName: 'Arc Raiders', startedAt: '2026-10-14T18:00:00.000Z', appVersion: '1.2.3' }

describe('export', () => {
  it('one incident reads as a plain report with the ranked causes, confidence and evidence', () => {
    const md = incidentMarkdown(I18N_EN, incident(), header)
    expect(md).toContain('# Lag incident')
    expect(md).toContain('Long frame at 2026-10-14 18:10:00 UTC')
    expect(md).toContain('1. Disk, 82% sure: The disk was 100% busy, mostly TiWorker.exe')
    expect(md).toContain('     - disk queue 9.0')
    expect(md).toContain('Busiest programs: TiWorker (98% of the disk traffic)')
    expect(md).toContain('GPU clock % of max: 100, 100, 80')
    expect(md).toContain('Read it before you send it.')
  })

  it('a whole session lists every incident; none says so plainly', () => {
    const two = sessionIncidentsMarkdown(I18N_EN, [incident(), incident({ id: 'l-2', kind: 'ping', value: 260, normal: 20 })], header)
    expect(two).toContain('# Lag incidents (2)')
    expect(two).toContain('### Ping spike')
    expect(sessionIncidentsMarkdown(I18N_EN, [], header)).toContain('No lag events were explained for this session.')
  })

  it('reads only the named fields: an extra field on the object is never exported', () => {
    const md = incidentMarkdown(I18N_EN, incident({ secretNote: 'C:\\Users\\Fadi\\Documents\\passwords.txt', rawCommandLine: 'game.exe --token=abc' }), header)
    expect(md).not.toContain('secretNote')
    expect(md).not.toContain('passwords')
    expect(md).not.toContain('--token')
  })

  it('paths, web addresses and odd program names are masked', () => {
    const md = incidentMarkdown(I18N_EN, 
      incident({
        headline: 'See https://example.com/a?token=1 and C:\\Users\\Fadi\\AppData\\Local\\Temp\\evil.exe was busy',
        suspects: [{ name: 'C:\\Users\\Fadi\\bad dir\\runner.exe', what: 'cpu', share: 40 }, { name: 'weird;name|x', what: 'cpu', share: 10 }],
        causes: [{ kind: 'cpu-process', score: 0.6, text: "'C:\\Users\\Fadi\\x\\y.exe' was busy", evidence: ["CPU 'a<b>.exe' 40% for 3 s"] }]
      }),
      header
    )
    expect(md).not.toContain('example.com')
    expect(md).not.toContain('Fadi')
    expect(md).not.toContain('AppData')
    expect(md).toContain('runner.exe')
    expect(md).toContain('<program>')
    expect(md).toContain("'y.exe'")
  })

  it("the Doctor's redactor removes the user name, computer name and e-mail from the finished text", () => {
    const redact = createRedactor({ userName: 'Fadi', homeDir: 'C:\\Users\\Fadi', computerName: 'FADI-DESKTOP' })
    const md = incidentMarkdown(I18N_EN, incident({ headline: 'fadi@example.org on FADI-DESKTOP: A frame took 168 ms. Fadi was here' }), { ...header, gameName: 'Arc Raiders of Fadi' })
    const out = redact(md)
    expect(out).not.toMatch(/Fadi/i)
    expect(out).not.toContain('@example.org')
    expect(out).toContain('<email>')
  })

  it('safeProcessName and safeText hold the allow-list', () => {
    expect(safeProcessName('TiWorker.exe')).toBe('TiWorker.exe')
    expect(safeProcessName('C:\\x\\y\\Game (x64).exe')).toBe('Game (x64).exe')
    expect(safeProcessName('a;b')).toBe('<program>')
    expect(safeText('line one\r\nline two\t!')).toBe('line one line two !')
  })

  it('names the save file from the game and the day, letters digits and dashes only', () => {
    expect(exportFileName('Arc: Raiders / 2?', '2026-10-14T18:10:00.000Z', true)).toBe('lag-incident-Arc-Raiders-2-2026-10-14.md')
    expect(exportFileName('###', '', false)).toBe('lag-incidents-game-session.md')
  })
})
