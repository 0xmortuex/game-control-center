import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { FlaskConical, ShieldAlert, Trash2 } from 'lucide-react'
import { DEFAULT_LIMIT_SEC, LIMIT_CHOICES_SEC, MAX_RUNS, type PickedFile, type RunRecord, type SafeRunSnapshot, type StartOptions } from '../../../shared/saferun'
import { LEVEL_KEY, type RunReportView, type Verdict, type VerdictLevel } from '../../../shared/saferun-report'
import type { I18n, Translate } from '../../../shared/i18n'
import { invoke } from '../api'
import { useI18n, useT } from '../i18n'
import { errorMessage } from '../errors'
import { useApp } from '../state'
import { AsyncButton, Badge, Button, Card, CheckRow, Modal, Notice, Segmented, Spinner } from '../components/ui'
import './saferun.css'

// saferun: begin

const STATE_KEY = {
  running: 'saferun.state.running',
  finished: 'saferun.state.finished',
  'time-limit-closed': 'saferun.state.timeLimitClosed',
  'closed-early': 'saferun.state.closedEarly',
  cancelled: 'saferun.state.cancelled',
  failed: 'saferun.state.failed',
  interrupted: 'saferun.state.interrupted'
} as const satisfies Record<RunRecord['state'], string>

const LEVEL_TONE: Record<VerdictLevel, 'default' | 'warn' | 'accent'> = { none: 'default', seen: 'accent', notable: 'warn' }

function when(iso: string, locale: string): string {
  return new Date(iso).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })
}

function sizeText(n: number, { t, fmt }: Pick<I18n, 't' | 'fmt'>): string {
  if (n < 1024 * 1024) return t('saferun.size.kb', { n: fmt.number(Math.max(1, Math.round(n / 1024)), { useGrouping: false }) })
  return t('saferun.size.mb', { n: fmt.number(n / 1024 / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false }) })
}

/** The whole "Windows says it is ..." phrase: Windows' own status values (Valid, NotSigned) are codes, not text. */
function signatureText(sig: PickedFile['signature'], t: Translate): string {
  if (sig === null) return t('saferun.sig.notChecked')
  if ('error' in sig) return t('saferun.sig.error', { error: sig.error })
  if (sig.status === 'Valid') return sig.subject ? t('saferun.sig.signedBy', { subject: sig.subject }) : t('saferun.sig.signed')
  if (sig.status === 'NotSigned') return t('saferun.sig.notSigned')
  return t('saferun.sig.other', { status: sig.status })
}

