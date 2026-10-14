/**
 * A promise nobody waits for must not take the app down or vanish: the reporter turns an unhandled
 * rejection into the same "something went wrong in the background" line the dashboard already shows.
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import { describeRejection, installUnhandledRejectionReporter } from '../src/main/unhandled'

describe('unhandled rejection reporter', () => {
  it('reports the message of an Error', () => {
    const proc = new EventEmitter()
    const seen: string[] = []
    installUnhandledRejectionReporter(proc, (m) => seen.push(m))
    proc.emit('unhandledRejection', new Error('the helper pipe closed'), Promise.resolve())
    expect(seen).toEqual(['A background task failed and nobody was waiting for it: the helper pipe closed'])
  })

  it('reports non-Error reasons too', () => {
    expect(describeRejection('plain text')).toBe('plain text')
    expect(describeRejection({ code: 7 })).toBe('{"code":7}')
    expect(describeRejection(undefined)).toBe('no reason was given')
    const cyclic: Record<string, unknown> = {}
    cyclic['me'] = cyclic
    expect(describeRejection(cyclic)).toMatch(/object/)
  })

  it('a reporter that throws itself does not raise out of the event', () => {
    const proc = new EventEmitter()
    installUnhandledRejectionReporter(proc, () => {
      throw new Error('dashboard is gone')
    })
    expect(() => proc.emit('unhandledRejection', new Error('x'), Promise.resolve())).not.toThrow()
  })

  it('reports the same reason once per second at most (a loop of failures does not flood)', () => {
    const proc = new EventEmitter()
    const seen: string[] = []
    let now = 1000
    installUnhandledRejectionReporter(proc, (m) => seen.push(m), () => now)
    for (let i = 0; i < 5; i++) proc.emit('unhandledRejection', new Error('same'), Promise.resolve())
    expect(seen).toHaveLength(1)
    now += 1500
    proc.emit('unhandledRejection', new Error('same'), Promise.resolve())
    expect(seen).toHaveLength(2)
  })
})
