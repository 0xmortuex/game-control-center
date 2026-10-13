import { useEffect, useState, type ReactNode } from 'react'
import { Gauge } from 'lucide-react'
import type { AdapterDns, DnsPresetId } from '../../../../shared/types'
import type { DnsBenchResult, DnsBenchRow } from '../../../../shared/netq'
import { invoke } from '../../api'
import { AsyncButton, Badge, Card, Field, Notice } from '../../components/ui'
import { ms } from '../../format'
import { useApp } from '../../state'
import './netq.css'

const PRESET_LABEL: Record<DnsPresetId, string> = { cloudflare: 'Cloudflare', google: 'Google', quad9: 'Quad9', isp: 'ISP default' }

/** Ranks the DNS presets from this PC, then hands the chosen one to the existing DNS apply path. */
export function DnsBenchCard(): ReactNode {
  const { run, info, status } = useApp()
  const [result, setResult] = useState<DnsBenchResult | null>(null)
  const [adapters, setAdapters] = useState<AdapterDns[] | null>(null)
  const [adapterIndex, setAdapterIndex] = useState<number | null>(null)

  useEffect(() => {
    let alive = true
    invoke('network:dns').then(
      (a) => {
        if (!alive) return
        setAdapters(a)
        setAdapterIndex((cur) => cur ?? a[0]?.interfaceIndex ?? null)
      },
      () => alive && setAdapters([])
    )
    return () => {
      alive = false
    }
  }, [])

  const helperMissing = status.helper.state === 'not-installed'
  const applyBlocked = helperMissing || info.safeMode
  const adapter = adapters?.find((a) => a.interfaceIndex === adapterIndex) ?? null

  const use = async (row: DnsBenchRow): Promise<void> => {
    if (row.presetId === null || adapterIndex === null) return
    const label = PRESET_LABEL[row.presetId]
    await run(`DNS ${label}`, () => invoke('network:setDns', adapterIndex, row.presetId as DnsPresetId), `${adapter?.alias ?? 'Adapter'}: ${label}`)
    setAdapters(await invoke('network:dns'))
  }

  return (
    <Card title="DNS benchmark" icon={Gauge} className="span-all">
      <div className="stack">
        <p className="muted small" style={{ margin: 0 }}>
          Asks each DNS server for ten popular names, three times, and times the answers. It talks to the servers directly and changes nothing on this PC. The results are from this PC, over this connection, right now: run it again at another time or on another network and the order can change.
        </p>
        <div className="btn-row">
          <AsyncButton variant="primary" icon={Gauge} onRun={async () => setResult((await run('DNS benchmark', () => invoke('netq:dnsBench'))) ?? result)}>
            {result ? 'Run it again' : 'Run the benchmark'}
          </AsyncButton>
          <span className="faint small">Takes about 10 to 30 seconds.</span>
        </div>
        {result && (
          <>
            <Notice tone="info">
              {result.caveat} Measured {new Date(result.at).toLocaleTimeString()}; {result.names.length} names x {result.runs} runs per server.
            </Notice>
            <table className="table" aria-label="DNS benchmark results">
              <thead>
                <tr>
                  <th>#</th>
                  <th>DNS</th>
                  <th>Typical (median)</th>
                  <th>Average</th>
                  <th>Slowest 5%</th>
                  <th>Answered</th>
                  <th>Use</th>
                </tr>
              </thead>
              <tbody>
                {result.rows.map((r) => (
                  <tr key={r.id}>
                    <td>{r.rank ?? '-'}</td>
                    <td>
                      <div style={{ fontWeight: 600 }}>{r.label}</div>
                      <div className="faint small mono">{r.servers.length ? r.servers.join(', ') : 'unknown'}</div>
                      {r.note && <div className="faint small">{r.note}</div>}
                    </td>
                    <td>{ms(r.median, 1)}</td>
                    <td>{ms(r.avg, 1)}</td>
                    <td>{ms(r.p95, 1)}</td>
                    <td>
                      {r.ok} of {r.ok + r.failed}
                      {r.failed > 0 && (
                        <>
                          {' '}
                          <Badge tone="warn">{r.failed} failed</Badge>
                        </>
                      )}
                    </td>
                    <td>
                      {r.presetId !== null && r.median !== null ? (
                        <AsyncButton
                          size="small"
                          disabled={applyBlocked || adapterIndex === null}
                          title={
                            info.safeMode
                              ? 'Safe mode: DNS is not changed.'
                              : helperMissing
                                ? 'Changing DNS needs the admin helper (Settings).'
                                : `Set ${adapter?.alias ?? 'the adapter'} to ${r.label}. The original DNS is saved first and can be restored.`
                          }
                          onRun={() => use(r)}
                        >
                          Use this preset
                        </AsyncButton>
                      ) : (
                        <span className="faint small">{r.presetId === null ? 'Not a preset' : 'Not measured'}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Field label="Apply to adapter" htmlFor="nq-adapter" hint="Uses the same DNS switch as the card above, including its saved original and the Restore button.">
              <select id="nq-adapter" className="input" value={adapterIndex ?? ''} onChange={(e) => setAdapterIndex(Number(e.target.value))} disabled={!adapters || adapters.length === 0}>
                {(adapters ?? []).map((a) => (
                  <option key={a.interfaceIndex} value={a.interfaceIndex}>
                    {a.alias} ({a.servers.join(', ') || 'no servers'})
                  </option>
                ))}
              </select>
            </Field>
          </>
        )}
      </div>
    </Card>
  )
}
