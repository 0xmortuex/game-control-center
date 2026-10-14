import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Power, RotateCcw } from 'lucide-react'
import { STARTUP_SOURCE_LABELS, type StartupEntry, type StartupImpact, type StartupList } from '../../../shared/extras'
import { invoke } from '../api'
import { errorMessage } from '../errors'
import { useApp } from '../state'
import { AsyncButton, Badge, Button, Card, Modal, Notice, Spinner, Switch } from '../components/ui'
import './startup.css'

const IMPACT_LABEL: Record<StartupImpact, string> = { high: 'Usually high', medium: 'Usually medium', low: 'Usually low', unknown: 'No hint' }
const IMPACT_TONE: Record<StartupImpact, 'default' | 'warn' | 'accent'> = { high: 'warn', medium: 'accent', low: 'default', unknown: 'default' }

function when(iso: string): string {
  return new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
}

export function StartupTool({ active }: { active: boolean }): ReactNode {
  const { run } = useApp()
  const [list, setList] = useState<StartupList | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmSelf, setConfirmSelf] = useState<StartupEntry | null>(null)

  const load = useCallback(async () => {
    try {
      setList(await invoke('startup:list'))
      setError(null)
    } catch (err) {
      setError(errorMessage(err))
    }
  }, [])
  useEffect(() => {
    if (active && list === null && error === null) void load()
  }, [active, list, error, load])

  const set = async (entry: StartupEntry, enabled: boolean): Promise<void> => {
    const next = await run(`${enabled ? 'Turn on' : 'Turn off'} ${entry.name}`, () => invoke('startup:set', entry.id, enabled))
    if (next) setList(next)
  }

  if (error) {
    return (
      <Notice tone="danger" title="The start-up list could not be read">
        {error}
        <div className="btn-row" style={{ marginTop: 10 }}>
          <Button onClick={() => void load()}>Try again</Button>
        </div>
      </Notice>
    )
  }
  if (!list) return <Spinner label="Reading the start-up entries" />

  const enabledCount = list.entries.filter((e) => e.enabled).length
  const recent = list.changes.filter((c) => !c.undone).slice(0, 8)

  return (
    <div className="stack">
      <Notice tone="info" title="What this does">
        Windows starts these programs when you sign in. Turning one off here is exactly what Task Manager does (it only flips the Startup apps switch): nothing is deleted, the program stays installed, and every change below can be undone with one click. The hint column is a rough guide from a built-in list; nothing is measured, so no start-up time is promised.
      </Notice>
      {list.safeMode && <Notice tone="warn">Safe mode: this is a made-up list and changes stay inside the app. Your real start-up entries are not read or changed.</Notice>}
      {list.problems.length > 0 && (
        <Notice tone="warn" title="Some entries could not be read">
          <ul className="startup-problems">
            {list.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </Notice>
      )}
      <Card
        title={`Start-up entries (${enabledCount} of ${list.entries.length} on)`}
        icon={Power}
        actions={
          <Button size="small" onClick={() => void load()}>
            Refresh
          </Button>
        }
      >
        {list.entries.length === 0 ? (
          <p className="muted small" style={{ margin: 0 }}>
            Nothing starts with Windows from the places this page reads.
          </p>
        ) : (
          <table className="table startup-table">
            <thead>
              <tr>
                <th scope="col">Program</th>
                <th scope="col">Publisher</th>
                <th scope="col">Impact hint</th>
                <th scope="col">On</th>
              </tr>
            </thead>
            <tbody>
              {list.entries.map((e) => (
                <tr key={e.id} className={e.enabled ? undefined : 'startup-off'}>
                  <th scope="row">
                    <div className="startup-name">
                      {e.name}
                      {e.isSelf && <Badge tone="accent">This app</Badge>}
                    </div>
                    <div className="startup-path mono small faint" title={e.command}>
                      {e.path ?? e.command}
                    </div>
                    <div className="small faint">{STARTUP_SOURCE_LABELS[e.source]}</div>
                  </th>
                  <td>{e.publisher ?? <span className="faint">unknown</span>}</td>
                  <td>
                    <span title={e.impactNote}>
                      <Badge tone={IMPACT_TONE[e.impact]}>{IMPACT_LABEL[e.impact]}</Badge>
                    </span>
                  </td>
                  <td>
                    <div title={e.readOnlyReason ?? undefined}>
                      <Switch
                        label={`${e.name} starts with Windows`}
                        checked={e.enabled}
                        disabled={!e.canChange}
                        onChange={(v) => {
                          if (e.isSelf && !v) setConfirmSelf(e)
                          else void set(e, v)
                        }}
                      />
                    </div>
                    {!e.canChange && <div className="small faint">needs admin</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <Card title="Recent changes" icon={RotateCcw}>
        {recent.length === 0 ? (
          <p className="muted small" style={{ margin: 0 }}>
            No change made from this page yet.
          </p>
        ) : (
          <ul className="startup-changes">
            {recent.map((c) => (
              <li key={c.id}>
                <span>
                  <strong>{c.name}</strong> <span className="muted small">{when(c.at)}</span>
                </span>
                <AsyncButton
                  size="small"
                  onRun={async () => {
                    const next = await run('Undo start-up change', () => invoke('startup:undo', c.id), `${c.name} is back as it was`)
                    if (next) setList(next)
                  }}
                >
                  Undo
                </AsyncButton>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {confirmSelf && (
        <Modal
          title="Stop Game Control Center starting with Windows?"
          onClose={() => setConfirmSelf(null)}
          footer={
            <>
              <Button onClick={() => setConfirmSelf(null)}>Keep it</Button>
              <AsyncButton
                variant="primary"
                onRun={async () => {
                  const entry = confirmSelf
                  setConfirmSelf(null)
                  await set(entry, false)
                }}
              >
                Turn it off
              </AsyncButton>
            </>
          }
        >
          <p style={{ margin: 0 }}>
            Games are then only recognised, and bypass, boost and the overlay only start for them, after you open this app yourself. You can turn it back on here at any time.
          </p>
        </Modal>
      )}
    </div>
  )
}
