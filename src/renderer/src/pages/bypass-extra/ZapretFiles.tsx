import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { FolderOpen, PackageCheck, ShieldCheck } from 'lucide-react'
import type { ImportPlan, VerifyReport, ZapretOverview } from '../../../../shared/zapret'
import { invoke } from '../../api'
import { useApp } from '../../state'
import { AsyncButton, Badge, Button, Card, CheckRow, Field, Notice } from '../../components/ui'
import { canConfirmImport, confirmationOf, formatBytes, groupPlanFiles, PLAN_STATE_LABEL, summarizePlan } from './logic'
import { useReadyDownload } from '../../components/dependency-hooks' // deps

function PlanTable({ plan }: { plan: ImportPlan }): ReactNode {
  const groups = groupPlanFiles(plan.files)
  const rows = [...groups.program, ...groups.support, ...groups.lists]
  return (
    <table className="table" aria-label="Files to import">
      <thead>
        <tr>
          <th>File</th>
          <th>Size</th>
          <th>SHA-256</th>
          <th>What happens</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((f) => (
          <tr key={f.name}>
            <td>
              <div className="mono">{f.name}</div>
              <div className="faint small">
                {f.why}
                {f.version ? ` - version ${f.version}` : ''}
              </div>
            </td>
            <td className="mono">{formatBytes(f.sizeBytes)}</td>
            <td>
              <span className="mono small" style={{ wordBreak: 'break-all' }}>
                {f.sha256}
              </span>
            </td>
            <td>
              <Badge tone={f.state === 'same' ? 'default' : f.state === 'kept-edited' ? 'accent' : 'ok'}>{PLAN_STATE_LABEL[f.state]}</Badge>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export function ZapretFiles({ overview, reload }: { overview: ZapretOverview | null; reload: () => Promise<void> }): ReactNode {
  const { run, info, status } = useApp()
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
      const p = await run('Check Zapret folder', () => invoke('zapret:planImport', dir.trim()))
      if (p) setPlan(p)
    },
    [run]
  )
  // deps: a Zapret release the app downloaded and verified goes through this same check and confirm screen.
  useReadyDownload('zapret', (dir) => {
    setSource(dir)
    void check(dir)
  })

  const bundle = overview?.bundle ?? null
  const record = bundle?.record ?? null
  const summary = plan ? summarizePlan(plan) : null
  const bypassBusy = status.bypass.state === 'running' || status.bypass.state === 'starting' || status.bypass.state === 'stopping'

  return (
    <div className="stack">
      <Notice tone="info" title="Your original Zapret folder is only ever read">
        The app copies winws.exe and the files it needs into its own folder and runs from there. Nothing is downloaded unless you click Download at the top of the page: to update Zapret, import again from a newer folder. When the admin helper is set up, an import that changes winws.exe ends with one Windows admin prompt so the helper pins the new file.
      </Notice>

      <Card title="The app's own copy" icon={PackageCheck}>
        {record ? (
          <div className="stack">
            <div className="stat-row">
              <div className="stat">
                <span className="label">Imported</span>
                <span className="value">{new Date(record.importedAt).toLocaleString()}</span>
              </div>
              <div className="stat">
                <span className="label">From</span>
                <span className="value mono small">{record.sourceDir}</span>
              </div>
              <div className="stat">
                <span className="label">Zapret</span>
                <span className="value">{record.versions.zapretFromFolderName ?? 'version not stated'}</span>
              </div>
              <div className="stat">
                <span className="label">WinDivert</span>
                <span className="value">{record.versions.windivert ?? 'version not stated'}</span>
              </div>
            </div>
            <Field label="Stored in">
              <span className="mono small">{bundle?.destDir}</span>
            </Field>
            <Field label="winws.exe SHA-256 (what the admin helper pins)">
              <span className="mono small" style={{ wordBreak: 'break-all' }}>
                {bundle?.winwsSha256}
              </span>
            </Field>
            {bundle && !bundle.settingsPointsHere && (
              <Notice tone="warn" title="Profiles are not using this copy">
                The Zapret folder in Settings is {bundle.settingsZapretDir}. Import again to switch it to the app's copy.
              </Notice>
            )}
            <div className="btn-row">
              <AsyncButton
                icon={ShieldCheck}
                onRun={() =>
                  run('Verify files', async () => {
                    setVerify(await invoke('zapret:verify'))
                  })
                }
              >
                Verify files now
              </AsyncButton>
              <Button variant="ghost" onClick={() => setShowNotice((v) => !v)}>
                {showNotice ? 'Hide licences' : 'Licences and notices'}
              </Button>
            </div>
            {verify && (
              <Notice tone={verify.ok ? 'ok' : 'danger'} title={verify.ok ? 'All files match what was imported' : 'Some files differ from what was imported'}>
                {verify.ok
                  ? `${verify.items.length} files checked.`
                  : verify.items
                      .filter((i) => i.state !== 'ok')
                      .map((i) => `${i.name}: ${i.state}`)
                      .join('; ')}
              </Notice>
            )}
          </div>
        ) : (
          <p className="muted" style={{ margin: 0 }}>
            Nothing has been imported yet. Profiles run from the Zapret folder in Settings ({bundle?.settingsZapretDir ?? '...'}) until you import.
          </p>
        )}
        {showNotice && bundle && (
          <pre className="log" style={{ marginTop: 12, whiteSpace: 'pre-wrap' }} aria-label="Licences and notices">
            {bundle.notice}
          </pre>
        )}
      </Card>

      <Card title={record ? 'Update from a folder' : 'Import Zapret from a folder'} icon={FolderOpen}>
        <div className="stack">
          <Field label="Zapret folder" htmlFor="zf-source" hint="The folder that contains binaries\windows-x86_64\winws.exe (or that binaries folder itself).">
            <div className="btn-row">
              <input id="zf-source" className="input" style={{ flex: 1 }} value={source} onChange={(e) => setSource(e.target.value)} spellCheck={false} />
              <AsyncButton
                icon={FolderOpen}
                disabled={info.safeMode}
                title={info.safeMode ? 'Safe mode: no dialogs; type the folder instead' : undefined}
                onRun={() =>
                  run('Browse', async () => {
                    const dir = await invoke('zapret:browseFolder')
                    if (dir) {
                      setSource(dir)
                      await check(dir)
                    }
                  })
                }
              >
                Browse
              </AsyncButton>
              <AsyncButton variant="primary" disabled={source.trim() === ''} onRun={() => check(source)}>
                Check folder
              </AsyncButton>
            </div>
          </Field>

          {plan && summary && (
            <div className="stack">
              {plan.problems.map((p) => (
                <Notice key={p} tone="danger" title="Cannot import">
                  {p}
                </Notice>
              ))}
              {plan.files.length > 0 && (
                <>
                  <p className="muted" style={{ margin: 0 }}>
                    {summary.sentence} Compare the hashes with the files you expect before confirming.
                  </p>
                  <PlanTable plan={plan} />
                  {plan.skipped.length > 0 && (
                    <p className="faint small" style={{ margin: 0 }}>
                      Left out: {plan.skipped.map((s) => `${s.name} (${s.reason})`).join(', ')}
                    </p>
                  )}
                  {bypassBusy && (
                    <Notice tone="warn" title="The bypass is running">
                      Stop it before importing: its files cannot be replaced while winws runs from them.
                    </Notice>
                  )}
                  <CheckRow
                    label="These are the files from my Zapret folder"
                    desc="I looked at the names, sizes and SHA-256 values above."
                    checked={ticked}
                    onChange={setTicked}
                  />
                  <div className="btn-row">
                    <AsyncButton
                      variant="primary"
                      icon={PackageCheck}
                      disabled={!canConfirmImport(plan, ticked) || bypassBusy}
                      onRun={() =>
                        run('Import', async () => {
                          const r = await invoke('zapret:import', plan.sourceDir, confirmationOf(plan))
                          setJustImported(r.changed ? `Copied ${r.record.files.length} files. ${r.next}` : r.next)
                          setPlan(null)
                          setTicked(false)
                          await reload()
                        })
                      }
                    >
                      Confirm and copy {summary.toCopy} file{summary.toCopy === 1 ? '' : 's'}
                    </AsyncButton>
                  </div>
                </>
              )}
            </div>
          )}

          {justImported && (
            <Notice tone="ok" title="Import finished">
              {justImported}
            </Notice>
          )}
          {justImported && (
            <div className="btn-row">
              <AsyncButton
                disabled={info.safeMode}
                title={info.safeMode ? 'Safe mode: helper setup is disabled' : 'One admin prompt'}
                onRun={() => run('Set up admin helper', () => invoke('helper:install'), 'Admin helper set up again')}
              >
                Set up admin helper again
              </AsyncButton>
            </div>
          )}
        </div>
      </Card>
    </div>
  )
}
