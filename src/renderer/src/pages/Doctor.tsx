import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { FileDown, FileUp, RefreshCw, ScrollText, Stethoscope } from 'lucide-react'
import { CHECK_GROUP_LABELS, type BackupExportResult, type CheckGroup, type CheckStatus, type DiagnosticsResult, type DoctorCheck, type DoctorReport, type RestorePreview, type BackupRestoreResult } from '../../../shared/doctor'
import { errorMessage, invoke } from '../api'
import { useApp } from '../state'
import { AsyncButton, Badge, Button, Card, Modal, Notice, PageHead, Segmented, Spinner } from '../components/ui'
import { FpsDiagPanel } from '../components/FpsDiagPanel'
import { CoachExplain } from '../components/CoachExplain' // coach
import { doctorFindingSubject } from '../../../shared/coach-subjects' // coach
import { RestoreHistory } from '../components/RestoreHistory' // restore
import { HealthPanel } from '../components/HealthPanel' // health
import { takeDoctorTabRequest } from '../restore-nav' // restore
import { DependencyCard } from '../components/DependencyCard' // deps
import './doctor.css'

const STATUS_LABEL: Record<CheckStatus, string> = { pass: 'PASS', warn: 'WARN', fail: 'FAIL' }
const STATUS_TONE: Record<CheckStatus, 'ok' | 'warn' | 'danger'> = { pass: 'ok', warn: 'warn', fail: 'danger' }
const GROUP_ORDER: CheckGroup[] = ['helper', 'audio', 'bypass', 'overlay', 'data', 'system', 'game-ready'] // extras: 'game-ready'
const CHANGE_LABEL = { added: 'Will be added', replaced: 'Will be replaced', identical: 'Same as now' } as const

