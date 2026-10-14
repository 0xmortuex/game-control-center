import { useEffect, useState, type ReactNode } from 'react'
import { Archive, FolderOpen, Trash2 } from 'lucide-react'
import type { BlackBoxSnapshot } from '../../../shared/blackbox'
import { errorMessage, invoke } from '../api'
import { useApp } from '../state'
import { AsyncButton, Button, Card, Field, Modal, Notice, SwitchRow } from './ui'

const DAYS = [30, 90, 180, 365]
const MEGABYTES = [100, 200, 500, 1000]

function mb(bytes: number): string {
  return `${(bytes / 1048576).toFixed(1)} MB`
}

/** Settings card for the PC Black Box: on/off, how long to keep, the folder, and clearing it. */
export function BlackBoxSettingsCard(): ReactNode {
  const { run } = useApp()
  const [snap, setSnap] = useState<BlackBoxSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)

  useEffect(() => {
    let alive = true
    invoke('blackbox:get').then(
      (s) => alive && setSnap(s),
      (e: unknown) => alive && setError(errorMessage(e))
    )
    return () => {
      alive = false
    }
  }, [])

  const set = (patch: Parameters<typeof invoke<'blackbox:set'>>[1]): Promise<void> => run('Save', async () => setSnap(await invoke('blackbox:set', patch)))
  const s = snap?.settings

  return (
    <Card title="PC Black Box" icon={Archive}>
      <div className="stack">
        <p className="muted small" style={{ margin: 0 }}>
          A private timeline of what happened on this PC while you played: games starting and ending, changes the app made and put back, network checks, Windows updates. It is a plain folder of text files, kept only on this PC. No network, no screen or keyboard capture, no web page content. You can delete the folder at any time.
        </p>
        {error && <Notice tone="danger">{error}</Notice>}
        {snap?.loadError && (
          <Notice tone="danger" title="The settings file could not be used">
            {snap.loadError}
            <div className="btn-row" style={{ marginTop: 10 }}>
              <AsyncButton onRun={() => run('Black Box', async () => setSnap(await invoke('blackbox:resetBroken')), 'Started with the defaults; the old file was kept as a copy.')}>
                Keep a copy and start fresh
              </AsyncButton>
            </div>
          </Notice>
        )}
        {snap?.writeProblem && (
          <Notice tone="warn" title="An event could not be written">
            {snap.writeProblem}
          </Notice>
        )}
        {s && snap && (
          <>
            <SwitchRow title="Record the timeline" desc="Off stops new events; what is already recorded stays until you clear it." checked={s.enabled} onChange={(enabled) => void set({ enabled })} />
            <div className="grid cols-2">
              <Field label="Keep events for" htmlFor="bb-days">
                <select id="bb-days" className="input" value={s.retentionDays} onChange={(e) => void set({ retentionDays: Number(e.target.value) })}>
                  {[...new Set([...DAYS, s.retentionDays])]
                    .sort((a, b) => a - b)
                    .map((d) => (
                      <option key={d} value={d}>
                        {d} days
                      </option>
                    ))}
                </select>
              </Field>
              <Field label="At most" htmlFor="bb-mb" hint="The oldest days are deleted first when either limit is reached.">
                <select id="bb-mb" className="input" value={s.maxMegabytes} onChange={(e) => void set({ maxMegabytes: Number(e.target.value) })}>
                  {[...new Set([...MEGABYTES, s.maxMegabytes])]
                    .sort((a, b) => a - b)
                    .map((m) => (
                      <option key={m} value={m}>
                        {m} MB
                      </option>
                    ))}
                </select>
              </Field>
            </div>
            <p className="faint small" style={{ margin: 0 }}>
              {snap.files} day file(s), {mb(snap.bytes)}
              {snap.oldestDay ? `, from ${snap.oldestDay}` : ''}. Folder: <span className="mono">{snap.dir}</span>
            </p>
            <div className="btn-row">
              <AsyncButton icon={FolderOpen} disabled={snap.safeMode} onRun={() => run('Open folder', () => invoke('blackbox:openFolder'))}>
                Open the folder
              </AsyncButton>
              <Button variant="danger" icon={Trash2} disabled={snap.files === 0} onClick={() => setConfirmClear(true)}>
                Clear the Black Box
              </Button>
            </div>
          </>
        )}
      </div>
      {confirmClear && snap && (
        <Modal
          title="Clear the Black Box?"
          onClose={() => setConfirmClear(false)}
          footer={
            <>
              <Button onClick={() => setConfirmClear(false)}>Keep it</Button>
              <AsyncButton
                variant="danger"
                onRun={() =>
                  run('Clear the Black Box', async () => {
                    setSnap(await invoke('blackbox:clear'))
                    setConfirmClear(false)
                  })
                }
              >
                Delete {snap.files} day file(s)
              </AsyncButton>
            </>
          }
        >
          <p style={{ margin: 0 }}>
            This deletes the recorded timeline ({mb(snap.bytes)}) from this PC. It cannot be undone. Your play history and the change history are separate and are not touched.
          </p>
        </Modal>
      )}
    </Card>
  )
}
