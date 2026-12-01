import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { FileDown, FileUp, RefreshCw, ScrollText, Stethoscope } from 'lucide-react'
import { type BackupExportResult, type CheckGroup, type CheckStatus, type DiagnosticsResult, type DoctorCheck, type DoctorReport, type RestorePreview, type BackupRestoreResult } from '../../../shared/doctor'
import { errorMessage, invoke } from '../api'
import { useApp } from '../state'
import { useI18n, useT } from '../i18n'
import { AsyncButton, Badge, Button, Card, Modal, Notice, PageHead, Segmented, Spinner } from '../components/ui'
import { FpsDiagPanel } from '../components/FpsDiagPanel'
import { CoachExplain } from '../components/CoachExplain' // coach
import { doctorFindingSubject } from '../../../shared/coach-subjects' // coach
import { RestoreHistory } from '../components/RestoreHistory' // restore
import { HealthPanel } from '../components/HealthPanel' // health
import { takeDoctorTabRequest } from '../restore-nav' // restore
import { DependencyCard } from '../components/DependencyCard' // deps
import './doctor.css'

const STATUS_TONE: Record<CheckStatus, 'ok' | 'warn' | 'danger'> = { pass: 'ok', warn: 'warn', fail: 'danger' }
const GROUP_ORDER: CheckGroup[] = ['helper', 'audio', 'bypass', 'overlay', 'data', 'system', 'game-ready'] // extras: 'game-ready'

function CheckRow({ check }: { check: DoctorCheck }): ReactNode {
  const t = useT()
  return (
    <li className={`doctor-row ${check.status}`}>
      <div className="doctor-status">
        <Badge tone={STATUS_TONE[check.status]}>{t(`doctor.status.${check.status}`)}</Badge>
      </div>
      <div className="doctor-text">
        <strong>{check.title}</strong>
        <span className="small">{check.detail}</span>
        {check.todo && (
          <span className="small doctor-todo">
            <em>{t('doctor.page.whatToDo')}</em> {check.todo}
          </span>
        )}
        {/* deps: offer to get what the failing row is about */}
        {check.status !== 'pass' && check.id === 'zapret-files' && <DependencyCard id="zapret" />}
        {check.status !== 'pass' && check.id === 'cable' && <DependencyCard id="vbcable" />}
      </div>
      {check.status !== 'pass' && (
        <div className="doctor-coach">
          <CoachExplain subject={doctorFindingSubject(check)} /> {/* coach */}
        </div>
      )}
    </li>
  )
}

function RestoreDialog({ preview, onClose, onApply }: { preview: RestorePreview; onClose: () => void; onApply: () => Promise<void> }): ReactNode {
  const { t, fmt } = useI18n()
  return (
    <Modal
      title={t('doctor.restore.title')}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t('doctor.restore.cancel')}</Button>
          <AsyncButton variant="danger" disabled={preview.nothingToDo} onRun={onApply}>
            {t('doctor.restore.apply')}
          </AsyncButton>
        </>
      }
    >
      <div className="stack">
        <p className="small muted">
          {t('doctor.restore.made', {
            at: fmt.date(new Date(preview.backupCreatedAt), { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
            version: preview.backupAppVersion
          })}
        </p>
        <ul className="doctor-restore">
          {preview.files.map((f) => (
            <li key={f.name}>
              <div className="row between">
                <strong>{f.name}</strong>
                <Badge tone={f.change === 'identical' ? 'default' : f.change === 'added' ? 'accent' : 'warn'}>{t(`doctor.restore.change.${f.change}`)}</Badge>
              </div>
              <div className="small muted">{f.label}</div>
              {f.change !== 'identical' && (
                <div className="small">
                  {t('doctor.restore.now', { value: f.before.length > 0 ? f.before.join(', ') : (f.beforeNote ?? t('doctor.restore.missing')) })}
                  <br />
                  {t('doctor.restore.after', { value: f.after.join(', ') })}
                </div>
              )}
            </li>
          ))}
        </ul>
        {preview.untouched.length > 0 && <p className="small muted">{t('doctor.restore.untouched', { files: preview.untouched.join(', ') })}</p>}
        <p className="small muted">{t('doctor.restore.howItWorks')}</p>
        {preview.nothingToDo && <Notice tone="info">{t('doctor.restore.nothingToDo')}</Notice>}
      </div>
    </Modal>
  )
}

