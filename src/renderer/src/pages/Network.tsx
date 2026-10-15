import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Activity, Globe, Plus, RefreshCw, Trash, Undo2 } from 'lucide-react'
import type { AdapterDns, DnsPresetId } from '../../../shared/types'
import { invoke } from '../api'
import { useApp } from '../state'
import { useNetworkSamples } from '../hooks'
import { AsyncButton, Badge, Button, Card, Field, LatencyGraph, Notice, PageHead, Segmented, Spinner } from '../components/ui'
import { ms } from '../format'
import { Term } from '../components/Term'
// netq: begin (imports)
import { DnsBenchCard } from './netq/DnsBench'
import { DoctorTab } from './netq/Doctor'
import { QualityTab } from './netq/Quality'
import './netq/netq.css'
// netq: end (imports)
// isp: begin (imports)
import { IspReportTab } from './netq/IspReport'
// isp: end (imports)
import { WifiTab } from './netq/Wifi' // wifi
import { MAX_TARGETS, MAX_TARGET_LABEL, newPingTarget } from './network-logic'

const DNS_PRESETS: { id: DnsPresetId; label: string; servers: string }[] = [
  { id: 'cloudflare', label: 'Cloudflare', servers: '1.1.1.1, 1.0.0.1' },
  { id: 'google', label: 'Google', servers: '8.8.8.8, 8.8.4.4' },
  { id: 'quad9', label: 'Quad9', servers: '9.9.9.9, 149.112.112.112' },
  { id: 'isp', label: 'ISP default', servers: 'automatic (DHCP)' }
]

