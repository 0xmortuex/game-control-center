/**
 * A game Windows reports as full-screen Direct3D (SHQueryUserNotificationState 3): the overlay
 * keeper says so as a hint, does not re-assert the window every tick, and resumes when it ends.
 */
import { describe, expect, it } from 'vitest'
import { exclusiveFullscreenNotice, OverlayKeeper, type KeeperDeps, type KeeperDisplay, type KeeperWindow } from '../src/main/overlay/overlay-keeper'

class Win implements KeeperWindow {
  ops: string[] = []
  isDestroyed(): boolean {
    return false
  }
  isVisible(): boolean {
    return true
  }
  getBounds(): { x: number; y: number; width: number; height: number } {
    return { x: 1600, y: 16, width: 250, height: 90 }
  }
  setPosition(x: number, y: number): void {
    this.ops.push(`pos ${x},${y}`)
  }
  setAlwaysOnTop(flag: boolean, level: 'screen-saver'): void {
    this.ops.push(`top ${flag} ${level}`)
  }
  moveTop(): void {
    this.ops.push('moveTop')
  }
  showInactive(): void {
    this.ops.push('showInactive')
  }
}

function make(over: Partial<KeeperDeps> = {}) {
  const win = new Win()
  const logs: string[] = []
  const problems: string[] = []
  const d1: KeeperDisplay = { label: 'Display 1', workArea: { x: 0, y: 0, width: 1920, height: 1040 } }
  const k = new OverlayKeeper({
    window: () => win,
    wanted: () => true,
    scheduler: { setInterval: () => 1, clearInterval: () => undefined },
    foreground: () => ({ pid: 7420, rect: { left: 0, top: 0, right: 1920, bottom: 1080 } }),
    isGameProcess: (pid) => pid === 7420,
    displayFor: () => d1,
    displays: () => [d1],
    place: () => ({ x: 1600, y: 16 }),
    ownPid: 100,
    now: () => 10_000,
    log: (l) => logs.push(l),
    problem: (m) => problems.push(m),
    programName: () => 'cs2.exe',
    ...over
  })
  return { k, win, logs, problems }
}

describe('exclusive fullscreen hint', () => {
  it('names the game, the fix, and the CS2 menu path only for cs2.exe', () => {
    expect(exclusiveFullscreenNotice('Game.exe')).toMatch(/cannot be drawn over a game in exclusive fullscreen\. In Game\.exe, set Display Mode to Fullscreen Windowed \(borderless\)\./)
    expect(exclusiveFullscreenNotice('Game.exe')).not.toMatch(/Settings > Video/)
    expect(exclusiveFullscreenNotice('cs2.exe')).toMatch(/Settings > Video > Display Mode > Fullscreen Windowed/)
    expect(exclusiveFullscreenNotice('Game.exe')).toMatch(/^Windows reports Game\.exe as a full-screen Direct3D program/)
  })

  it('does not raise or show the window while the state is 3, says so once, and puts the notice in the state', () => {
    const t = make({ notificationState: () => 3 })
    t.k.nudge('a')
    t.k.nudge('b')
    t.k.nudge('c')
    expect(t.win.ops).not.toContain('moveTop')
    expect(t.win.ops).not.toContain('showInactive')
    expect(t.win.ops.some((o) => o.startsWith('top'))).toBe(false)
    expect(t.logs.filter((l) => /full-screen Direct3D program/.test(l))).toHaveLength(1)
    const s = t.k.state()
    expect(s.exclusiveNotice).toMatch(/In cs2\.exe, set Display Mode to Fullscreen Windowed/)
    expect(s.exclusiveNotice).toMatch(/Counter-Strike 2: Settings > Video > Display Mode > Fullscreen Windowed/)
    expect(s.reasserts).toBe(0)
  })

  it('resumes raising when the state is no longer 3 or another program is in front', () => {
    let state = 3
    let fg = 7420
    const t = make({
      notificationState: () => state,
      foreground: () => ({ pid: fg, rect: { left: 0, top: 0, right: 1920, bottom: 1080 } })
    })
    t.k.nudge('a')
    expect(t.win.ops).not.toContain('moveTop')
    state = 2
    t.k.nudge('b')
    expect(t.win.ops).toContain('moveTop')
    expect(t.k.state().exclusiveNotice).toBeUndefined()
    expect(t.logs.some((l) => /no longer reported as full-screen/.test(l))).toBe(true)
    state = 3
    t.k.nudge('c')
    t.win.ops.length = 0
    fg = 999 // the browser: not a game
    t.k.nudge('d')
    expect(t.win.ops).toContain('moveTop')
  })

  it('without the check nothing changes, and a failing read is reported once and the overlay is still raised', () => {
    const plain = make()
    plain.k.nudge('a')
    expect(plain.win.ops).toContain('moveTop')
    const failing = make({
      notificationState: () => {
        throw new Error('SHQueryUserNotificationState failed (HRESULT 0x80004005)')
      }
    })
    failing.k.nudge('a')
    failing.k.nudge('b')
    expect(failing.problems).toHaveLength(1)
    expect(failing.win.ops.filter((o) => o === 'moveTop')).toHaveLength(2)
  })
})
