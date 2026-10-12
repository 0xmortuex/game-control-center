import { useState, type ReactNode } from 'react'
import { ClipboardCopy, Download, Gamepad2, TriangleAlert } from 'lucide-react'
import { cs2Commands, IN_GAME_EDITOR_GAMES, inGameEditorHints, nativeHelperFor, parseValorantCode, ValorantCodeError } from '../../../../shared/crosshair-native'
import type { CrosshairSpec } from '../../../../shared/schemas'
import { invoke } from '../../api'
import { useApp } from '../../state'
import { AsyncButton, Badge, Button, Card, Field, Notice, Segmented } from '../../components/ui'
import { CrosshairNote } from '../../components/CrosshairGame'

type Which = 'cs2' | 'valorant' | 'other'

export function Cs2Block({ spec }: { spec: CrosshairSpec }): ReactNode {
  const { run } = useApp()
  const r = cs2Commands(spec)
  const copy = (text: string, ok: string): Promise<unknown> => run('Copy', () => invoke('crosshair:copy', text), ok)
  return (
    <div className="stack">
      <div className="row">
        <Badge tone="warn">Approximate</Badge>
        <span className="small muted">{r.exact ? 'Every command maps to the design; the sizes are converted by an assumed scale.' : 'Parts of this design have no Counter-Strike 2 equivalent; see the notes.'}</span>
      </div>
      <pre className="xh-code" aria-label="Counter-Strike 2 crosshair commands">
        {r.cfg}
      </pre>
      <div className="row">
        <AsyncButton icon={ClipboardCopy} variant="primary" onRun={() => copy(r.cfg, 'Commands copied, one per line (for autoexec.cfg).')}>
          Copy the commands (one per line)
        </AsyncButton>
        <AsyncButton icon={ClipboardCopy} onRun={() => copy(r.consoleLine, 'Copied as one line. Paste it into the game console.')}>
          Copy as one line for the console
        </AsyncButton>
      </div>
      <ul className="xh-notes small muted">
        {r.notes.map((n) => (
          <li key={n}>{n}</li>
        ))}
      </ul>
    </div>
  )
}

