import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { FolderOpen, PackageCheck, ShieldCheck } from 'lucide-react'
import type { ImportPlan, VerifyReport, ZapretOverview } from '../../../../shared/zapret'
import { invoke } from '../../api'
import { useApp } from '../../state'
import { useI18n } from '../../i18n'
import { AsyncButton, Badge, Button, Card, CheckRow, Field, Notice } from '../../components/ui'
import { canConfirmImport, confirmationOf, formatBytes, groupPlanFiles, planStateLabel, summarizePlan } from './logic'
import { useReadyDownload } from '../../components/dependency-hooks' // deps

function PlanTable({ plan }: { plan: ImportPlan }): ReactNode {
  const { t, fmt } = useI18n()
  const groups = groupPlanFiles(plan.files)
  const rows = [...groups.program, ...groups.support, ...groups.lists]
  return (
    <table className="table" aria-label={t('bypass.files.tableAria')}>
      <thead>
        <tr>
          <th>{t('bypass.files.colFile')}</th>
          <th>{t('bypass.files.colSize')}</th>
          <th>SHA-256</th>
          <th>{t('bypass.files.colWhat')}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((f) => (
          <tr key={f.name}>
            <td>
              <div className="mono">{f.name}</div>
              <div className="faint small">
                {f.version ? t('bypass.files.whyVersion', { why: f.why, version: f.version }) : f.why}
              </div>
            </td>
            <td className="mono">{formatBytes(f.sizeBytes, fmt)}</td>
            <td>
              <span className="mono small" style={{ wordBreak: 'break-all' }}>
                {f.sha256}
              </span>
            </td>
            <td>
              <Badge tone={f.state === 'same' ? 'default' : f.state === 'kept-edited' ? 'accent' : 'ok'}>{planStateLabel(f.state, t)}</Badge>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export function ZapretFiles({ overview, reload }: { overview: ZapretOverview | null; reload: () => Promise<void> }): ReactNode {
  const { run, info, status } = useApp()
  const { t, fmt } = useI18n()
  const [source, setSource] = useState('')
  const [plan, setPlan] = useState<ImportPlan | null>(null)
  const [ticked, setTicked] = useState(false)
  const [verify, setVerify] = useState<VerifyReport | null>(null)
  const [justImported, setJustImported] = useState<string | null>(null)
  const [showNotice, setShowNotice] = useState(false)

  useEffect(() => {
    if (overview && source === '') setSource(overview.bundle.defaultSourceDir)
  }, [overview, source])

  const check = useCallback(
    async (dir: string): Promise<void> => {
      setPlan(null)
      setTicked(false)
      const p = await run(t('bypass.files.checkRun'), () => invoke('zapret:planImport', dir.trim()))
      if (p) setPlan(p)
    },
    [run, t]
  )
  // deps: a Zapret release the app downloaded and verified goes through this same check and confirm screen.
  useReadyDownload('zapret', (dir) => {
    setSource(dir)
    void check(dir)
  })

  const bundle = overview?.bundle ?? null
  const record = bundle?.record ?? null
  const summary = plan ? summarizePlan(plan, t) : null
  const bypassBusy = status.bypass.state === 'running' || status.bypass.state === 'starting' || status.bypass.state === 'stopping'

  return (
    <div className="stack">
      <Notice tone="info" title={t('bypass.files.readOnlyTitle')}>
        {t('bypass.files.readOnlyText')}
      </Notice>

      <Card title={t('bypass.files.ownCopy')} icon={PackageCheck}>
        {record ? (
          <div className="stack">
            <div className="stat-row">
              <div className="stat">
                <span className="label">{t('bypass.files.imported')}</span>
                <span className="value">{fmt.date(new Date(record.importedAt), { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
              </div>
              <div className="stat">
                <span className="label">{t('bypass.files.from')}</span>
                <span className="value mono small">{record.sourceDir}</span>
              </div>
              <div className="stat">
                <span className="label">Zapret</span>
                <span className="value">{record.versions.zapretFromFolderName ?? t('bypass.files.noVersion')}</span>
              </div>
              <div className="stat">
                <span className="label">WinDivert</span>
                <span className="value">{record.versions.windivert ?? t('bypass.files.noVersion')}</span>
              </div>
            </div>
            <Field label={t('bypass.files.storedIn')}>
              <span className="mono small">{bundle?.destDir}</span>
            </Field>
            <Field label={t('bypass.files.pinnedHash')}>
              <span className="mono small" style={{ wordBreak: 'break-all' }}>
                {bundle?.winwsSha256}
              </span>
            </Field>
            {bundle && !bundle.settingsPointsHere && (
              <Notice tone="warn" title={t('bypass.files.notUsedTitle')}>
                {t('bypass.files.notUsedText', { dir: bundle.settingsZapretDir })}
              </Notice>
            )}
            <div className="btn-row">
              <AsyncButton
                icon={ShieldCheck}
                onRun={() =>
                  run(t('bypass.files.verifyRun'), async () => {
                    setVerify(await invoke('zapret:verify'))
                  })
                }
              >
                {t('bypass.files.verifyNow')}
              </AsyncButton>
              <Button variant="ghost" onClick={() => setShowNotice((v) => !v)}>
                {showNotice ? t('bypass.files.hideLicences') : t('bypass.files.licences')}
              </Button>
            </div>
            {verify && (
              <Notice tone={verify.ok ? 'ok' : 'danger'} title={verify.ok ? t('bypass.files.verifyOk') : t('bypass.files.verifyBad')}>
                {verify.ok
                  ? t('bypass.files.checked', { count: verify.items.length })
                  : verify.items
                      .filter((i) => i.state !== 'ok')
                      .map((i) => (i.state === 'missing' ? t('bypass.files.itemMissing', { name: i.name }) : t('bypass.files.itemChanged', { name: i.name })))
                      .join('; ')}
              </Notice>
            )}
          </div>
        ) : (
          <p className="muted" style={{ margin: 0 }}>
            {t('bypass.files.nothingYet', { dir: bundle?.settingsZapretDir ?? '...' })}
          </p>
        )}
        {showNotice && bundle && (
          <pre className="log" style={{ marginTop: 12, whiteSpace: 'pre-wrap' }} aria-label={t('bypass.files.licences')}>
            {bundle.notice}
          </pre>
        )}
      </Card>

      <Card title={record ? t('bypass.files.updateTitle') : t('bypass.files.importTitle')} icon={FolderOpen}>
        <div className="stack">
          <Field label={t('bypass.files.folder')} htmlFor="zf-source" hint={t('bypass.files.folderHint')}>
            <div className="btn-row">
              <input id="zf-source" className="input" style={{ flex: 1 }} value={source} onChange={(e) => setSource(e.target.value)} spellCheck={false} />
              <AsyncButton
                icon={FolderOpen}
                disabled={info.safeMode}
                title={info.safeMode ? t('bypass.files.browseSafe') : undefined}
                onRun={() =>
                  run(t('bypass.files.browse'), async () => {
                    const dir = await invoke('zapret:browseFolder')
                    if (dir) {
                      setSource(dir)
                      await check(dir)
                    }
                  })
                }
              >
                {t('bypass.files.browse')}
              </AsyncButton>
              <AsyncButton variant="primary" disabled={source.trim() === ''} onRun={() => check(source)}>
                {t('bypass.files.checkFolder')}
              </AsyncButton>
            </div>
          </Field>

          {plan && summary && (
            <div className="stack">
              {plan.problems.map((p) => (
                <Notice key={p} tone="danger" title={t('bypass.files.cannotImport')}>
                  {p}
                </Notice>
              ))}
              {plan.files.length > 0 && (
                <>
                  <p className="muted" style={{ margin: 0 }}>
                    {t('bypass.files.compare', { summary: summary.sentence })}
                  </p>
                  <PlanTable plan={plan} />
                  {plan.skipped.length > 0 && (
                    <p className="faint small" style={{ margin: 0 }}>
                      {t('bypass.files.leftOut', { list: plan.skipped.map((s) => t('bypass.files.leftOutItem', { name: s.name, reason: s.reason })).join(', ') })}
                    </p>
                  )}
                  {bypassBusy && (
                    <Notice tone="warn" title={t('bypass.files.runningTitle')}>
                      {t('bypass.files.runningText')}
                    </Notice>
                  )}
                  <CheckRow
                    label={t('bypass.files.tick')}
                    desc={t('bypass.files.tickDesc')}
                    checked={ticked}
                    onChange={setTicked}
                  />
                  <div className="btn-row">
                    <AsyncButton
                      variant="primary"
                      icon={PackageCheck}
                      disabled={!canConfirmImport(plan, ticked) || bypassBusy}
                      onRun={() =>
                        run(t('bypass.files.importRun'), async () => {
                          const r = await invoke('zapret:import', plan.sourceDir, confirmationOf(plan))
                          setJustImported(r.changed ? t('bypass.files.copied', { count: r.record.files.length, next: r.next }) : r.next)
                          setPlan(null)
                          setTicked(false)
                          await reload()
                        })
                      }
                    >
                      {t('bypass.files.confirm', { count: summary.toCopy })}
                    </AsyncButton>
                  </div>
                </>
              )}
            </div>
          )}

          {justImported && (
            <Notice tone="ok" title={t('bypass.files.finished')}>
              {justImported}
            </Notice>
          )}
          {justImported && (
            <div className="btn-row">
              <AsyncButton
                disabled={info.safeMode}
                title={info.safeMode ? t('bypass.files.helperSafe') : t('bypass.files.helperPrompt')}
                onRun={() => run(t('bypass.files.helperRun'), () => invoke('helper:install'), t('bypass.files.helperDone'))}
              >
                {t('bypass.files.helperAgain')}
              </AsyncButton>
            </div>
          )}
        </div>
      </Card>
    </div>
  )
}
