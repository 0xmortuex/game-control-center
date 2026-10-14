import { describe, expect, it } from 'vitest'
import { NtStatusError, STATUS_TIMER_RESOLUTION_NOT_SET } from '../src/main/native/win32'
import { createTimerRequests } from '../src/main/boost2/real-ops'

describe('timer resolution requests', () => {
  it('releases exactly once, with the same request that was made', () => {
    const calls: Array<[number, boolean]> = []
    const t = createTimerRequests((ns, set) => void calls.push([ns, set]))
    t.request(5000)
    t.release()
    t.release()
    expect(calls).toEqual([
      [5000, true],
      [5000, false]
    ])
  })

  it('a release without a request (a crash left the record, this is a new run) does not call Windows', () => {
    const calls: unknown[] = []
    const t = createTimerRequests(() => void calls.push(1))
    t.release()
    expect(calls).toEqual([])
  })

  it('STATUS_TIMER_RESOLUTION_NOT_SET (0xc0000245) on release means already released: success', () => {
    const t = createTimerRequests((_ns, set) => {
      if (!set) throw new NtStatusError('NtSetTimerResolution failed with NTSTATUS 0xc0000245', STATUS_TIMER_RESOLUTION_NOT_SET)
    })
    t.request(5000)
    expect(() => t.release()).not.toThrow()
  })

  it('any other status is raised and the release can be tried again', () => {
    let fail = true
    const t = createTimerRequests((_ns, set) => {
      if (!set && fail) throw new NtStatusError('NtSetTimerResolution failed with NTSTATUS 0xc0000005', 0xc0000005)
    })
    t.request(5000)
    expect(() => t.release()).toThrow(/0xc0000005/)
    fail = false
    expect(() => t.release()).not.toThrow()
  })
})