function ValorantBlock({ onImported }: { onImported: (name: string, spec: CrosshairSpec) => void }): ReactNode {
  const [text, setText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<ReturnType<typeof parseValorantCode> | null>(null)
  return (
    <div className="stack">
      <div className="row">
        <Badge tone="warn">Approximate, import only</Badge>
      </div>
      <p className="small" style={{ margin: 0 }}>
        Paste a VALORANT crosshair profile code (it looks like <span className="mono">0;P;c;5;h;0;0l;4;0o;2;...</span>). It is read into a design here. The result is an approximation of the
        in-game crosshair, not a copy, and nothing is written back to the game.
      </p>
      <p className="small muted" style={{ margin: 0 }}>
        Why import only: Riot does not publish the code format, and without the game running a code made here cannot be checked, so none is offered.
      </p>
      <Field label="VALORANT profile code" htmlFor="xh-val">
        <textarea
          id="xh-val"
          className="input mono"
          rows={2}
          spellCheck={false}
          value={text}
          aria-invalid={error ? true : undefined}
          onChange={(e) => {
            setText(e.target.value)
            setError(null)
            setResult(null)
          }}
        />
      </Field>
      {error && (
        <Notice tone="danger" title="That code was not accepted">
          {error}
        </Notice>
      )}
      <div className="row">
        <Button
          variant="primary"
          icon={Download}
          disabled={text.trim() === ''}
          onClick={() => {
            try {
              const r = parseValorantCode(text)
              setResult(r)
              setError(null)
              onImported('VALORANT import (approximate)', r.spec)
            } catch (err) {
              setResult(null)
              setError(err instanceof ValorantCodeError ? err.message : String(err))
            }
          }}
        >
          Import into the designer
        </Button>
      </div>
      {result && (
        <div className="stack tight" role="status">
          <Notice tone="warn" title="Imported as an approximation">
            Check the preview against the game. These parts were not carried over or were assumed:
          </Notice>
          <ul className="xh-notes small muted">
            {result.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
            {result.ignored.map((n) => (
              <li key={n}>Ignored: {n}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

function OtherBlock({ spec }: { spec: CrosshairSpec }): ReactNode {
  const [id, setId] = useState(IN_GAME_EDITOR_GAMES[0]?.id ?? 'overwatch-2')
  const hints = inGameEditorHints(spec)
  const name = IN_GAME_EDITOR_GAMES.find((g) => g.id === id)?.name ?? id
  return (
    <div className="stack">
      <div className="row">
        <Badge tone="warn">Unverified setting names</Badge>
      </div>
      <Field label="Game" htmlFor="xh-other">
        <select id="xh-other" className="input" value={id} onChange={(e) => setId(e.target.value)}>
          {IN_GAME_EDITOR_GAMES.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </select>
      </Field>
      <p className="small" style={{ margin: 0 }}>
        Set this in {name}'s own settings (look for a crosshair or reticle section). These are the numbers of the design that is open in the designer:
      </p>
      <dl className="xh-dl">
        {hints.values.map((v) => (
          <div key={v.label} className="xh-dl-row">
            <dt>{v.label}</dt>
            <dd className="mono">{v.value}</dd>
          </div>
        ))}
      </dl>
      <Notice tone="warn" title="Not verified">
        {hints.caveat}
      </Notice>
      <CrosshairNote presetId={id} gameName={name} />
    </div>
  )
}

export function NativeHelpers({ spec, onImported }: { spec: CrosshairSpec; onImported: (name: string, spec: CrosshairSpec) => void }): ReactNode {
  const [which, setWhich] = useState<Which>('cs2')
  return (
    <Card title="In the game itself" icon={Gamepad2} className="span-all">
      <div className="stack">
        <p className="small muted" style={{ margin: 0 }}>
          The no-overlay way: some games have their own crosshair settings. Nothing here runs against the game; you type or paste it yourself.
        </p>
        <Segmented<Which>
          label="Game"
          value={which}
          onChange={setWhich}
          options={[
            { value: 'cs2', label: 'Counter-Strike 2' },
            { value: 'valorant', label: 'VALORANT' },
            { value: 'other', label: 'Other games' }
          ]}
        />
        {which === 'cs2' && (
          <>
            <Cs2Block spec={spec} />
            <CrosshairNote presetId="counter-strike-2" gameName="Counter-Strike 2" />
          </>
        )}
        {which === 'valorant' && (
          <>
            <ValorantBlock onImported={onImported} />
            <CrosshairNote presetId="valorant" gameName="VALORANT" />
          </>
        )}
        {which === 'other' && <OtherBlock spec={spec} />}
        <p className="small muted" style={{ margin: 0 }}>
          <TriangleAlert size={14} aria-hidden="true" style={{ verticalAlign: '-2px' }} /> Some games and tournaments have rules about crosshairs, including their own in-game ones. Check them.
        </p>
      </div>
    </Card>
  )
}

/** The in-game way for one game, inside its Library page. Nothing for games without their own editor. */
export function GameNativeHelper({ presetId, spec }: { presetId: string; spec: CrosshairSpec }): ReactNode {
  const { go } = useApp()
  const kind = nativeHelperFor(presetId)
  if (kind === 'none') return null
  if (kind === 'cs2') {
    return (
      <div className="stack">
        <h3 className="xh-h">In the game itself: console commands</h3>
        <Cs2Block spec={spec} />
      </div>
    )
  }
  if (kind === 'valorant') {
    return (
      <div className="stack">
        <h3 className="xh-h">In the game itself</h3>
        <p className="small" style={{ margin: 0 }}>
          VALORANT keeps its crosshair in its own settings. A VALORANT profile code can be imported into the designer as an approximation.
        </p>
        <div className="row">
          <Button size="small" onClick={() => go('crosshair')}>
            Open the Crosshair page
          </Button>
        </div>
      </div>
    )
  }
  const hints = inGameEditorHints(spec)
  return (
    <div className="stack">
      <h3 className="xh-h">In the game itself</h3>
      <div className="row">
        <Badge tone="warn">Unverified setting names</Badge>
      </div>
      <dl className="xh-dl">
        {hints.values.map((v) => (
          <div key={v.label} className="xh-dl-row">
            <dt>{v.label}</dt>
            <dd className="mono">{v.value}</dd>
          </div>
        ))}
      </dl>
      <p className="small muted" style={{ margin: 0 }}>
        {hints.caveat}
      </p>
    </div>
  )
}