function DnsCard(): ReactNode {
  const { status, run, info } = useApp()
  const [adapters, setAdapters] = useState<AdapterDns[] | null>(null)
  const load = useCallback(async () => {
    setAdapters(null)
    const a = await run('Read DNS', () => invoke('network:dns'))
    setAdapters(a ?? [])
  }, [run])
  useEffect(() => {
    void load()
  }, [load])
  const helperMissing = status.helper.state === 'not-installed'

  return (
    <Card
      title="DNS servers"
      icon={Globe}
      className="span-all"
      actions={
        <>
          {status.dnsSnapshotAt && (
            <AsyncButton
              size="small"
              icon={Undo2}
              onRun={async () => {
                await run('Restore DNS', () => invoke('network:restoreDns'), 'DNS restored')
                await load()
              }}
            >
              Restore original DNS
            </AsyncButton>
          )}
          <AsyncButton size="small" variant="ghost" icon={RefreshCw} onRun={load}>
            Refresh
          </AsyncButton>
        </>
      }
    >
      <div className="stack">
        {helperMissing && !info.safeMode && <Notice tone="warn">Changing DNS needs the admin helper (Settings). Reading works without it.</Notice>}
        {status.dnsSnapshotAt && (
          <Notice tone="info">The app changed DNS on {new Date(status.dnsSnapshotAt).toLocaleString()}. "Restore original DNS" puts every adapter back the way it was before.</Notice>
        )}
        {adapters === null ? (
          <div className="row">
            <Spinner /> <span className="muted">Reading adapters</span>
          </div>
        ) : adapters.length === 0 ? (
          <div className="empty">No connected network adapters.</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Adapter</th>
                <th>DNS servers now</th>
                <th>Source</th>
                <th>Switch to</th>
              </tr>
            </thead>
            <tbody>
              {adapters.map((a) => (
                <tr key={a.interfaceIndex}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{a.alias}</div>
                    <div className="faint small">{a.description}</div>
                  </td>
                  <td className="mono small">{a.servers.length ? a.servers.join(', ') : '-'}</td>
                  <td>{a.isStatic ? <Badge tone="accent">Set by hand</Badge> : <Badge>Automatic</Badge>}</td>
                  <td>
                    <div className="btn-row">
                      {DNS_PRESETS.map((p) => (
                        <AsyncButton
                          key={p.id}
                          size="small"
                          title={p.servers}
                          disabled={helperMissing || info.safeMode}
                          onRun={async () => {
                            await run(`DNS ${p.label}`, () => invoke('network:setDns', a.interfaceIndex, p.id), `${a.alias}: ${p.label}`)
                            await load()
                          }}
                        >
                          {p.label}
                        </AsyncButton>
                      ))}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </Card>
  )
}

/** The original live-ping cards. They (and the overlay's ping) only run while this tab is mounted. */
function PingTab(): ReactNode {
  const { data, run } = useApp()
  const { targets, error } = useNetworkSamples()
  const [label, setLabel] = useState('')
  const [host, setHost] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const targetsCfg = data.settings.pingTargets

  const add = async (): Promise<void> => {
    const made = newPingTarget(label, host, targetsCfg)
    if (!made.ok) {
      setProblem(made.problem)
      return
    }
    setProblem(null)
    const saved = await run('Add target', () => invoke('settings:update', { pingTargets: [...targetsCfg, made.target] }), 'Target added')
    // Only a saved target empties the form; after a failure the person can correct what they typed.
    if (saved !== undefined) {
      setLabel('')
      setHost('')
    }
  }

  return (
    <>
      {error && <Notice tone="danger">{error}</Notice>}
      <div className="grid cols-2">
        {targets.map((t) => (
          <Card
            key={t.id}
            title={t.label}
            icon={Activity}
            actions={
              <>
                <span className="faint small mono">{t.host}</span>
                <Button
                  size="small"
                  variant="ghost"
                  iconOnly
                  icon={Trash}
                  aria-label={`Remove ${t.label}`}
                  title={targetsCfg.length <= 1 ? 'At least one target has to stay' : undefined}
                  disabled={targetsCfg.length <= 1}
                  onClick={() => void run('Remove target', () => invoke('settings:update', { pingTargets: targetsCfg.filter((x) => x.id !== t.id) }))}
                />
              </>
            }
          >
            <div className="stack">
              <div className="stat-row">
                <div className="stat">
                  <span className="label">Now</span>
                  <span className="value">{ms(t.stats.last)}</span>
                </div>
                <div className="stat">
                  <span className="label">Average</span>
                  <span className="value">{ms(t.stats.avg, 1)}</span>
                </div>
                <div className="stat">
                  <span className="label">
                    <Term id="jitter">Jitter</Term>
                  </span>
                  <span className="value">{ms(t.stats.jitter, 1)}</span>
                </div>
                <div className="stat">
                  <span className="label">
                    <Term id="packetLoss">Loss</Term>
                  </span>
                  <span className="value" style={{ color: t.stats.lossPercent > 0 ? 'var(--danger)' : undefined }}>
                    {t.stats.lossPercent.toFixed(1)}%
                  </span>
                </div>
              </div>
              <LatencyGraph samples={t.samples} label={`${t.label} latency, last minute`} />
            </div>
          </Card>
        ))}
        <Card title="Add a target" icon={Plus}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault()
              void add()
            }}
          >
            <Field label="Name" htmlFor="nt-label">
              <input
                id="nt-label"
                className="input"
                value={label}
                maxLength={MAX_TARGET_LABEL + 20}
                placeholder="e.g. Game server"
                onChange={(e) => {
                  setLabel(e.target.value)
                  setProblem(null)
                }}
              />
            </Field>
            <Field label="Host name or IPv4 address" htmlFor="nt-host">
              <input
                id="nt-host"
                className="input mono"
                value={host}
                placeholder="e.g. 185.199.108.153"
                aria-invalid={problem ? true : undefined}
                aria-describedby={problem ? 'nt-problem' : undefined}
                onChange={(e) => {
                  setHost(e.target.value)
                  setProblem(null)
                }}
              />
            </Field>
            {(problem || targetsCfg.length >= MAX_TARGETS) && (
              <p className="small" id="nt-problem" role="status" style={{ margin: 0 }}>
                {problem ?? `At most ${MAX_TARGETS} targets can be watched. Remove one to add another.`}
              </p>
            )}
            <div className="btn-row">
              <button type="submit" className="btn primary" disabled={host.trim() === '' || targetsCfg.length >= MAX_TARGETS}>
                Add
              </button>
            </div>
          </form>
        </Card>
      </div>
    </>
  )
}

// netq: begin (page)
type NetTab = 'ping' | 'quality' | 'dns' | 'doctor' | 'isp' | 'wifi'

export function NetworkPage(): ReactNode {
  const [tab, setTab] = useState<NetTab>('ping')
  const sub: Record<NetTab, string> = {
    ping: 'Ping, jitter and packet loss, sampled once per second while this tab is open (and while the overlay shows).',
    quality: 'Round-trip time, jitter and loss over a rolling window, with a plain verdict. Measures only while this tab is open, or in the background while a game runs if you turn that on.',
    dns: 'See and switch the DNS servers, and measure which public DNS is fastest from this PC.',
    doctor: 'Read-only checks of your router, internet, DNS and HTTPS, with advice. Nothing is changed.',
    isp: 'Turn what the app measured into a dated report for your internet provider, and check where on the route a problem starts. Nothing is uploaded.',
    wifi: 'If you play on Wi-Fi: signal, channel, crowding and whether your lag spikes line up with the wireless link. Read-only; nothing is changed.' // wifi
  }
  return (
    <div className="page">
      <PageHead title="Network" sub={sub[tab]} />
      <div className="netq-tabs">
        <Segmented<NetTab>
          label="Network view"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'ping', label: 'Live ping' },
            { value: 'quality', label: 'Quality monitor' },
            { value: 'dns', label: 'DNS' },
            { value: 'doctor', label: 'Doctor' },
            { value: 'isp', label: 'ISP report' },
            { value: 'wifi', label: 'Wi-Fi' } // wifi
          ]}
        />
      </div>
      {tab === 'ping' && <PingTab />}
      {tab === 'quality' && <QualityTab />}
      {tab === 'dns' && (
        <div className="grid cols-2">
          <DnsCard />
          <DnsBenchCard />
        </div>
      )}
      {tab === 'doctor' && <DoctorTab onOpenDns={() => setTab('dns')} />}
      {tab === 'isp' && <IspReportTab onOpenQuality={() => setTab('quality')} />}
      {tab === 'wifi' && <WifiTab onOpenQuality={() => setTab('quality')} onOpenDoctor={() => setTab('doctor')} />} {/* wifi */}
    </div>
  )
}
// netq: end (page)
