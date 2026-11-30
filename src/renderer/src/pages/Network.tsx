import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Activity, Globe, Plus, RefreshCw, Trash, Undo2 } from 'lucide-react'
import type { AdapterDns, DnsPresetId } from '../../../shared/types'
import { invoke } from '../api'
import { useI18n } from '../i18n'
import { useApp } from '../state'
import { useNetworkSamples } from '../hooks'
import { AsyncButton, Badge, Button, Card, Field, LatencyGraph, Notice, PageHead, Segmented, Spinner } from '../components/ui'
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
import { MAX_TARGETS, MAX_TARGET_LABEL, msText, newPingTarget, pctText } from './network-logic'

/** Public DNS presets. Product names stay as they are; `null` is the provider's own (DHCP) setting, worded per language. */
const DNS_PRESETS: { id: DnsPresetId; label: string | null; servers: string | null }[] = [
  { id: 'cloudflare', label: 'Cloudflare', servers: '1.1.1.1, 1.0.0.1' },
  { id: 'google', label: 'Google', servers: '8.8.8.8, 8.8.4.4' },
  { id: 'quad9', label: 'Quad9', servers: '9.9.9.9, 149.112.112.112' },
  { id: 'isp', label: null, servers: null }
]

function DnsCard(): ReactNode {
  const { status, run, info } = useApp()
  const { t, fmt } = useI18n()
  const [adapters, setAdapters] = useState<AdapterDns[] | null>(null)
  const load = useCallback(async () => {
    setAdapters(null)
    const a = await run(t('network.dns.read'), () => invoke('network:dns'))
    setAdapters(a ?? [])
  }, [run, t])
  useEffect(() => {
    void load()
  }, [load])
  const helperMissing = status.helper.state === 'not-installed'

  return (
    <Card
      title={t('network.dns.title')}
      icon={Globe}
      className="span-all"
      actions={
        <>
          {status.dnsSnapshotAt && (
            <AsyncButton
              size="small"
              icon={Undo2}
              onRun={async () => {
                await run(t('network.dns.restoreRun'), () => invoke('network:restoreDns'), t('network.dns.restored'))
                await load()
              }}
            >
              {t('network.dns.restore')}
            </AsyncButton>
          )}
          <AsyncButton size="small" variant="ghost" icon={RefreshCw} onRun={load}>
            {t('network.refresh')}
          </AsyncButton>
        </>
      }
    >
      <div className="stack">
        {helperMissing && !info.safeMode && <Notice tone="warn">{t('network.dns.needsHelper')}</Notice>}
        {status.dnsSnapshotAt && (
          <Notice tone="info">{t('network.dns.changedOn', { when: `${fmt.date(Date.parse(status.dnsSnapshotAt))} ${fmt.time(Date.parse(status.dnsSnapshotAt))}` })}</Notice>
        )}
        {adapters === null ? (
          <div className="row">
            <Spinner /> <span className="muted">{t('network.dns.reading')}</span>
          </div>
        ) : adapters.length === 0 ? (
          <div className="empty">{t('network.dns.noAdapters')}</div>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>{t('network.dns.adapter')}</th>
                <th>{t('network.dns.now')}</th>
                <th>{t('network.dns.source')}</th>
                <th>{t('network.dns.switchTo')}</th>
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
                  <td>{a.isStatic ? <Badge tone="accent">{t('network.dns.byHand')}</Badge> : <Badge>{t('network.dns.automatic')}</Badge>}</td>
                  <td>
                    <div className="btn-row">
                      {DNS_PRESETS.map((p) => {
                        const label = p.label ?? t('network.dns.ispDefault')
                        return (
                          <AsyncButton
                            key={p.id}
                            size="small"
                            title={p.servers ?? t('network.dns.dhcp')}
                            disabled={helperMissing || info.safeMode}
                            onRun={async () => {
                              await run(t('network.dns.setRun', { preset: label }), () => invoke('network:setDns', a.interfaceIndex, p.id), t('network.dns.setDone', { adapter: a.alias, preset: label }))
                              await load()
                            }}
                          >
                            {label}
                          </AsyncButton>
                        )
                      })}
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
  const i18n = useI18n()
  const { t } = i18n
  const { targets, error } = useNetworkSamples()
  const [label, setLabel] = useState('')
  const [host, setHost] = useState('')
  const [problem, setProblem] = useState<string | null>(null)
  const targetsCfg = data.settings.pingTargets

  const add = async (): Promise<void> => {
    const made = newPingTarget(label, host, targetsCfg, t)
    if (!made.ok) {
      setProblem(made.problem)
      return
    }
    setProblem(null)
    const saved = await run(t('network.ping.addRun'), () => invoke('settings:update', { pingTargets: [...targetsCfg, made.target] }), t('network.ping.added'))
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
        {targets.map((target) => (
          <Card
            key={target.id}
            title={target.label}
            icon={Activity}
            actions={
              <>
                <span className="faint small mono">{target.host}</span>
                <Button
                  size="small"
                  variant="ghost"
                  iconOnly
                  icon={Trash}
                  aria-label={t('network.ping.removeAria', { label: target.label })}
                  title={targetsCfg.length <= 1 ? t('network.ping.keepOne') : undefined}
                  disabled={targetsCfg.length <= 1}
                  onClick={() => void run(t('network.ping.removeRun'), () => invoke('settings:update', { pingTargets: targetsCfg.filter((x) => x.id !== target.id) }))}
                />
              </>
            }
          >
            <div className="stack">
              <div className="stat-row">
                <div className="stat">
                  <span className="label">{t('network.ping.now')}</span>
                  <span className="value">{msText(target.stats.last, i18n)}</span>
                </div>
                <div className="stat">
                  <span className="label">{t('network.ping.average')}</span>
                  <span className="value">{msText(target.stats.avg, i18n, 1)}</span>
                </div>
                <div className="stat">
                  <span className="label">
                    <Term id="jitter">{t('network.ping.jitter')}</Term>
                  </span>
                  <span className="value">{msText(target.stats.jitter, i18n, 1)}</span>
                </div>
                <div className="stat">
                  <span className="label">
                    <Term id="packetLoss">{t('network.ping.loss')}</Term>
                  </span>
                  <span className="value" style={{ color: target.stats.lossPercent > 0 ? 'var(--danger)' : undefined }}>
                    {pctText(target.stats.lossPercent, i18n, 1)}
                  </span>
                </div>
              </div>
              <LatencyGraph samples={target.samples} label={t('network.ping.graphAria', { label: target.label })} />
            </div>
          </Card>
        ))}
        <Card title={t('network.ping.addTitle')} icon={Plus}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault()
              void add()
            }}
          >
            <Field label={t('network.ping.name')} htmlFor="nt-label">
              <input
                id="nt-label"
                className="input"
                value={label}
                maxLength={MAX_TARGET_LABEL + 20}
                placeholder={t('network.ping.namePlaceholder')}
                onChange={(e) => {
                  setLabel(e.target.value)
                  setProblem(null)
                }}
              />
            </Field>
            <Field label={t('network.ping.host')} htmlFor="nt-host">
              <input
                id="nt-host"
                className="input mono"
                value={host}
                placeholder={t('network.ping.hostPlaceholder')}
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
                {problem ?? t('network.target.full', { max: MAX_TARGETS })}
              </p>
            )}
            <div className="btn-row">
              <button type="submit" className="btn primary" disabled={host.trim() === '' || targetsCfg.length >= MAX_TARGETS}>
                {t('network.ping.add')}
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
  const { t } = useI18n()
  const tabs: NetTab[] = ['ping', 'quality', 'dns', 'doctor', 'isp', 'wifi']
  return (
    <div className="page">
      <PageHead title={t('network.title')} sub={t(`network.sub.${tab}`)} />
      <div className="netq-tabs">
        <Segmented<NetTab>
          label={t('network.viewAria')}
          value={tab}
          onChange={setTab}
          options={tabs.map((value) => ({ value, label: t(`network.tab.${value}`) }))}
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
