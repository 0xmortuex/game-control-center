/** The notification centre: persistence in its own versioned file, the 50-notice cap, de-duplication, read and clear. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEDUPE_WINDOW_MS, NotificationsService } from '../src/main/extras/notifications'
import type { NotificationsSnapshot } from '../src/shared/extras'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function make(dir?: string, startAt = 1_000_000) {
  const d = dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-notice-'))
  if (!dir) dirs.push(d)
  let now = startAt
  let n = 0
  const emitted: NotificationsSnapshot[] = []
  const svc = new NotificationsService({ filePath: path.join(d, 'notifications.json'), now: () => now, newId: () => `n-${n++}`, emit: (s) => emitted.push(s) })
  return { svc, dir: d, emitted, advance: (ms: number) => void (now += ms) }
}

describe('recording', () => {
  it('keeps events newest first with an unread count and tells the window', () => {
    const t = make()
    t.svc.add('boost', 'Boost applied for CS2', 'ok')
    t.advance(1000)
    t.svc.add('helper', 'Admin helper reconnected', '')
    const s = t.svc.snapshot()
    expect(s.items.map((i) => i.title)).toEqual(['Admin helper reconnected', 'Boost applied for CS2'])
    expect(s.unread).toBe(2)
    expect(t.emitted).toHaveLength(2)
  })

  it('records the same event once within ten minutes, again after that', () => {
    const t = make()
    t.svc.add('problem', 'Overlay sensors', 'typeperf died')
    t.advance(1000)
    t.svc.add('problem', 'Overlay sensors', 'typeperf died')
    expect(t.svc.snapshot().items).toHaveLength(1)
    t.advance(DEDUPE_WINDOW_MS)
    t.svc.add('problem', 'Overlay sensors', 'typeperf died')
    expect(t.svc.snapshot().items).toHaveLength(2)
  })

  it('keeps only the newest 50', () => {
    const t = make()
    for (let i = 0; i < 60; i++) {
      t.advance(1)
      t.svc.add('info', `Event ${i}`, '')
    }
    const items = t.svc.snapshot().items
    expect(items).toHaveLength(50)
    expect(items[0]?.title).toBe('Event 59')
    expect(items[49]?.title).toBe('Event 10')
  })
})

describe('read and clear', () => {
  it('marks one or all as read and clears', () => {
    const t = make()
    t.svc.add('info', 'A', '')
    t.advance(1)
    t.svc.add('info', 'B', '')
    const first = t.svc.snapshot().items[1]?.id as string
    expect(t.svc.markRead(first).unread).toBe(1)
    expect(t.svc.markRead(null).unread).toBe(0)
    expect(t.svc.clear().items).toEqual([])
  })
})

describe('persistence', () => {
  it('survives a restart with its version and read state', () => {
    const a = make()
    a.svc.add('cleaner', 'Cleaning finished', '12 files removed')
    a.svc.markRead(null)
    const b = make(a.dir)
    const s = b.svc.snapshot()
    expect(s.items[0]).toMatchObject({ kind: 'cleaner', title: 'Cleaning finished', read: true })
    expect(JSON.parse(fs.readFileSync(path.join(a.dir, 'notifications.json'), 'utf8')).version).toBe(1)
  })

  it('a broken file is not overwritten; adding says why; reset moves it aside', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-notice-'))
    dirs.push(dir)
    fs.writeFileSync(path.join(dir, 'notifications.json'), '{ not json', 'utf8')
    const t = make(dir)
    expect(t.svc.snapshot().loadError).toMatch(/not valid JSON/)
    expect(t.svc.add('info', 'X', '')).toMatch(/not valid JSON/)
    expect(fs.readFileSync(path.join(dir, 'notifications.json'), 'utf8')).toBe('{ not json')
    t.svc.resetBroken()
    expect(t.svc.snapshot().loadError).toBeNull()
    expect(fs.readdirSync(dir).some((f) => f.includes('.broken-'))).toBe(true)
  })

  it('a file from a newer app is refused, not rewritten', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gcc-notice-'))
    dirs.push(dir)
    fs.writeFileSync(path.join(dir, 'notifications.json'), JSON.stringify({ version: 9, items: [] }), 'utf8')
    expect(make(dir).svc.snapshot().loadError).toMatch(/newer version/)
  })
})
