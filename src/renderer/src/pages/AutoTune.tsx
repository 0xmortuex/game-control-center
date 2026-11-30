/**
 * The Auto-tune card of the Boost page: the per-game switch, what is being learned, what was kept
 * and dropped (always with sample sizes), the plain log and the buttons. Every number comes from the
 * main process; this file only shows it. A percentage is never shown without the number of sessions
 * and blocks behind it (see effectLabel in src/shared/autotune.ts).
 */
import { useState, type ReactNode } from 'react'
import { Check, FlaskConical, Hourglass, Minus, RotateCcw, X } from 'lucide-react'
import type { TuneGamePatch, TuneRow, TuneSnapshot } from '../../../shared/autotune'
import { invoke } from '../api'
import { useApp } from '../state'
import { useI18n } from '../i18n'
import type { Formatter } from '../../../shared/i18n'
import { AsyncButton, Badge, Button, Card, Modal, Notice, Segmented, SwitchRow } from '../components/ui'
import { useSnapshot } from './Boost2'

// The labels are the catalog keys tune.card.state.<state>.
const STATE_TONE: Record<TuneRow['state'], 'ok' | 'warn' | 'danger' | 'default' | 'accent'> = {
  keeping: 'ok',
  dropped: 'default',
  testing: 'accent',
  inconclusive: 'warn',
  unavailable: 'default'
}

function StateIcon({ state }: { state: TuneRow['state'] }): ReactNode {
  const Icon = state === 'keeping' ? Check : state === 'dropped' ? X : state === 'testing' ? Hourglass : Minus
  return <Icon size={14} aria-hidden="true" />
}

