import { useEffect, useState, type ReactNode } from 'react'
import { Eye, EyeOff, Gamepad2, Info, TriangleAlert } from 'lucide-react'
import { DEFAULT_CROSSHAIR_SPEC, findCrosshair } from '../../../shared/crosshair-presets'
import { CROSSHAIR_RULES_NOTE, EXCLUSIVE_FULLSCREEN_NOTE } from '../../../shared/crosshair-native'
import type { CrosshairSpec } from '../../../shared/schemas'
import { invoke } from '../api'
import { useApp } from '../state'
import { slug } from '../format'
import { AsyncButton, Badge, Button, Card, Notice, PageHead } from '../components/ui'
import { CrosshairGameChoice } from '../components/CrosshairGame'
import { Designer } from './crosshair/Designer'
import { PresetLibrary } from './crosshair/PresetLibrary'
import { NativeHelpers } from './crosshair/NativeHelpers'
import { CrosshairSettings } from './crosshair/CrosshairSettings'

interface DesignerState {
  spec: CrosshairSpec
  name: string
  /** Id of the saved crosshair being edited; null = a new design. */
  editingId: string | null
}

// The design survives moving to another page and back (the page is rebuilt each time).
let remembered: DesignerState = { spec: DEFAULT_CROSSHAIR_SPEC, name: 'My crosshair', editingId: null }

