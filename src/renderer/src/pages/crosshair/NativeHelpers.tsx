import { useState, type ReactNode } from 'react'
import { ClipboardCopy, Download, Gamepad2, TriangleAlert } from 'lucide-react'
import { cs2Commands, IN_GAME_EDITOR_GAMES, inGameEditorHints, nativeHelperFor, parseValorantCode, ValorantCodeError } from '../../../../shared/crosshair-native'
import type { CrosshairSpec } from '../../../../shared/schemas'
import { invoke } from '../../api'
import { useI18n } from '../../i18n'
import { nodeMark, withNodes } from '../../overlay-view'
import { useApp } from '../../state'
import { AsyncButton, Badge, Button, Card, Field, Notice, Segmented } from '../../components/ui'
import { CrosshairNote } from '../../components/CrosshairGame'

type Which = 'cs2' | 'valorant' | 'other'

export function Cs2Block({ spec }: { spec: CrosshairSpec }): ReactNode {
  const i18n = useI18n()
  const { t } = i18n
  const { run } = useApp()
  const r = cs2Commands(spec, i18n)
  const copy = (text: string, ok: string): Promise<unknown> => run(t('crosshair.copyAction'), () => invoke('crosshair:copy', text), ok)
  return (
    <div className="stack">
      <div className="row">
        <Badge tone="warn">{t('crosshair.approximate')}</Badge>
        <span className="small muted">{r.exact ? t('crosshair.cs2.exact') : t('crosshair.cs2.inexact')}</span>
      </div>
      <pre className="xh-code" aria-label={t('crosshair.cs2.codeAria')}>
        {r.cfg}
      </pre>
      <div className="row">
        <AsyncButton icon={ClipboardCopy} variant="primary" onRun={() => copy(r.cfg, t('crosshair.cs2.copiedLines'))}>
          {t('crosshair.cs2.copyLines')}
        </AsyncButton>
        <AsyncButton icon={ClipboardCopy} onRun={() => copy(r.consoleLine, t('crosshair.cs2.copiedLine'))}>
          {t('crosshair.cs2.copyLine')}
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
  const i18n = useI18n()
  const { t } = i18n
  const [text, setText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<ReturnType<typeof parseValorantCode> | null>(null)
  return (
    <div className="stack">
      <div className="row">
        <Badge tone="warn">{t('crosshair.val.badge')}</Badge>
      </div>
      <p className="small" style={{ margin: 0 }}>
        {withNodes(t('crosshair.val.intro', { example: nodeMark('example') }), { example: <span className="mono">0;P;c;5;h;0;0l;4;0o;2;...</span> })}
      </p>
      <p className="small muted" style={{ margin: 0 }}>
        {t('crosshair.val.why')}
      </p>
      <Field label={t('crosshair.val.field')} htmlFor="xh-val">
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
        <Notice tone="danger" title={t('crosshair.notAccepted')}>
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
              const r = parseValorantCode(text, i18n)
              setResult(r)
              setError(null)
              onImported(t('crosshair.val.importName'), r.spec)
            } catch (err) {
              setResult(null)
              setError(err instanceof ValorantCodeError ? err.message : String(err))
            }
          }}
        >
          {t('crosshair.importIntoDesigner')}
        </Button>
      </div>
      {result && (
        <div className="stack tight" role="status">
          <Notice tone="warn" title={t('crosshair.val.importedTitle')}>
            {t('crosshair.val.importedBody')}
          </Notice>
          <ul className="xh-notes small muted">
            {result.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
            {result.ignored.map((n) => (
              <li key={n}>{t('crosshair.val.ignoredItem', { item: n })}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

function OtherBlock({ spec }: { spec: CrosshairSpec }): ReactNode {
  const i18n = useI18n()
  const { t } = i18n
  const [id, setId] = useState(IN_GAME_EDITOR_GAMES[0]?.id ?? 'overwatch-2')
  const hints = inGameEditorHints(spec, i18n)
  const name = IN_GAME_EDITOR_GAMES.find((g) => g.id === id)?.name ?? id
  return (
    <div className="stack">
      <div className="row">
        <Badge tone="warn">{t('crosshair.other.badge')}</Badge>
      </div>
      <Field label={t('crosshair.other.game')} htmlFor="xh-other">
        <select id="xh-other" className="input" value={id} onChange={(e) => setId(e.target.value)}>
          {IN_GAME_EDITOR_GAMES.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </select>
      </Field>
      <p className="small" style={{ margin: 0 }}>
        {t('crosshair.other.setIn', { name })}
      </p>
      <dl className="xh-dl">
        {hints.values.map((v) => (
          <div key={v.label} className="xh-dl-row">
            <dt>{v.label}</dt>
            <dd className="mono">{v.value}</dd>
          </div>
        ))}
      </dl>
      <Notice tone="warn" title={t('crosshair.other.notVerified')}>
        {hints.caveat}
      </Notice>
      <CrosshairNote presetId={id} gameName={name} />
    </div>
  )
}

export function NativeHelpers({ spec, onImported }: { spec: CrosshairSpec; onImported: (name: string, spec: CrosshairSpec) => void }): ReactNode {
  const { t } = useI18n()
  const [which, setWhich] = useState<Which>('cs2')
  return (
    <Card title={t('crosshair.native.title')} icon={Gamepad2} className="span-all">
      <div className="stack">
        <p className="small muted" style={{ margin: 0 }}>
          {t('crosshair.native.intro')}
        </p>
        <Segmented<Which>
          label={t('crosshair.other.game')}
          value={which}
          onChange={setWhich}
          options={[
            { value: 'cs2', label: 'Counter-Strike 2' },
            { value: 'valorant', label: 'VALORANT' },
            { value: 'other', label: t('crosshair.other.games') }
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
          <TriangleAlert size={14} aria-hidden="true" style={{ verticalAlign: '-2px' }} /> {t('crosshair.native.rules')}
        </p>
      </div>
    </Card>
  )
}

/** The in-game way for one game, inside its Library page. Nothing for games without their own editor. */
export function GameNativeHelper({ presetId, spec }: { presetId: string; spec: CrosshairSpec }): ReactNode {
  const i18n = useI18n()
  const { t } = i18n
  const { go } = useApp()
  const kind = nativeHelperFor(presetId)
  if (kind === 'none') return null
  if (kind === 'cs2') {
    return (
      <div className="stack">
        <h3 className="xh-h">{t('crosshair.native.consoleTitle')}</h3>
        <Cs2Block spec={spec} />
      </div>
    )
  }
  if (kind === 'valorant') {
    return (
      <div className="stack">
        <h3 className="xh-h">{t('crosshair.native.title')}</h3>
        <p className="small" style={{ margin: 0 }}>
          {t('crosshair.native.valorant')}
        </p>
        <div className="row">
          <Button size="small" onClick={() => go('crosshair')}>
            {t('crosshair.openPage')}
          </Button>
        </div>
      </div>
    )
  }
  const hints = inGameEditorHints(spec, i18n)
  return (
    <div className="stack">
      <h3 className="xh-h">{t('crosshair.native.title')}</h3>
      <div className="row">
        <Badge tone="warn">{t('crosshair.other.badge')}</Badge>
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
