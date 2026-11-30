import { useState, type ReactNode } from 'react'
import { Activity, Gamepad2, Plus, RotateCcw, Trash } from 'lucide-react'
import type { NetqGameServer, NetqSnapshot, NetqTargetData, VerdictKind } from '../../../../shared/netq'
import { NETQ_MAX_GAME_SERVERS, NETQ_MAX_TARGETS } from '../../../../shared/netq'
import { invoke } from '../../api'
import { AsyncButton, Badge, Button, Card, Field, LatencyGraph, Notice, SwitchRow } from '../../components/ui'
import { Term } from '../../components/Term'
import { useApp } from '../../state'
import { useI18n, useT } from '../../i18n'
import type { Translate } from '../../../../shared/i18n'
import { msText, pctText } from '../network-logic'
import { useNetqSnapshot } from './useNetq'
import './netq.css'

const VERDICT_TONE: Record<VerdictKind, 'default' | 'ok' | 'warn' | 'danger'> = {
  unknown: 'default',
  good: 'ok',
  fair: 'default',
  spiky: 'warn',
  slow: 'warn',
  losing: 'danger'
}
function methodText(x: Pick<NetqTargetData, 'method' | 'port'>, t: Translate): string {
  return x.method === 'tcp' ? t('network.q.tcp', { port: x.port ?? '' }) : t('network.q.ping')
}

function TargetCard({ t: target, canRemove, onRemove }: { t: NetqTargetData; canRemove: boolean; onRemove: () => void }): ReactNode {
  const i18n = useI18n()
  const { t } = i18n
  const s = target.stats
  return (
    <Card
      title={target.label}
      icon={target.source === 'game' ? Gamepad2 : Activity}
      actions={
        <>
          <span className="faint small mono">
            {target.host} · {methodText(target, t)}
          </span>
          {target.source !== 'game' && (
            <Button size="small" variant="ghost" iconOnly icon={Trash} aria-label={t('network.ping.removeAria', { label: target.label })} disabled={!canRemove} onClick={onRemove} />
          )}
        </>
      }
    >
      <div className="stack">
        <div className="netq-verdict">
          <Badge tone={VERDICT_TONE[target.verdict.kind]}>{t(`network.verdict.${target.verdict.kind}`)}</Badge>
          <span className="small muted">{target.verdict.text}</span>
        </div>
        {target.error && <Notice tone="warn">{target.error}</Notice>}
        <div className="stat-row">
          <div className="stat">
            <span className="label">{t('network.ping.now')}</span>
            <span className="value">{msText(s.last, i18n)}</span>
          </div>
          <div className="stat">
            <span className="label">{t('network.q.minAvgMax')}</span>
            <span className="value netq-triple">
              {msText(s.min, i18n)} / {msText(s.avg, i18n)} / {msText(s.max, i18n)}
            </span>
          </div>
          <div className="stat">
            <span className="label">{t('network.q.p95')}</span>
            <span className="value">{msText(s.p95, i18n)}</span>
          </div>
          <div className="stat">
            <span className="label">
              <Term id="jitter">{t('network.ping.jitter')}</Term>
            </span>
            <span className="value">{msText(s.jitter, i18n, 1)}</span>
          </div>
          <div className="stat">
            <span className="label">
              <Term id="packetLoss">{t('network.ping.loss')}</Term>
            </span>
            <span className="value" style={{ color: s.lossPercent > 0 ? 'var(--danger)' : undefined }}>
              {pctText(s.lossPercent, i18n, 1)}
            </span>
          </div>
        </div>
        <LatencyGraph samples={target.samples} maxPoints={120} label={t('network.q.graphAria', { label: target.label, count: target.samples.length })} />
        <span className="faint small">{t('network.q.window', { count: s.count, received: s.received })}</span>
      </div>
    </Card>
  )
}

interface ServerRow {
  host: string
  port: string
}

