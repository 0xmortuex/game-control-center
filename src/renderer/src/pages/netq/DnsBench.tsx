import { useEffect, useState, type ReactNode } from 'react'
import { Gauge } from 'lucide-react'
import type { AdapterDns, DnsPresetId } from '../../../../shared/types'
import type { DnsBenchResult, DnsBenchRow } from '../../../../shared/netq'
import { invoke } from '../../api'
import { AsyncButton, Badge, Card, Field, Notice } from '../../components/ui'
import { useI18n } from '../../i18n'
import { useApp } from '../../state'
import type { Translate } from '../../../../shared/i18n'
import { msText } from '../network-logic'
import './netq.css'

/** Product names stay as they are; the provider's own (DHCP) DNS is worded per language. */
function presetLabel(id: DnsPresetId, t: Translate): string {
  return id === 'isp' ? t('network.dns.ispDefault') : { cloudflare: 'Cloudflare', google: 'Google', quad9: 'Quad9' }[id]
}

/** Ranks the DNS presets from this PC, then hands the chosen one to the existing DNS apply path. */
export function DnsBenchCard(): ReactNode {
  const { run, info, status } = useApp()
  const i18n = useI18n()
  const { t, fmt } = i18n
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
    const label = presetLabel(row.presetId, t)
    await run(t('network.dns.setRun', { preset: label }), () => invoke('network:setDns', adapterIndex, row.presetId as DnsPresetId), t('network.dns.setDone', { adapter: adapter?.alias ?? t('network.bench.adapter'), preset: label }))
    setAdapters(await invoke('network:dns'))
  }

  return (
    <Card title={t('network.bench.title')} icon={Gauge} className="span-all">
      <div className="stack">
        <p className="muted small" style={{ margin: 0 }}>
          {t('network.bench.intro')}
        </p>
        <div className="btn-row">
          <AsyncButton variant="primary" icon={Gauge} onRun={async () => setResult((await run(t('network.bench.title'), () => invoke('netq:dnsBench'))) ?? result)}>
            {result ? t('network.bench.again') : t('network.bench.run')}
          </AsyncButton>
          <span className="faint small">{t('network.bench.duration')}</span>
        </div>
        {result && (
          <>
            <Notice tone="info">
              {result.caveat} {t('network.bench.measured', { time: fmt.time(result.at, { hour: '2-digit', minute: '2-digit', second: '2-digit' }), names: result.names.length, runs: result.runs })}
            </Notice>
            <table className="table" aria-label={t('network.bench.tableAria')}>
              <thead>
                <tr>
                  <th>#</th>
                  <th>{t('network.bench.colDns')}</th>
                  <th>{t('network.bench.colMedian')}</th>
                  <th>{t('network.bench.colAvg')}</th>
                  <th>{t('network.bench.colP95')}</th>
                  <th>{t('network.bench.colAnswered')}</th>
                  <th>{t('network.bench.colUse')}</th>
                </tr>
              </thead>
              <tbody>
                {result.rows.map((r) => (
                  <tr key={r.id}>
                    <td>{r.rank ?? '-'}</td>
                    <td>
                      <div style={{ fontWeight: 600 }}>{r.label}</div>
                      <div className="faint small mono">{r.servers.length ? r.servers.join(', ') : t('network.bench.unknownServers')}</div>
                      {r.note && <div className="faint small">{r.note}</div>}
                    </td>
                    <td>{msText(r.median, i18n, 1)}</td>
                    <td>{msText(r.avg, i18n, 1)}</td>
                    <td>{msText(r.p95, i18n, 1)}</td>
                    <td>
                      {t('network.bench.answered', { ok: r.ok, total: r.ok + r.failed })}
                      {r.failed > 0 && (
                        <>
                          {' '}
                          <Badge tone="warn">{t('network.bench.failed', { count: r.failed })}</Badge>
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
                              ? t('network.bench.safeMode')
                              : helperMissing
                                ? t('network.bench.needsHelper')
                                : t('network.bench.setTitle', { adapter: adapter?.alias ?? t('network.bench.theAdapter'), preset: r.label })
                          }
                          onRun={() => use(r)}
                        >
                          {t('network.bench.use')}
                        </AsyncButton>
                      ) : (
                        <span className="faint small">{r.presetId === null ? t('network.bench.notPreset') : t('network.bench.notMeasured')}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Field label={t('network.bench.applyTo')} htmlFor="nq-adapter" hint={t('network.bench.applyHint')}>
              <select id="nq-adapter" className="input" value={adapterIndex ?? ''} onChange={(e) => setAdapterIndex(Number(e.target.value))} disabled={!adapters || adapters.length === 0}>
                {(adapters ?? []).map((a) => (
                  <option key={a.interfaceIndex} value={a.interfaceIndex}>
                    {t('network.bench.option', { adapter: a.alias, servers: a.servers.join(', ') || t('network.bench.noServers') })}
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