export function CrosshairPage(): ReactNode {
  const { data, status, run } = useApp()
  const [state, setState] = useState<DesignerState>(remembered)
  const [loadedNote, setLoadedNote] = useState<string | null>(null)
  useEffect(() => {
    remembered = state
  }, [state])

  const editing = state.editingId ? (data.crosshairs.find((c) => c.id === state.editingId) ?? null) : null
  const dirty = editing ? JSON.stringify(editing.spec) !== JSON.stringify(state.spec) : false
  const xh = status.crosshair
  const previewing = xh.visible && xh.source === 'preview'

  // While the designer's design is on the screen, keep it in step with the edits.
  useEffect(() => {
    if (!previewing) return
    const t = setTimeout(() => void run('Update the crosshair on screen', () => invoke('crosshair:preview', state.spec)), 150)
    return () => clearTimeout(t)
  }, [previewing, state.spec, run])

  const newId = (name: string): string => {
    const base = `user-${slug(name)}`.slice(0, 52)
    for (let i = 0; i < 50; i++) {
      const id = `${base}-${Math.random().toString(36).slice(2, 6)}`
      if (!data.crosshairs.some((c) => c.id === id)) return id
    }
    throw new Error('Could not find a free id for the crosshair; try again.')
  }

  const saveNew = async (): Promise<void> => {
    const name = state.name.trim()
    const id = newId(name)
    const r = await run('Save the crosshair', () => invoke('crosshair:save', { id, name, spec: state.spec }), `"${name}" saved to your crosshairs.`)
    if (r) setState({ ...state, editingId: id, name })
  }
  const saveChanges = async (): Promise<void> => {
    if (!editing) return
    const name = state.name.trim()
    await run('Save the crosshair', () => invoke('crosshair:save', { id: editing.id, name, spec: state.spec }), `"${name}" saved.`)
  }

  const showText = xh.visible
    ? `Showing "${xh.presetName ?? ''}"${xh.gameName ? ` for ${xh.gameName}` : ''} on ${xh.displayLabel ?? 'a display'}${xh.displayHow === 'game-window' ? ' (where the game window is)' : xh.displayHow === 'primary' ? ' (the main display)' : ''}.`
    : 'The crosshair is hidden.'

  return (
    <div className="page">
      <PageHead
        title="Crosshair"
        sub="Design a crosshair, keep a library of them, and give a game its own. It is drawn by a separate click-through window over the game. Nothing is injected into any game."
        actions={
          <AsyncButton variant={xh.visible && xh.source !== 'preview' ? 'default' : 'primary'} icon={xh.visible ? EyeOff : Eye} onRun={() => run('Crosshair', () => invoke(xh.visible ? 'crosshair:hide' : 'crosshair:toggle'))}>
            {xh.visible ? 'Hide the crosshair' : 'Show the default crosshair'}
          </AsyncButton>
        }
      />

      <div className="grid cols-2">
        <Card title="State and limits" icon={Info} className="span-all">
          <div className="stack">
            <div className="row">
              <Badge tone={xh.visible ? 'ok' : 'default'} live={xh.visible}>
                {xh.visible ? 'Showing' : 'Hidden'}
              </Badge>
              <span role="status">{showText}</span>
            </div>
            {xh.error && (
              <Notice tone="danger" title="The crosshair has a problem">
                {xh.error}
              </Notice>
            )}
            {loadedNote && (
              <div className="notice ok" role="status">
                <Info size={18} aria-hidden="true" />
                <div className="notice-body">
                  {loadedNote}
                  <div className="row" style={{ marginTop: 6 }}>
                    <Button size="small" variant="ghost" onClick={() => setLoadedNote(null)}>
                      Dismiss
                    </Button>
                  </div>
                </div>
              </div>
            )}
            <Notice tone="warn" title="Works over borderless and windowed-fullscreen games">
              {EXCLUSIVE_FULLSCREEN_NOTE}
            </Notice>
            <p className="small muted" style={{ margin: 0 }}>
              <TriangleAlert size={14} aria-hidden="true" style={{ verticalAlign: '-2px' }} /> {CROSSHAIR_RULES_NOTE}
            </p>
          </div>
        </Card>

        <Designer
          spec={state.spec}
          onSpec={(spec) => setState({ ...state, spec })}
          name={state.name}
          onName={(name) => setState({ ...state, name })}
          editingName={editing?.name ?? null}
          dirty={dirty}
          previewOnScreen={previewing}
          onSave={() => void saveChanges()}
          onSaveNew={() => void saveNew()}
          onShow={() => void run('Show the crosshair', () => invoke('crosshair:preview', state.spec))}
          onHide={() => void run('Hide the crosshair', () => invoke('crosshair:hide'))}
        />

        <PresetLibrary
          current={{ name: state.name, spec: state.spec }}
          newId={newId}
          onEdit={(e) => {
            setState(e.stock ? { spec: e.spec, name: e.name.slice(0, 40), editingId: null } : { spec: e.spec, name: e.name, editingId: e.id })
            setLoadedNote(e.stock ? `"${e.name}" is loaded in the designer as a new design. Save it to keep your own copy.` : `"${e.name}" is open in the designer.`)
            document.getElementById('xh-style')?.scrollIntoView({ block: 'center' })
          }}
          onImported={(name, spec) => {
            setState({ spec, name: name.slice(0, 40), editingId: null })
            setLoadedNote(`Loaded "${name}" in the designer as a new design. Look at the preview, then "Save as a new crosshair" to keep it.`)
            document.getElementById('xh-style')?.scrollIntoView({ block: 'center' })
          }}
        />

        <NativeHelpers
          spec={state.spec}
          onImported={(name, spec) => {
            setState({ spec, name: name.slice(0, 40), editingId: null })
            setLoadedNote(`Loaded "${name}" in the designer as a new design. It is an approximation: compare it with the game, then save it.`)
          }}
        />

        <Card title="Crosshair for each game" icon={Gamepad2} className="span-all">
          {data.games.length === 0 ? (
            <p className="muted" style={{ margin: 0 }}>
              No games yet. Add one on the Games page or from the Library, then choose its crosshair here.
            </p>
          ) : (
            <div className="stack">
              <p className="small muted" style={{ margin: 0 }}>
                "Show when this game runs" is off until you turn it on for a game. A game whose program name is shared or generic never gets anything applied automatically.
              </p>
              {data.games.map((g) => {
                const c = g.crosshair ? findCrosshair(data.crosshairs, g.crosshair.presetId) : null
                return (
                  <details key={g.id} className="xh-gamerow">
                    <summary>
                      <span className="xh-gamerow-name">{g.name}</span>
                      <span className="small muted">
                        {g.crosshair ? `${c?.name ?? '(deleted crosshair)'}, ${g.crosshair.show ? 'shows when it runs' : 'does not show by itself'}` : 'no crosshair'}
                      </span>
                    </summary>
                    <CrosshairGameChoice game={g} />
                  </details>
                )
              })}
            </div>
          )}
        </Card>

        <CrosshairSettings />
      </div>
    </div>
  )
}