function GameServersCard({ snapshot, set }: { snapshot: NetqSnapshot; set: (s: NetqSnapshot) => void }): ReactNode {
  const { data, run } = useApp()
  const t = useT()
  const [gameId, setGameId] = useState<string>('')
  const [rows, setRows] = useState<ServerRow[]>([])
  const games = data.games

  // Choosing a game loads its saved servers into the editor and tells main which game the page is editing.
  const choose = (id: string): void => {
    setGameId(id)
    const saved = id === '' ? [] : (snapshot.file.gameServers[id] ?? [])
    setRows(saved.map((s) => ({ host: s.host, port: s.port === null ? '' : String(s.port) })))
    void run(t('network.q.chooseGameRun'), () => invoke('netq:focusGame', id === '' ? null : id)).then((s) => s && set(s))
  }

  const save = async (): Promise<void> => {
    const servers: NetqGameServer[] = rows
      .filter((r) => r.host.trim() !== '')
      .map((r) => ({ host: r.host.trim(), port: r.port.trim() === '' ? null : Number(r.port.trim()) }))
    const next = await run(t('network.q.saveServers'), () => invoke('netq:setGameServers', gameId, servers), t('network.q.serversSaved'))
    if (next) set(next)
  }

  return (
    <Card title={t('network.q.serverTitle')} icon={Gamepad2}>
      <div className="stack">
        <p className="muted small" style={{ margin: 0 }}>
          {t('network.q.serverIntro')}
        </p>
        {games.length === 0 ? (
          <div className="empty">{t('network.q.noGames')}</div>
        ) : (
          <>
            <Field label={t('network.q.game')} htmlFor="nq-game">
              <select id="nq-game" className="input" value={gameId} onChange={(e) => choose(e.target.value)}>
                <option value="">{t('network.q.chooseGame')}</option>
                {games.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </Field>
            {gameId !== '' && (
              <>
                {rows.map((r, i) => (
                  <div className="row" key={i}>
                    <input
                      className="input mono"
                      style={{ flex: 1 }}
                      aria-label={t('network.q.serverAddressAria', { n: i + 1 })}
                      placeholder={t('network.q.hostPlaceholder')}
                      value={r.host}
                      onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, host: e.target.value } : x)))}
                    />
                    <input
                      className="input mono"
                      style={{ width: 110 }}
                      aria-label={t('network.q.serverPortAria', { n: i + 1 })}
                      placeholder={t('network.q.portPlaceholder')}
                      inputMode="numeric"
                      value={r.port}
                      onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, port: e.target.value.replace(/\D/g, '').slice(0, 5) } : x)))}
                    />
                    <Button size="small" variant="ghost" iconOnly icon={Trash} aria-label={t('network.q.serverRemoveAria', { n: i + 1 })} onClick={() => setRows(rows.filter((_, j) => j !== i))} />
                  </div>
                ))}
                <div className="btn-row">
                  <Button size="small" icon={Plus} disabled={rows.length >= NETQ_MAX_GAME_SERVERS} onClick={() => setRows([...rows, { host: '', port: '' }])}>
                    {t('network.q.addServer')}
                  </Button>
                  <AsyncButton size="small" variant="primary" onRun={save}>
                    {t('network.q.save')}
                  </AsyncButton>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </Card>
  )
}