export function SafeRunTool({ active }: { active: boolean }): ReactNode {
  const { run } = useApp()
  const i18n = useI18n()
  const { t, locale } = i18n
  const [snap, setSnap] = useState<SafeRunSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [picked, setPicked] = useState<PickedFile | null>(null)
  const [allowInternet, setAllowInternet] = useState(false)
  const [limitSec, setLimitSec] = useState<StartOptions['limitSec']>(DEFAULT_LIMIT_SEC as StartOptions['limitSec'])
  const [view, setView] = useState<RunReportView | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<RunRecord | null>(null)

  const load = useCallback(async () => {
    try {
      setSnap(await invoke('saferun:get'))
      setError(null)
    } catch (err) {
      setError(errorMessage(err))
    }
  }, [])

  useEffect(() => {
    if (active && snap === null && error === null) void load()
  }, [active, snap, error, load])

  // While a run is going, ask again every two seconds.
  const going = snap?.active != null
  useEffect(() => {
    if (!active || !going) return
    const timer = window.setInterval(() => void load(), 2000)
    return () => window.clearInterval(timer)
  }, [active, going, load])

  if (error) {
    return (
      <Notice tone="danger" title={t('saferun.page.readError')}>
        {error}
        <div className="btn-row" style={{ marginTop: 10 }}>
          <Button onClick={() => void load()}>{t('saferun.page.tryAgain')}</Button>
        </div>
      </Notice>
    )
  }
  if (!snap) return <Spinner label={t('saferun.page.looking')} />

  const ready = snap.feature.state === 'ready'

  const pick = async (): Promise<void> => {
    const p = await run(t('saferun.page.chooseFileRun'), () => invoke('saferun:pick'))
    if (p) setPicked(p)
  }
  const start = async (): Promise<void> => {
    const next = await run(t('saferun.page.startRun'), () => invoke('saferun:start', { allowInternet, limitSec }), t('saferun.page.startDone'))
    if (next) setSnap(next)
  }
  const open = async (r: RunRecord): Promise<void> => {
    const v = await run(t('saferun.page.readReportRun'), () => invoke('saferun:report', r.id))
    if (v) setView(v)
  }

  return (
    <div className="stack">
      <Notice tone="info" title={t('saferun.page.whatTitle')}>
        {t('saferun.page.what')}
      </Notice>
      <Notice tone="warn" title={t('saferun.page.readFirstTitle')}>
        {t('saferun.page.readFirst')}
      </Notice>
      {snap.safeMode && <Notice tone="warn">{t('saferun.page.safeMode')}</Notice>}
      {snap.loadError && (
        <Notice tone="danger" title={t('saferun.page.loadErrorTitle')}>
          {snap.loadError}
          <div className="btn-row" style={{ marginTop: 10 }}>
            <AsyncButton onRun={async () => setSnap(await invoke('saferun:resetBroken'))}>{t('saferun.page.resetBroken')}</AsyncButton>
          </div>
        </Notice>
      )}

      <Card
        title={t('saferun.page.featureTitle')}
        icon={ShieldAlert}
        actions={
          <AsyncButton size="small" onRun={async () => setSnap(await invoke('saferun:recheck'))}>
            {t('saferun.page.checkAgain')}
          </AsyncButton>
        }
      >
        <p style={{ margin: 0 }}>
          <Badge tone={ready ? 'ok' : 'warn'}>{ready ? t('saferun.page.ready') : t('saferun.page.notAvailable')}</Badge> {snap.feature.message}
        </p>
        {snap.feature.steps.length > 0 && (
          <ol className="saferun-steps">
            {snap.feature.steps.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
        )}
        {snap.feature.problems.map((p) => (
          <p key={p} className="small faint" style={{ margin: '6px 0 0' }}>
            {p}
          </p>
        ))}
      </Card>

      {snap.active ? (
        <Card title={t('saferun.page.runningTitle', { name: snap.active.fileName })} icon={FlaskConical}>
          <p style={{ margin: 0 }}>{snap.active.note}</p>
          <p className="muted small" style={{ margin: '6px 0 0' }}>
            {t(snap.active.allowInternet ? 'saferun.page.activeAllowed' : 'saferun.page.activeOff', { when: when(snap.active.startedAt, locale), limit: i18n.fmt.number(snap.active.limitSec) })}
          </p>
          <div className="btn-row" style={{ marginTop: 10 }}>
            <AsyncButton onRun={async () => setSnap(await invoke('saferun:cancel'))}>{t('saferun.page.stop')}</AsyncButton>
          </div>
        </Card>
      ) : (
        <Card title={t('saferun.page.tryTitle')} icon={FlaskConical}>
          <div className="btn-row">
            <Button onClick={() => void pick()}>{picked ? t('saferun.page.chooseAnother') : t('saferun.page.chooseFile')}</Button>
            <span className="muted small">{t('saferun.page.types')}</span>
          </div>
          {picked && (
            <div className="saferun-picked">
              <div className="mono">{picked.name}</div>
              <div className="small muted">
                {sizeText(picked.sizeBytes, i18n)} · {signatureText(picked.signature, t)}
              </div>
              <div className="small faint mono" title={t('saferun.page.shaTip')}>
                SHA-256 {picked.sha256}
              </div>
              {picked.warnings.map((w) => (
                <Notice key={w} tone="warn">
                  {w}
                </Notice>
              ))}
              <CheckRow
                label={t('saferun.page.allowInternet')}
                desc={t('saferun.page.allowInternetDesc')}
                checked={allowInternet}
                onChange={setAllowInternet}
              />
              <div className="saferun-limit">
                <Segmented
                  label={t('saferun.page.timeLimit')}
                  value={String(limitSec)}
                  options={LIMIT_CHOICES_SEC.map((s) => ({ value: String(s), label: s < 120 ? t('saferun.page.seconds', { count: s }) : t('saferun.page.minutes', { count: s / 60 }) }))}
                  onChange={(v) => setLimitSec(Number(v) as StartOptions['limitSec'])}
                />
                <span className="small muted">{t('saferun.page.stopsEarlier')}</span>
              </div>
              <div className="btn-row">
                <AsyncButton variant="primary" disabled={!ready || snap.loadError !== null} onRun={start}>
                  {t('saferun.page.runIt')}
                </AsyncButton>
                {!ready && <span className="small muted">{t('saferun.page.turnOnFirst')}</span>}
              </div>
            </div>
          )}
        </Card>
      )}

      <Card title={t('saferun.page.keptRuns', { count: snap.runs.length, max: MAX_RUNS })} icon={FlaskConical}>
        {snap.runs.length === 0 ? (
          <p className="muted small" style={{ margin: 0 }}>
            {t('saferun.page.noRuns')}
          </p>
        ) : (
          <ul className="saferun-runs">
            {snap.runs.map((r) => (
              <li key={r.id}>
                <div className="saferun-run-main">
                  <div>
                    <span className="mono">{r.fileName}</span> <Badge tone={r.notableCount ? 'warn' : 'default'}>{t(STATE_KEY[r.state])}</Badge>
                  </div>
                  <div className="small muted">{t(r.allowInternet ? 'saferun.page.runInternetAllowed' : 'saferun.page.runInternetOff', { when: when(r.startedAt, locale) })}</div>
                  <div className="small">{r.error ?? r.headline ?? (r.state === 'running' ? t('saferun.page.runningNow') : '')}</div>
                </div>
                <div className="btn-row">
                  <Button size="small" disabled={r.state === 'running' || r.state === 'failed'} onClick={() => void open(r)}>
                    {t('saferun.page.viewReport')}
                  </Button>
                  <Button size="small" icon={Trash2} disabled={r.state === 'running'} onClick={() => setConfirmDelete(r)}>
                    {t('saferun.page.delete')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {view && <ReportModal view={view} onClose={() => setView(null)} />}
      {confirmDelete && (
        <Modal
          title={t('saferun.page.deleteTitle')}
          onClose={() => setConfirmDelete(null)}
          footer={
            <>
              <Button onClick={() => setConfirmDelete(null)}>{t('saferun.page.keepIt')}</Button>
              <AsyncButton
                variant="danger"
                onRun={async () => {
                  const r = confirmDelete
                  setConfirmDelete(null)
                  const next = await run(t('saferun.page.deleteRun'), () => invoke('saferun:remove', r.id))
                  if (next) setSnap(next)
                }}
              >
                {t('saferun.page.delete')}
              </AsyncButton>
            </>
          }
        >
          {t('saferun.page.deleteBody', { name: confirmDelete.fileName })}
        </Modal>
      )}
    </div>
  )
}

function VerdictRow({ v }: { v: Verdict }): ReactNode {
  const t = useT()
  return (
    <li className="saferun-verdict">
      <div>
        <strong>{v.title}</strong> <Badge tone={LEVEL_TONE[v.level]}>{t(LEVEL_KEY[v.level])}</Badge>
      </div>
      <div>{v.summary}</div>
      {v.items.length > 0 && (
        <ul className="saferun-items small mono">
          {v.items.map((i) => (
            <li key={i}>{i}</li>
          ))}
          {v.more > 0 && <li>{t('saferun.page.more', { count: v.more })}</li>}
        </ul>
      )}
    </li>
  )
}

function ReportModal({ view, onClose }: { view: RunReportView; onClose: () => void }): ReactNode {
  const { run } = useApp()
  const t = useT()
  const r = view.report
  return (
    <Modal
      title={t('saferun.page.reportTitle', { name: view.run.fileName })}
      onClose={onClose}
      footer={
        <>
          <AsyncButton
            onRun={async () => {
              await run(t('saferun.page.saveRun'), () => invoke('saferun:export', view.run.id), t('saferun.page.saveDone'))
            }}
          >
            {t('saferun.page.saveMasked')}
          </AsyncButton>
          <Button variant="primary" onClick={onClose}>
            {t('saferun.page.close')}
          </Button>
        </>
      }
    >
      <div className="saferun-report">
        <p style={{ margin: 0 }}>
          <strong>{r.headline}</strong>
        </p>
        <Notice tone="warn">{r.disclaimer}</Notice>
        <ul className="saferun-verdicts">
          {r.verdicts.map((v) => (
            <VerdictRow key={v.id} v={v} />
          ))}
        </ul>
        {view.screenshots.length > 0 && (
          <div className="saferun-shots">
            {view.screenshots.map((s) => (
              <figure key={s.name}>
                <img src={s.dataUrl} alt={t('saferun.page.shotAlt', { name: s.name })} />
                <figcaption className="small muted">{shotCaption(s.name, t)}</figcaption>
              </figure>
            ))}
          </div>
        )}
        {r.notes.length > 0 && (
          <details>
            <summary className="small">{t('saferun.page.aboutRecording', { count: r.notes.length })}</summary>
            <ul className="small muted">
              {r.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          </details>
        )}
        <p className="small faint mono" style={{ margin: 0 }}>
          SHA-256 {view.run.sha256}
        </p>
      </div>
    </Modal>
  )
}

/** "shot-30s.png" -> "After 30 seconds" (the names are checked against SHOT_NAME_RE in the main process). */
function shotCaption(name: string, t: Translate): string {
  const m = /^shot-(\d+)s\.png$/.exec(name)
  return m ? t('saferun.page.shotAfter', { seconds: m[1] ?? '' }) : name
}

// saferun: end