export function DoctorPage(): ReactNode {
  const { run, info } = useApp()
  const { t, fmt } = useI18n()
  const [report, setReport] = useState<DoctorReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [backup, setBackup] = useState<BackupExportResult | null>(null)
  const [preview, setPreview] = useState<RestorePreview | null>(null)
  const [restored, setRestored] = useState<BackupRestoreResult | null>(null)
  const [diag, setDiag] = useState<DiagnosticsResult | null>(null)
  const busy = useRef(false)
  // restore: the History tab (restore points); Settings can ask for it
  const [view, setView] = useState<'checks' | 'history'>(() => takeDoctorTabRequest() ?? 'checks')
  // restore: end

  const check = useCallback(async () => {
    if (busy.current) return
    busy.current = true
    try {
      setReport(await invoke('doctor:run'))
      setError(null)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      busy.current = false
    }
  }, [])

  useEffect(() => {
    void check()
  }, [check])

  const groups = GROUP_ORDER.map((g) => ({ group: g, checks: report?.checks.filter((c) => c.group === g) ?? [] })).filter((g) => g.checks.length > 0)

  return (
    <div className="page">
      <PageHead
        title={t('shell.nav.doctor')}
        sub={t('doctor.page.sub')}
        actions={
          <AsyncButton icon={RefreshCw} onRun={check}>
            {t('doctor.page.checkAgain')}
          </AsyncButton>
        }
      />
      <Segmented<'checks' | 'history'>
        label={t('doctor.page.view')}
        value={view}
        onChange={setView}
        options={[
          { value: 'checks', label: t('doctor.page.checks') },
          { value: 'history', label: t('doctor.page.history') }
        ]}
      />
      {view === 'history' && <RestoreHistory />}
      <div className="stack" hidden={view !== 'checks'}>
        {error && (
          <Notice tone="danger" title={t('doctor.page.couldNotRun')}>
            {error}
          </Notice>
        )}
        {!report && !error && <Spinner label={t('doctor.page.running')} />}
        {report && (
          <Card title={t('doctor.page.result')} icon={Stethoscope}>
            <div className="row doctor-summary">
              <Badge tone="ok">{t('doctor.page.passed', { count: report.counts.pass })}</Badge>
              <Badge tone="warn">{t('doctor.page.toLook', { count: report.counts.warn })}</Badge>
              <Badge tone="danger">{t('doctor.page.failed', { count: report.counts.fail })}</Badge>
              <span className="small muted">{t('doctor.page.checkedAt', { time: fmt.time(new Date(report.at), { hour: '2-digit', minute: '2-digit', second: '2-digit' }) })}</span>
            </div>
            {report.restoreStaged && (
              <Notice tone="warn" title={t('doctor.page.stagedTitle')}>
                <div className="row">
                  <span>{t('doctor.page.stagedText')}</span>
                  <Button size="small" onClick={() => void run(t('doctor.page.cancelRestoreRun'), () => invoke('doctor:backupCancel').then(check), t('doctor.page.restoreCancelled'))}>
                    {t('doctor.page.cancelIt')}
                  </Button>
                </div>
              </Notice>
            )}
          </Card>
        )}
        {groups.map(({ group, checks }) => (
          <Card key={group} title={t(`doctor.group.${group}`)}>
            <ul className="doctor-list" aria-label={t(`doctor.group.${group}`)}>
              {checks.map((c) => (
                <CheckRow key={c.id} check={c} />
              ))}
            </ul>
          </Card>
        ))}

        <HealthPanel /> {/* health */}

        <FpsDiagPanel />

        <Card title={t('doctor.backup.title')} icon={FileDown}>
          <p className="small muted">{t('doctor.backup.intro')}</p>
          <div className="btn-row">
            <AsyncButton
              icon={FileDown}
              onRun={async () => {
                const r = await run(t('doctor.backup.run'), () => invoke('doctor:backupExport'))
                if (r) setBackup(r)
              }}
            >
              {t('doctor.backup.now')}
            </AsyncButton>
            <AsyncButton
              icon={FileUp}
              onRun={async () => {
                setRestored(null)
                const p = await run(t('doctor.backup.readRun'), () => invoke('doctor:backupPreview'))
                if (p) setPreview(p)
              }}
            >
              {t('doctor.backup.restore')}
            </AsyncButton>
          </div>
          {backup && (
            <Notice tone="ok" title={t('doctor.backup.saved')}>
              {t('doctor.backup.savedText', { path: backup.path, files: backup.files.join(', '), kb: fmt.number(Math.round(backup.bytes / 1024)) })}
              {backup.absent.length > 0 && <span> {t('doctor.backup.absent', { files: backup.absent.join(', ') })}</span>}
            </Notice>
          )}
          {restored && (
            <Notice tone="ok" title={restored.restarting ? t('doctor.backup.restoring') : t('doctor.backup.ready')}>
              {t('doctor.backup.restoredText', { message: restored.message, files: restored.files.join(', ') })}
            </Notice>
          )}
        </Card>

        <Card title={t('doctor.diag.title')} icon={ScrollText}>
          <p className="small muted">{t('doctor.diag.intro')}</p>
          <div className="btn-row">
            <AsyncButton
              icon={ScrollText}
              onRun={async () => {
                const r = await run(t('doctor.diag.run'), () => invoke('doctor:diagnostics'))
                if (r) setDiag(r)
              }}
            >
              {t('doctor.diag.save')}
            </AsyncButton>
          </div>
          {diag && (
            <Notice tone="ok" title={t('doctor.diag.saved')}>
              {diag.masked.length > 0
                ? t('doctor.diag.savedMasked', { path: diag.path, lines: fmt.number(diag.lines), masked: diag.masked.join(', ') })
                : t('doctor.diag.savedClean', { path: diag.path, lines: fmt.number(diag.lines) })}
            </Notice>
          )}
        </Card>
        {info.safeMode && <p className="small muted">{t('doctor.page.safeMode')}</p>}
      </div>

      {preview && (
        <RestoreDialog
          preview={preview}
          onClose={() => setPreview(null)}
          onApply={async () => {
            const r = await run(t('doctor.backup.applyRun'), () => invoke('doctor:backupApply', preview.id))
            setPreview(null)
            if (r) {
              setRestored(r)
              await check()
            }
          }}
        />
      )}
    </div>
  )
}