export function QualityTab(): ReactNode {
  const { run, info } = useApp()
  const { t, fmt } = useI18n()
  const { snapshot, error, set } = useNetqSnapshot()
  const [label, setLabel] = useState('')
  const [host, setHost] = useState('')
  const [method, setMethod] = useState<'tcp' | 'icmp'>('tcp')
  const [port, setPort] = useState('443')

  if (error) return <Notice tone="danger">{error}</Notice>
  if (!snapshot) return <div className="empty">{t('network.q.starting')}</div>

  const userTargets = snapshot.file.targets
  const add = async (): Promise<void> => {
    const next = await run(
      t('network.ping.addRun'),
      () =>
        invoke('netq:addTarget', {
          label: label.trim() || host.trim(),
          host: host.trim(),
          method,
          port: method === 'tcp' ? Number(port) : null
        }),
      t('network.ping.added')
    )
    if (next) {
      set(next)
      setLabel('')
      setHost('')
    }
  }

  return (
    <div className="stack">
      <Notice>{t('network.q.intro', { window: snapshot.windowSize })}</Notice>
      {snapshot.runningGames.length > 0 && <Notice tone="info">{t('network.q.runningNow', { games: snapshot.runningGames.join(', ') })}</Notice>}
      <div className="grid cols-2">
        <Card title={t('network.q.background')} icon={Activity}>
          <SwitchRow
            title={t('network.settings.monitor')}
            desc={t('network.q.monitorDesc')}
            checked={snapshot.file.settings.monitorWhileGame}
            onChange={(v) => void run(t('network.settings.save'), () => invoke('netq:settings', { monitorWhileGame: v })).then((s) => s && set(s))}
          />
          <p className="faint small" style={{ margin: '8px 0 0' }}>
            {snapshot.reason === 'game'
              ? t('network.q.monitoringNow')
              : snapshot.reason === 'page'
                ? t('network.q.measuringEvery', { seconds: fmt.number(snapshot.intervalMs / 1000) })
                : t('network.q.notMeasuring')}
          </p>
        </Card>
        <GameServersCard snapshot={snapshot} set={set} />
      </div>
      <div className="grid cols-2">
        {snapshot.targets.map((target) => (
          <TargetCard
            key={target.id}
            t={target}
            canRemove={userTargets.length > 1}
            onRemove={() => void run(t('network.ping.removeRun'), () => invoke('netq:removeTarget', target.id)).then((s) => s && set(s))}
          />
        ))}
        <Card
          title={t('network.ping.addTitle')}
          icon={Plus}
          actions={
            <AsyncButton size="small" variant="ghost" icon={RotateCcw} onRun={async () => set(await run(t('network.q.restoreRun'), () => invoke('netq:restoreTargets')).then((s) => s ?? snapshot))}>
              {t('network.q.restore')}
            </AsyncButton>
          }
        >
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault()
              void add()
            }}
          >
            <Field label={t('network.ping.name')} htmlFor="nq-label">
              <input id="nq-label" className="input" value={label} placeholder={t('network.q.namePlaceholder')} onChange={(e) => setLabel(e.target.value)} />
            </Field>
            <Field label={t('network.ping.host')} htmlFor="nq-host">
              <input id="nq-host" className="input mono" value={host} placeholder={t('network.q.hostExample')} onChange={(e) => setHost(e.target.value)} />
            </Field>
            <div className="row">
              <Field label={t('network.q.how')} htmlFor="nq-method">
                <select id="nq-method" className="input" value={method} onChange={(e) => setMethod(e.target.value === 'icmp' ? 'icmp' : 'tcp')}>
                  <option value="tcp">{t('network.q.tcpOption')}</option>
                  <option value="icmp">{t('network.q.icmpOption')}</option>
                </select>
              </Field>
              {method === 'tcp' && (
                <Field label={t('network.q.port')} htmlFor="nq-port">
                  <input id="nq-port" className="input mono" style={{ width: 90 }} inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, '').slice(0, 5))} />
                </Field>
              )}
            </div>
            <div className="btn-row">
              <button type="submit" className="btn primary" disabled={host.trim() === '' || (method === 'tcp' && port === '') || userTargets.length >= NETQ_MAX_TARGETS}>
                {t('network.ping.add')}
              </button>
              {userTargets.length >= NETQ_MAX_TARGETS && <span className="faint small">{t('network.q.atMost', { max: NETQ_MAX_TARGETS })}</span>}
            </div>
            {info.safeMode && <span className="faint small">{t('network.q.safeMode')}</span>}
          </form>
        </Card>
      </div>
    </div>
  )
}
