import { describe, expect, it } from 'vitest'
import { createDefaultSoundsFile } from '../src/shared/sounds'
import { findCableDevice, isCableLabel, planOutputs, resolveOutput, type OutputDevice } from '../src/shared/sound-devices'
import { i18nFor } from '../src/shared/i18n'

const en = i18nFor('en')

const devices: OutputDevice[] = [
  { deviceId: 'default', label: 'Default - Speakers (Realtek Audio)' },
  { deviceId: 'communications', label: 'Communications - Speakers (Realtek Audio)' },
  { deviceId: 'id-speakers', label: 'Speakers (Realtek Audio)' },
  { deviceId: 'id-headset', label: 'Headset (HyperX Cloud)' },
  { deviceId: 'id-cable', label: 'CABLE Input (VB-Audio Virtual Cable)' },
  { deviceId: 'id-cable-a', label: 'CABLE-A Input (VB-Audio Cable A)' }
]

describe('virtual cable detection', () => {
  it('recognises the cable by its labels, not the capture side', () => {
    expect(isCableLabel('CABLE Input (VB-Audio Virtual Cable)')).toBe(true)
    expect(isCableLabel('VB-Audio Virtual Cable')).toBe(true)
    expect(isCableLabel('cable input (vb-audio virtual cable)')).toBe(true)
    expect(isCableLabel('CABLE Output (VB-Audio Virtual Cable)')).toBe(false)
    expect(isCableLabel('Speakers (Realtek Audio)')).toBe(false)
  })

  it('picks CABLE Input first, then another VB-Audio device', () => {
    expect(findCableDevice(devices)?.deviceId).toBe('id-cable')
    expect(findCableDevice(devices.filter((d) => d.deviceId !== 'id-cable'))).toBeNull()
  })
})

describe('resolving one output', () => {
  it('cable: finds the saved device by id, then by label when the id changed', () => {
    const byId = resolveOutput('cable', { deviceId: 'id-cable-a', deviceLabel: null }, devices, en.t)
    expect(byId).toMatchObject({ ok: true, sinkId: 'id-cable-a', how: 'saved-id' })
    const byLabel = resolveOutput('cable', { deviceId: 'old-id', deviceLabel: 'CABLE Input (VB-Audio Virtual Cable)' }, devices, en.t)
    expect(byLabel).toMatchObject({ ok: true, sinkId: 'id-cable', how: 'saved-label' })
  })

  it('cable: automatic pick when nothing is saved, and a clear problem when there is no cable', () => {
    expect(resolveOutput('cable', { deviceId: null, deviceLabel: null }, devices, en.t)).toMatchObject({ ok: true, sinkId: 'id-cable', how: 'auto-cable' })
    const none = resolveOutput('cable', { deviceId: null, deviceLabel: null }, devices.filter((d) => !d.label.includes('CABLE')), en.t)
    expect(none.ok).toBe(false)
    if (!none.ok) expect(none.problem).toMatch(/No virtual cable found/)
  })

  it('cable: a saved device that is unplugged is a problem naming it, never a silent switch', () => {
    const r = resolveOutput('cable', { deviceId: 'gone', deviceLabel: 'CABLE-B Input' }, devices, en.t)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problem).toMatch(/CABLE-B Input/)
  })

  it('headphones: system default when nothing is saved', () => {
    expect(resolveOutput('headphones', { deviceId: null, deviceLabel: null }, devices, en.t)).toMatchObject({ ok: true, sinkId: '', how: 'system-default' })
  })

  it('headphones: refuses the virtual cable, because you would hear nothing', () => {
    const r = resolveOutput('headphones', { deviceId: 'id-cable', deviceLabel: null }, devices, en.t)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.problem).toMatch(/virtual cable/)
  })

  it('headphones: refuses the system default when the system default is the cable', () => {
    const cableDefault = [{ deviceId: 'default', label: 'Default - CABLE Input (VB-Audio Virtual Cable)' }, ...devices.slice(1)]
    const r = resolveOutput('headphones', { deviceId: null, deviceLabel: null }, cableDefault, en.t)
    expect(r.ok).toBe(false)
  })
})

describe('planning both outputs', () => {
  it('plays on both outputs with master x output x sound gain', () => {
    const s = createDefaultSoundsFile().settings
    s.masterVolume = 0.5
    s.cable.volume = 1
    s.headphones.volume = 0.4
    s.headphones.deviceId = 'id-headset'
    const plan = planOutputs(s, devices, 0.8, en.t)
    expect(plan.problems).toEqual([])
    expect(plan.targets).toEqual([
      { role: 'cable', sinkId: 'id-cable', label: 'CABLE Input (VB-Audio Virtual Cable)', gain: 0.5 * 1 * 0.8 },
      { role: 'headphones', sinkId: 'id-headset', label: 'Headset (HyperX Cloud)', gain: 0.5 * 0.4 * 0.8 }
    ])
  })

  it('an output turned off is skipped without a problem', () => {
    const s = createDefaultSoundsFile().settings
    s.cable.enabled = false
    const plan = planOutputs(s, devices, 1, en.t)
    expect(plan.targets.map((t) => t.role)).toEqual(['headphones'])
    expect(plan.problems).toEqual([])
  })

  it('one broken output is a warning while the other still plays', () => {
    const s = createDefaultSoundsFile().settings
    const plan = planOutputs(s, devices.filter((d) => !d.label.includes('CABLE')), 1, en.t)
    expect(plan.targets.map((t) => t.role)).toEqual(['headphones'])
    expect(plan.problems).toHaveLength(1)
  })

  it('both outputs off is a problem the caller must raise', () => {
    const s = createDefaultSoundsFile().settings
    s.cable.enabled = false
    s.headphones.enabled = false
    const plan = planOutputs(s, devices, 1, en.t)
    expect(plan.targets).toEqual([])
    expect(plan.problems[0]).toMatch(/both outputs are off/i)
  })

  it('never plays the same device twice', () => {
    const s = createDefaultSoundsFile().settings
    s.cable.deviceId = 'id-speakers'
    s.headphones.deviceId = 'id-speakers'
    const plan = planOutputs(s, devices, 1, en.t)
    expect(plan.targets).toHaveLength(1)
    expect(plan.problems.join(' ')).toMatch(/same device/)
  })
})