function fmtWhen(iso: string, fmt: Formatter): string {
  const at = Date.parse(iso)
  return Number.isNaN(at) ? iso : fmt.date(at, { year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' })
}

export function AutoTuneCard({ gameId, gameName }: { gameId: string; gameName: string }): ReactNode {
  const { run } = useApp()
  const { t, fmt } = useI18n()
  const { value, error, reload, set } = useSnapshot<TuneSnapshot>(() => invoke('tune:state', gameId), 3000, gameId)
  const [confirmReset, setConfirmReset] = useState(false)
  const [showAllLog, setShowAllLog] = useState(false)

  if (error && !value) return <Notice tone="danger" title={t('tune.card.readError')}>{error}</Notice>
  if (!value || value.gameId !== gameId) return <p className="muted">{t('tune.card.reading')}</p>
  const s = value
  const save = async (patch: TuneGamePatch): Promise<void> => {
    const r = await run(t('tune.card.save'), () => invoke('tune:setGame', gameId, patch))
    if (r) set(r)
  }
  const log = [...s.log].reverse()
  const shownLog = showAllLog ? log : log.slice(0, 8)
  const cur = s.current
  const canApply = s.kept.length > 0

  return (
    <Card title={t('tune.card.title', { game: gameName })} icon={FlaskConical}>
      <div className="stack" id="autotune">
        <p className="muted" style={{ margin: 0 }}>
          {t('tune.card.intro')}
        </p>
        {s.loadError && <Notice tone="danger">{s.loadError}</Notice>}

        <SwitchRow
          title={t('tune.card.switch', { game: gameName })}
          desc={t('tune.card.switchDesc')}
          checked={s.enabled}
          onChange={(v) => void save({ enabled: v })}
        />
        <SwitchRow
          title={t('tune.card.pause')}
          desc={t('tune.card.pauseDesc')}
          checked={s.paused}
          onChange={(v) => void run(t('tune.card.pauseRun'), () => invoke('tune:pause', v)).then(() => reload())}
        />

        <div className="row wrap">
          <Badge tone={s.done ? 'ok' : s.enabled && !s.paused ? 'accent' : 'default'}>{s.stateLabel}</Badge>
          {s.enabled && !s.fpsReady && <Badge tone="warn">{t('tune.card.overlayOff')}</Badge>}
          <Segmented
            label={t('tune.card.howToTest')}
            value={s.mode}
            onChange={(mode) => void save({ mode })}
            options={[
              { value: 'single', label: t('tune.card.modeSingle') },
              { value: 'fast', label: t('tune.card.modeFast') }
            ]}
          />
        </div>
        {s.enabled && !s.fpsReady && (
          <Notice tone="warn" title={t('tune.card.noFpsTitle')}>
            {t('tune.card.noFpsBody')}
          </Notice>
        )}

        {cur && (
          <Notice tone={cur.note ? 'warn' : 'info'} title={cur.title && cur.arm ? (cur.arm === 'on' ? t('tune.card.sessionOn', { unit: cur.title }) : t('tune.card.sessionOff', { unit: cur.title })) : t('tune.card.notTrial')}>
            {cur.arm
              ? `${cur.warmupLeft > 0 ? `${t('tune.card.warmup', { seconds: fmt.number(cur.warmupLeft) })} ` : ''}${t('tune.card.blocksSoFar', { blocks: fmt.number(cur.blocks) })}`
              : t('tune.card.nothingMeasured')}
            {cur.note ? ` ${cur.note}` : ''}
          </Notice>
        )}

        <table className="table" aria-label={t('tune.card.resultsAria')}>
          <thead>
            <tr>
              <th>{t('tune.card.col.tweak')}</th>
              <th>{t('tune.card.col.result')}</th>
              <th>{t('tune.card.col.sessions')}</th>
              <th>
                <span className="sr-only">{t('tune.card.col.decision')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {s.rows.map((r) => {
              return (
                <tr key={r.unit}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{r.title}</div>
                    {r.tweaks.length > 1 && <div className="small muted">{t('tune.card.together', { count: r.tweaks.length })}</div>}
                  </td>
                  <td>
                    <div className="row wrap">
                      <StateIcon state={r.state} />
                      <Badge tone={STATE_TONE[r.state]}>{t(`tune.card.state.${r.state}`)}</Badge>
                    </div>
                    <div className="small muted">{r.text}</div>
                  </td>
                  <td className="small">
                    {r.sessionsOn} / {r.sessionsOff}
                    <div className="faint">
                      {t('tune.card.blocks', { on: String(r.blocksOn), off: String(r.blocksOff) })}
                    </div>
                  </td>
                  <td>
                    <div className="btn-row">
                      <Button size="small" variant={r.overridden === 'keep' ? 'primary' : 'default'} aria-label={t('tune.card.keepAria', { unit: r.title })} onClick={() => void run(t('tune.card.saveChoice'), () => invoke('tune:override', gameId, r.unit, r.overridden === 'keep' ? 'auto' : 'keep')).then((v) => v && set(v))}>
                        {t('tune.card.keep')}
                      </Button>
                      <Button size="small" variant={r.overridden === 'drop' ? 'primary' : 'default'} aria-label={t('tune.card.offAria', { unit: r.title })} onClick={() => void run(t('tune.card.saveChoice'), () => invoke('tune:override', gameId, r.unit, r.overridden === 'drop' ? 'auto' : 'drop')).then((v) => v && set(v))}>
                        {t('tune.card.off')}
                      </Button>
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>

        <div className="btn-row">
          <AsyncButton
            variant="primary"
            icon={Check}
            disabled={!canApply}
            onRun={async () => {
              const r = await run(t('tune.card.applyRun'), () => invoke('tune:applyLearned', gameId), t('tune.card.applyDone'))
              if (r) set(r)
            }}
          >
            {t('tune.card.apply')}
          </AsyncButton>
          <Button icon={RotateCcw} onClick={() => setConfirmReset(true)}>
            {t('tune.card.reset')}
          </Button>
        </div>
        {!canApply && <p className="faint small" style={{ margin: 0 }}>{t('tune.card.nothingKept')}</p>}

        <div className="stack tight">
          <h3 style={{ margin: 0 }}>{t('tune.card.logTitle')}</h3>
          {log.length === 0 ? (
            <p className="muted small" style={{ margin: 0 }}>
              {t('tune.card.logEmpty')}
            </p>
          ) : (
            <ul className="plain-list" aria-label={t('tune.card.logAria')}>
              {shownLog.map((l, i) => (
                <li key={`${l.at}-${i}`} className="small">
                  <span className="faint">{fmtWhen(l.at, fmt)}</span> {l.text}
                </li>
              ))}
            </ul>
          )}
          {log.length > 8 && (
            <div>
              <Button size="small" variant="ghost" onClick={() => setShowAllLog((v) => !v)}>
                {showAllLog ? t('tune.card.showFewer') : t('tune.card.showAll', { count: log.length })}
              </Button>
            </div>
          )}
          {s.wasted > 0 && <p className="faint small" style={{ margin: 0 }}>{t('tune.card.wasted', { count: s.wasted })}</p>}
        </div>

        <details className="tweak-details">
          <summary>{t('tune.card.howTitle')}</summary>
          <div className="stack tight">
            <p className="small muted" style={{ margin: 0 }}>{s.explanation}</p>
            <p className="small muted" style={{ margin: 0 }}>
              {t('tune.card.needs', { blocks: String(s.minBlocks), max: String(s.maxSessionsPerArm) })}
            </p>
            <Notice tone="info">{s.caveat}</Notice>
          </div>
        </details>
      </div>
      {confirmReset && (
        <Modal
          title={t('tune.card.resetTitle')}
          onClose={() => setConfirmReset(false)}
          footer={
            <>
              <Button onClick={() => setConfirmReset(false)}>{t('tune.card.cancel')}</Button>
              <AsyncButton
                variant="primary"
                onRun={async () => {
                  const r = await run(t('tune.card.resetRun'), () => invoke('tune:reset', gameId), t('tune.card.resetDone'))
                  if (r) set(r)
                  setConfirmReset(false)
                }}
              >
                {t('tune.card.resetButton')}
              </AsyncButton>
            </>
          }
        >
          <p style={{ margin: 0 }}>
            {t('tune.card.resetBody', { game: gameName })}
          </p>
        </Modal>
      )}
    </Card>
  )
}
