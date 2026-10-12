import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { MemoryStick, Scissors } from 'lucide-react'
import type { MemoryProcess, MemorySnapshot, TrimResult } from '../../../shared/tools'
import { errorMessage, invoke } from '../api'
import { useApp } from '../state'
import { AsyncButton, Button, Card, Modal, Notice, Spinner } from '../components/ui'
import { bytes, count, plural } from './tools-format'

export const TRIM_HONEST_TEXT = 'Windows already manages memory. Trimming frees RAM now, but those apps may be slower for a moment while they reload; it does not raise FPS.'
const REFRESH_MS = 3000

function Meter({ label, value, of, explain }: { label: string; value: number; of: number; explain: string }): ReactNode {
  const share = of > 0 ? Math.min(100, (value / of) * 100) : 0
  return (
    <div className="tools-meter">
      <div className="row between">
        <span>{label}</span>
        <strong>
          {bytes(value)} <span className="small muted">of {bytes(of)}</span>
        </strong>
      </div>
      <div className="tools-meter-bar" role="img" aria-label={`${label}: ${bytes(value)} of ${bytes(of)}`}>
        <span style={{ width: `${share}%` }} />
      </div>
      <div className="small muted">{explain}</div>
    </div>
  )
}

export function MemoryTool({ active }: { active: boolean }): ReactNode {
  const { run, info } = useApp()
  const [snap, setSnap] = useState<MemorySnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [ticked, setTicked] = useState<Map<number, string>>(new Map())
  const [confirm, setConfirm] = useState(false)
  const [result, setResult] = useState<TrimResult | null>(null)
  const [paused, setPaused] = useState(false)
  const busy = useRef(false)

  const refresh = useCallback(async () => {
    if (busy.current) return
    busy.current = true
    try {
      setSnap(await invoke('tools:memory'))
      setError(null)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      busy.current = false
    }
  }, [])

  useEffect(() => {
    if (!active) return
    void refresh()
    if (paused) return
    const t = setInterval(() => {
      if (!document.hidden) void refresh()
    }, REFRESH_MS)
    return () => clearInterval(t)
  }, [refresh, paused, active])

  // A ticked process that is gone or now protected is un-ticked.
  const rows: MemoryProcess[] = useMemo(() => snap?.processes ?? [], [snap])
  const live = useMemo(() => new Map(rows.filter((p) => p.protectedReason === null).map((p) => [p.pid, p.name])), [rows])
  const chosen = useMemo(() => [...ticked].filter(([pid, name]) => live.get(pid) === name), [ticked, live])
  const chosenBytes = useMemo(() => chosen.reduce((s, [pid]) => s + (rows.find((r) => r.pid === pid)?.workingSetBytes ?? 0), 0), [chosen, rows])

  const doTrim = async (): Promise<void> => {
    setConfirm(false)
    const r = await run('Trim working sets', () => invoke('tools:trim', chosen.map(([pid, name]) => ({ pid, name }))))
    if (r) {
      setResult(r)
      setTicked(new Map())
      await refresh()
    }
  }

  return (
    <div className="stack">
      <Notice tone="info">
        {TRIM_HONEST_TEXT} Nothing here runs by itself: no schedule, no automatic trimming, no standby-list purge. Protected programs (Windows, security, drivers, anti-cheat and your games) cannot be ticked.
      </Notice>
      {error && <Notice tone="danger">{error}</Notice>}
      {!snap && !error && (
        <div className="row">
          <Spinner /> <span className="muted">Reading memory</span>
        </div>
      )}
      {snap && (
        <>
          <Card title="Memory now" icon={MemoryStick} actions={<Button size="small" variant="ghost" onClick={() => setPaused(!paused)}>{paused ? 'Resume live updates' : 'Pause live updates'}</Button>}>
            <div className="grid cols-2">
              <Meter label="In use" value={snap.totalBytes - snap.availableBytes} of={snap.totalBytes} explain={`${bytes(snap.availableBytes)} is available: free memory plus cached data Windows can reuse at once.`} />
              <Meter label="Committed" value={snap.committedBytes} of={snap.commitLimitBytes} explain="Memory that programs have asked Windows to promise them (RAM plus the page file). Running near the limit is what causes out-of-memory errors." />
            </div>
            <div className="small muted" style={{ marginTop: 10 }}>
              System cache: {bytes(snap.cacheBytes)}. Windows keeps recently used files here so they open fast and hands it back the moment a program needs RAM; a large cache is normal and is not wasted memory.
              Updated {new Date(snap.at).toLocaleTimeString()}.
            </div>
          </Card>

          <Card
            title="Programs by memory"
            actions={
              <Button variant="primary" size="small" icon={Scissors} disabled={chosen.length === 0 || info.safeMode} onClick={() => setConfirm(true)}>
                Trim selected apps...{chosen.length > 0 ? ` (${chosen.length})` : ''}
              </Button>
            }
          >
            <div className="small muted" style={{ marginBottom: 8 }}>
              Working set is the RAM a program holds right now. Private bytes is what only that program uses. Showing the biggest {count(rows.length)} of {count(snap.processCount)} processes.
              {info.safeMode && ' Safe mode: trimming is switched off.'}
            </div>
            <table className="table tools-table">
              <thead>
                <tr>
                  <th className="tools-check" />
                  <th>Program</th>
                  <th className="num">PID</th>
                  <th className="num">Working set</th>
                  <th className="num">Private bytes</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((p) => {
                  const id = `mem-${p.pid}`
                  return (
                    <tr key={p.pid}>
                      <td className="tools-check">
                        <input
                          id={id}
                          type="checkbox"
                          disabled={p.protectedReason !== null}
                          checked={ticked.get(p.pid) === p.name}
                          aria-label={`Select ${p.name} (${p.pid})`}
                          onChange={(e) =>
                            setTicked((m) => {
                              const n = new Map(m)
                              if (e.target.checked) n.set(p.pid, p.name)
                              else n.delete(p.pid)
                              return n
                            })
                          }
                        />
                      </td>
                      <td>
                        <label htmlFor={id}>{p.name}</label>
                        {p.protectedReason && <div className="small muted">Protected: {p.protectedReason}</div>}
                      </td>
                      <td className="num">{p.pid}</td>
                      <td className="num">{p.workingSetBytes === null ? 'not readable' : bytes(p.workingSetBytes)}</td>
                      <td className="num">{p.privateBytes === null ? '-' : bytes(p.privateBytes)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </Card>
        </>
      )}

      {confirm && (
        <Modal
          title="Trim these apps?"
          onClose={() => setConfirm(false)}
          footer={
            <>
              <Button onClick={() => setConfirm(false)}>Cancel</Button>
              <AsyncButton variant="primary" onRun={doTrim}>
                Trim {plural(chosen.length, 'process', 'processes')}
              </AsyncButton>
            </>
          }
        >
          <div className="stack">
            <p>
              Ask Windows to move the memory of <strong>{plural(chosen.length, 'process', 'processes')}</strong> (holding {bytes(chosenBytes)} now) out of their working sets:
            </p>
            <p className="small">{chosen.map(([pid, name]) => `${name} (${pid})`).join(', ')}</p>
            <p className="small muted">{TRIM_HONEST_TEXT}</p>
          </div>
        </Modal>
      )}
      {result && (
        <Modal title="Trim finished" onClose={() => setResult(null)} footer={<Button variant="primary" onClick={() => setResult(null)}>Close</Button>}>
          <div className="stack">
            <p>
              Working sets dropped by <strong>{bytes(result.freedBytes)}</strong> in total, measured just after the trim. Programs pull what they need back in as they run, so this number shrinks again.
            </p>
            <table className="table tools-table">
              <thead>
                <tr>
                  <th>Program</th>
                  <th className="num">Before</th>
                  <th className="num">After</th>
                </tr>
              </thead>
              <tbody>
                {result.items.map((i) => (
                  <tr key={i.pid}>
                    <td>
                      {i.name} <span className="small muted">({i.pid})</span>
                      {!i.ok && <div className="small tools-problem">{i.error}</div>}
                    </td>
                    <td className="num">{i.ok ? bytes(i.beforeBytes) : '-'}</td>
                    <td className="num">{i.ok ? bytes(i.afterBytes) : '-'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Modal>
      )}
    </div>
  )
}