function CheckRow({ check }: { check: DoctorCheck }): ReactNode {
  return (
    <li className={`doctor-row ${check.status}`}>
      <div className="doctor-status">
        <Badge tone={STATUS_TONE[check.status]}>{STATUS_LABEL[check.status]}</Badge>
      </div>
      <div className="doctor-text">
        <strong>{check.title}</strong>
        <span className="small">{check.detail}</span>
        {check.todo && (
          <span className="small doctor-todo">
            <em>What to do:</em> {check.todo}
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
  return (
    <Modal
      title="Restore these settings?"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <AsyncButton variant="danger" disabled={preview.nothingToDo} onRun={onApply}>
            Restore and restart
          </AsyncButton>
        </>
      }
    >
      <div className="stack">
        <p className="small muted">
          Backup made {new Date(preview.backupCreatedAt).toLocaleString()} by app version {preview.backupAppVersion}. Nothing is changed until you click the button below.
        </p>
        <ul className="doctor-restore">
          {preview.files.map((f) => (
            <li key={f.name}>
              <div className="row between">
                <strong>{f.name}</strong>
                <Badge tone={f.change === 'identical' ? 'default' : f.change === 'added' ? 'accent' : 'warn'}>{CHANGE_LABEL[f.change]}</Badge>
              </div>
              <div className="small muted">{f.label}</div>
              {f.change !== 'identical' && (
                <div className="small">
                  Now: {f.before.length > 0 ? f.before.join(', ') : (f.beforeNote ?? 'does not exist')}
                  <br />
                  After: {f.after.join(', ')}
                </div>
              )}
            </li>
          ))}
        </ul>
        {preview.untouched.length > 0 && <p className="small muted">Not in the backup, so left exactly as they are: {preview.untouched.join(', ')}.</p>}
        <p className="small muted">
          The app restarts, and before the files are replaced each current file is copied to a <span className="mono">.bak</span> next to it. Sound files, Zapret files and logs are not part of a backup.
        </p>
        {preview.nothingToDo && <Notice tone="info">Every file in the backup is already the same as the current one.</Notice>}
      </div>
    </Modal>
  )
}

export function DoctorPage(): ReactNode {
  const { run, info } = useApp()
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
        title="Doctor"
        sub="Checks that this PC and the app are set up the way each feature expects. It only reads: nothing is fixed or changed for you."
        actions={
          <AsyncButton icon={RefreshCw} onRun={check}>
            Check again
          </AsyncButton>
        }
      />
      <Segmented<'checks' | 'history'>
        label="Doctor view"
        value={view}
        onChange={setView}
        options={[
          { value: 'checks', label: 'Checks' },
          { value: 'history', label: 'History' }
        ]}
      />
      {view === 'history' && <RestoreHistory />}
      <div className="stack" hidden={view !== 'checks'}>
        {error && (
          <Notice tone="danger" title="The checks could not run">
            {error}
          </Notice>
        )}
        {!report && !error && <Spinner label="Running the checks" />}
        {report && (
          <Card title="Result" icon={Stethoscope}>
            <div className="row doctor-summary">
              <Badge tone="ok">{report.counts.pass} passed</Badge>
              <Badge tone="warn">{report.counts.warn} to look at</Badge>
              <Badge tone="danger">{report.counts.fail} failed</Badge>
              <span className="small muted">Checked {new Date(report.at).toLocaleTimeString()}</span>
            </div>
            {report.restoreStaged && (
              <Notice tone="warn" title="A restore is waiting for the next start">
                <div className="row">
                  <span>The files from a backup replace the current ones when the app starts again.</span>
                  <Button size="small" onClick={() => void run('Cancel the restore', () => invoke('doctor:backupCancel').then(check), 'Restore cancelled')}>
                    Cancel it
                  </Button>
                </div>
              </Notice>
            )}
          </Card>
        )}
        {groups.map(({ group, checks }) => (
          <Card key={group} title={CHECK_GROUP_LABELS[group]}>
            <ul className="doctor-list" aria-label={CHECK_GROUP_LABELS[group]}>
              {checks.map((c) => (
                <CheckRow key={c.id} check={c} />
              ))}
            </ul>
          </Card>
        ))}

        <HealthPanel /> {/* health */}

        <FpsDiagPanel />

        <Card title="Back up and restore settings" icon={FileDown}>
          <p className="small muted">
            One <span className="mono">.gcc-backup.json</span> file with the app&apos;s own data files: settings, profiles, games, crosshairs, and the Microphone, Sounds, Tools and Zapret records. It holds no passwords. Restoring shows what will change first and keeps a <span className="mono">.bak</span> of each file it replaces.
          </p>
          <div className="btn-row">
            <AsyncButton
              icon={FileDown}
              onRun={async () => {
                const r = await run('Back up', () => invoke('doctor:backupExport'))
                if (r) setBackup(r)
              }}
            >
              Back up now
            </AsyncButton>
            <AsyncButton
              icon={FileUp}
              onRun={async () => {
                setRestored(null)
                const p = await run('Read the backup', () => invoke('doctor:backupPreview'))
                if (p) setPreview(p)
              }}
            >
              Restore from a backup
            </AsyncButton>
          </div>
          {backup && (
            <Notice tone="ok" title="Backup saved">
              {backup.path} ({backup.files.join(', ')}; {(backup.bytes / 1024).toFixed(0)} KB)
              {backup.absent.length > 0 && <span> Not saved yet, so not included: {backup.absent.join(', ')}.</span>}
            </Notice>
          )}
          {restored && (
            <Notice tone="ok" title={restored.restarting ? 'Restoring' : 'Restore is ready'}>
              {restored.message} Files: {restored.files.join(', ')}.
            </Notice>
          )}
        </Card>

        <Card title="Diagnostics report" icon={ScrollText}>
          <p className="small muted">
            A text file with the app and Windows versions, the results above and the last lines of the app and helper log. User names, paths under your user profile, the computer name, e-mail addresses and anything token-like are masked. It is only written to the place you choose; nothing is uploaded.
          </p>
          <div className="btn-row">
            <AsyncButton
              icon={ScrollText}
              onRun={async () => {
                const r = await run('Write the diagnostics report', () => invoke('doctor:diagnostics'))
                if (r) setDiag(r)
              }}
            >
              Save a diagnostics report
            </AsyncButton>
          </div>
          {diag && (
            <Notice tone="ok" title="Report saved">
              {diag.path} ({diag.lines} lines). {diag.masked.length > 0 ? `Masked: ${diag.masked.join(', ')}.` : 'Nothing needed masking.'} Read it before you share it.
            </Notice>
          )}
        </Card>
        {info.safeMode && <p className="small muted">Safe mode: reading still works; the helper, hotkeys and every system change are off.</p>}
      </div>

      {preview && (
        <RestoreDialog
          preview={preview}
          onClose={() => setPreview(null)}
          onApply={async () => {
            const r = await run('Restore', () => invoke('doctor:backupApply', preview.id))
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
