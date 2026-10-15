/**
 * The real `SceneBackend`: one small adapter per kind of step, each calling what the feature
 * already has (its own setter and its own restore). The dependencies are narrow interfaces, so
 * tests pass fakes and app.ts passes the real services.
 *
 * Nothing here writes a registry value, a setting or a file by itself.
 */
// scenes: begin
import { micSettingsSchema, type MicPresetName, type MicSettings } from '../../shared/mic'
import type { GammaPresetId } from '../../shared/schemas'
import { wantedText, type SceneStep, type SceneStepKind } from '../../shared/scenes'
import type { BypassStatus } from '../../shared/types'
import type { SceneBackend } from './engine'

export interface SceneBackendDeps {
  safeMode: boolean
  display: {
    current(): { refreshHz: number }
    supportedHz(): number[]
    /** The game whose refresh rate is applied now (it holds the display), or null. */
    held(): string | null
    /** Returns a sentence when the display was left alone, null when it is at the rate. */
    switchForScene(who: { id: string; name: string }, hz: number): string | null
    restoreNow(): void
  }
  power: {
    list(): Promise<{ guid: string; name: string; active: boolean }[]>
    setActive(guid: string): Promise<void>
  }
  gamma: {
    active(): GammaPresetId
    apply(preset: GammaPresetId): void
  }
  bypass: {
    status(): BypassStatus
    hasProfile(id: string): boolean
    start(profileId: string): Promise<void>
    stop(): Promise<void>
  }
  overlay: {
    visible(): boolean
    set(visible: boolean): void
  }
  mic: {
    settings(): MicSettings
    engineFound(): boolean
    setPreset(name: MicPresetName): Promise<void>
    restoreSettings(saved: MicSettings): Promise<void>
  }
}

function str(token: Record<string, unknown>, key: string): string {
  const v = token[key]
  if (typeof v !== 'string') throw new Error(`The record of how to put this back has no "${key}".`)
  return v
}

function bool(token: Record<string, unknown>, key: string): boolean {
  const v = token[key]
  if (typeof v !== 'boolean') throw new Error(`The record of how to put this back has no "${key}".`)
  return v
}

export function createSceneBackend(d: SceneBackendDeps): SceneBackend {
  return {
    async check(step: SceneStep): Promise<string | null> {
      switch (step.kind) {
        case 'display-refresh': {
          const held = d.display.held()
          if (held !== null) return `${held} already switched the refresh rate; it is put back when that ends.`
          const supported = d.display.supportedHz()
          return supported.includes(step.hz) ? null : `The display does not offer ${step.hz} Hz at its current resolution (it offers ${supported.join(', ') || 'nothing readable'} Hz).`
        }
        case 'power-plan': {
          if (d.safeMode) return 'Safe mode: the admin helper is disabled, so the power plan cannot change.'
          const plans = await d.power.list()
          return plans.some((p) => p.guid === step.guid.toLowerCase()) ? null : 'That power plan is not installed on this PC any more.'
        }
        case 'gamma':
          return null
        case 'bypass': {
          if (d.safeMode) return 'Safe mode: the admin helper is disabled, so the bypass cannot start.'
          if (!d.bypass.hasProfile(step.profileId)) return 'That bypass profile does not exist any more (Bypass page).'
          const b = d.bypass.status()
          if (b.state === 'external') return `winws.exe (PID ${b.externalPids.join(', ')}) was started outside the app and is left alone.`
          if (b.state === 'starting' || b.state === 'stopping') return `The bypass is ${b.state}.`
          return null
        }
        case 'overlay':
          return null
        case 'mic-preset':
          return d.mic.engineFound() ? null : 'The microphone engine was not found (Microphone page).'
      }
    },

    async read(step: SceneStep): Promise<string> {
      switch (step.kind) {
        case 'display-refresh':
          return `${d.display.current().refreshHz} Hz`
        case 'power-plan': {
          const active = (await d.power.list()).find((p) => p.active)
          if (!active) throw new Error('powercfg lists no active power plan.')
          return active.guid === step.guid.toLowerCase() ? wantedText(step) : active.name
        }
        case 'gamma':
          return d.gamma.active()
        case 'bypass': {
          const b = d.bypass.status()
          if (b.state !== 'running') return 'stopped'
          return b.profileId === step.profileId ? wantedText(step) : `running (${b.profileId ?? 'another profile'})`
        }
        case 'overlay':
          return d.overlay.visible() ? 'shown' : 'hidden'
        case 'mic-preset':
          return `preset ${d.mic.settings().preset}`
      }
    },

    async apply(step: SceneStep, who): Promise<Record<string, unknown>> {
      switch (step.kind) {
        case 'display-refresh': {
          const left = d.display.switchForScene({ id: `scene-${who.sceneId}`, name: `the scene "${who.sceneName}"` }, step.hz)
          if (left !== null) throw new Error(left)
          return { hz: step.hz }
        }
        case 'power-plan': {
          const active = (await d.power.list()).find((p) => p.active)
          if (!active) throw new Error('powercfg lists no active power plan.')
          await d.power.setActive(step.guid.toLowerCase())
          return { guid: active.guid }
        }
        case 'gamma': {
          const previous = d.gamma.active()
          d.gamma.apply(step.preset)
          return { previous }
        }
        case 'bypass': {
          const b = d.bypass.status()
          const previous = b.state === 'running' ? b.profileId : null
          if (b.state === 'running') await d.bypass.stop()
          await d.bypass.start(step.profileId)
          return { previous }
        }
        case 'overlay': {
          const previous = d.overlay.visible()
          d.overlay.set(step.visible)
          return { previous }
        }
        case 'mic-preset': {
          const saved = d.mic.settings()
          await d.mic.setPreset(step.preset)
          return { saved }
        }
      }
    },

    async undo(kind: SceneStepKind, token: Record<string, unknown>): Promise<void> {
      switch (kind) {
        case 'display-refresh':
          d.display.restoreNow()
          return
        case 'power-plan':
          await d.power.setActive(str(token, 'guid'))
          return
        case 'gamma': {
          const p = str(token, 'previous')
          if (!['off', 'light', 'strong', 'custom'].includes(p)) throw new Error(`The record has an unknown colour preset "${p}".`)
          d.gamma.apply(p as GammaPresetId)
          return
        }
        case 'bypass': {
          await d.bypass.stop()
          const prev = token['previous']
          if (typeof prev === 'string') await d.bypass.start(prev)
          return
        }
        case 'overlay':
          d.overlay.set(bool(token, 'previous'))
          return
        case 'mic-preset': {
          const saved = micSettingsSchema.safeParse(token['saved'])
          if (!saved.success) throw new Error(`The microphone settings to put back could not be read (${saved.error.issues[0]?.message ?? 'invalid'}).`)
          await d.mic.restoreSettings(saved.data)
          return
        }
      }
    }
  }
}

// scenes: end
