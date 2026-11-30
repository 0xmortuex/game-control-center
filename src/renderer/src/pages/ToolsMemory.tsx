import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { MemoryStick, Scissors } from 'lucide-react'
import type { MemoryProcess, MemorySnapshot, TrimResult } from '../../../shared/tools'
import { errorMessage, invoke } from '../api'
import { useApp } from '../state'
import { AsyncButton, Button, Card, Modal, Notice, Spinner } from '../components/ui'
import { useI18n } from '../i18n'
import { bytes, count, emphasize } from './tools-format'

const REFRESH_MS = 3000

function Meter({ label, value, of, explain }: { label: string; value: number; of: number; explain: string }): ReactNode {
  const { t, fmt } = useI18n()
  const share = of > 0 ? Math.min(100, (value / of) * 100) : 0
  return (
    <div className="tools-meter">
      <div className="row between">
        <span>{label}</span>
        <strong>
          {bytes(fmt, value)} <span className="small muted">{t('tools.mem.of', { total: bytes(fmt, of) })}</span>
        </strong>
      </div>
      <div className="tools-meter-bar" role="img" aria-label={t('tools.mem.meterAria', { label, value: bytes(fmt, value), total: bytes(fmt, of) })}>
        <span style={{ width: `${share}%` }} />
      </div>
      <div className="small muted">{explain}</div>
    </div>
  )
}

export function MemoryTool({ active }: { active: boolean }): ReactNode {
  const { t, fmt } = useI18n()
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
    const timer = setInterval(() => {
      if (!document.hidden) void refresh()
    }, REFRESH_MS)
    return () => clearInterval(timer)
  }, [refresh, paused, active])

  // A ticked process that is gone or now protected is un-ticked.
  const rows: MemoryProcess[] = useMemo(() => snap?.processes ?? [], [snap])
  const live = useMemo(() => new Map(rows.filter((p) => p.protectedReason === null).map((p) => [p.pid, p.name])), [rows])
  const chosen = useMemo(() => [...ticked].filter(([pid, name]) => live.get(pid) === name), [ticked, live])
  const chosenBytes = useMemo(() => chosen.reduce((s, [pid]) => s + (rows.find((r) => r.pid === pid)?.workingSetBytes ?? 0), 0), [chosen, rows])

  const procs = t('tools.processes', { count: chosen.length, n: count(fmt, chosen.length) })

  const doTrim = async (): Promise<void> => {
    setConfirm(false)
    const r = await run(t('tools.mem.run'), () => invoke('tools:trim', chosen.map(([pid, name]) => ({ pid, name }))))
    if (r) {
      setResult(r)
      setTicked(new Map())
      await refresh()
    }
  }

  return (
    <div className="stack">
      <Notice tone="info">
        {t('tools.mem.honest')} {t('tools.mem.nothingAuto')}
      </Notice>
      {error && <Notice tone="danger">{error}</Notice>}
      {!snap && !error && (
        <div className="row">
          <Spinner /> <span className="muted">{t('tools.mem.reading')}</span>
        </div>
      )}
      {snap && (
        <>
          <Card title={t('tools.mem.nowTitle')} icon={MemoryStick} actions={<Button size="small" variant="ghost" onClick={() => setPaused(!paused)}>{paused ? t('tools.mem.resume') : t('tools.mem.pause')}</Button>}>
            <div className="grid cols-2">
              <Meter label={t('tools.mem.inUse')} value={snap.totalBytes - snap.availableBytes} of={snap.totalBytes} explain={t('tools.mem.inUseExplain', { available: bytes(fmt, snap.availableBytes) })} />
              <Meter label={t('tools.mem.committed')} value={snap.committedBytes} of={snap.commitLimitBytes} explain={t('tools.mem.committedExplain')} />
            </div>
            <div className="small muted" style={{ marginTop: 10 }}>
              {t('tools.mem.cache', { size: bytes(fmt, snap.cacheBytes) })} {t('tools.mem.updated', { time: fmt.time(snap.at, { hour: 'numeric', minute: '2-digit', second: '2-digit' }) })}
            </div>
          </Card>

          <Card
            title={t('tools.mem.listTitle')}
            actions={
              <Button variant="primary" size="small" icon={Scissors} disabled={chosen.length === 0 || info.safeMode} onClick={() => setConfirm(true)}>
                {chosen.length > 0 ? t('tools.mem.trimSelectedCount', { n: count(fmt, chosen.length) }) : t('tools.mem.trimSelected')}
              </Button>
            }
          >
            <div className="small muted" style={{ marginBottom: 8 }}>
              {t('tools.mem.listHelp', { shown: count(fmt, rows.length), total: count(fmt, snap.processCount) })}
              {info.safeMode && ` ${t('tools.mem.safeOff')}`}
            </div>
            <table className="table tools-table">
              <thead>
                <tr>
                  <th className="tools-check" />
                  <th>{t('tools.program')}</th>
                  <th className="num">{t('tools.mem.colPid')}</th>
                  <th className="num">{t('tools.mem.colWorkingSet')}</th>
                  <th className="num">{t('tools.mem.colPrivate')}</th>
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
                          aria-label={t('tools.mem.select', { name: p.name, pid: p.pid })}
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
                        {p.protectedReason && <div className="small muted">{t('tools.mem.protected', { reason: p.protectedReason })}</div>}
                      </td>
                      <td className="num">{p.pid}</td>
                      <td className="num">{p.workingSetBytes === null ? t('tools.mem.notReadable') : bytes(fmt, p.workingSetBytes)}</td>
                      <td className="num">{p.privateBytes === null ? '-' : bytes(fmt, p.privateBytes)}</td>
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
          title={t('tools.mem.confirmTitle')}
          onClose={() => setConfirm(false)}
          footer={
            <>
              <Button onClick={() => setConfirm(false)}>{t('tools.cancel')}</Button>
              <AsyncButton variant="primary" onRun={doTrim}>
                {t('tools.mem.confirmButton', { processes: procs })}
              </AsyncButton>
            </>
          }
        >
          <div className="stack">
            <p>{emphasize(t('tools.mem.confirmBody', { processes: procs, size: bytes(fmt, chosenBytes) }), procs)}</p>
            <p className="small">{chosen.map(([pid, name]) => `${name} (${pid})`).join(', ')}</p>
            <p className="small muted">{t('tools.mem.honest')}</p>
          </div>
        </Modal>
      )}
      {result && (
        <Modal title={t('tools.mem.doneTitle')} onClose={() => setResult(null)} footer={<Button variant="primary" onClick={() => setResult(null)}>{t('tools.close')}</Button>}>
          <div className="stack">
            <p>{emphasize(t('tools.mem.doneBody', { size: bytes(fmt, result.freedBytes) }), bytes(fmt, result.freedBytes))}</p>
            <table className="table tools-table">
              <thead>
                <tr>
                  <th>{t('tools.program')}</th>
                  <th className="num">{t('tools.mem.colBefore')}</th>
                  <th className="num">{t('tools.mem.colAfter')}</th>
                </tr>
              </thead>
              <tbody>
                {result.items.map((i) => (
                  <tr key={i.pid}>
                    <td>
                      {i.name} <span className="small muted">({i.pid})</span>
                      {!i.ok && <div className="small tools-problem">{i.error}</div>}
                    </td>
                    <td className="num">{i.ok ? bytes(fmt, i.beforeBytes) : '-'}</td>
                    <td className="num">{i.ok ? bytes(fmt, i.afterBytes) : '-'}</td>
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
