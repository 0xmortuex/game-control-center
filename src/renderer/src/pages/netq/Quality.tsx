import { useState, type ReactNode } from 'react'
import { Activity, Gamepad2, Plus, RotateCcw, Trash } from 'lucide-react'
import type { NetqGameServer, NetqSnapshot, NetqTargetData, VerdictKind } from '../../../../shared/netq'
import { NETQ_MAX_GAME_SERVERS, NETQ_MAX_TARGETS } from '../../../../shared/netq'
import { invoke } from '../../api'
import { AsyncButton, Badge, Button, Card, Field, LatencyGraph, Notice, SwitchRow } from '../../components/ui'
import { ms } from '../../format'
import { Term } from '../../components/Term'
import { useApp } from '../../state'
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
const VERDICT_LABEL: Record<VerdictKind, string> = {
  unknown: 'Measuring',
  good: 'Good for games',
  fair: 'Playable',
  spiky: 'Spiky',
  slow: 'Slow',
  losing: 'Losing packets'
}

function methodText(t: Pick<NetqTargetData, 'method' | 'port'>): string {
  return t.method === 'tcp' ? `TCP ${t.port}` : 'Ping'
}

function TargetCard({ t, canRemove, onRemove }: { t: NetqTargetData; canRemove: boolean; onRemove: () => void }): ReactNode {
  return (
    <Card
      title={t.label}
      icon={t.source === 'game' ? Gamepad2 : Activity}
      actions={
        <>
          <span className="faint small mono">
            {t.host} · {methodText(t)}
          </span>
          {t.source !== 'game' && (
            <Button size="small" variant="ghost" iconOnly icon={Trash} aria-label={`Remove ${t.label}`} disabled={!canRemove} onClick={onRemove} />
          )}
        </>
      }
    >
      <div className="stack">
        <div className="netq-verdict">
          <Badge tone={VERDICT_TONE[t.verdict.kind]}>{VERDICT_LABEL[t.verdict.kind]}</Badge>
          <span className="small muted">{t.verdict.text}</span>
        </div>
        {t.error && <Notice tone="warn">{t.error}</Notice>}
        <div className="stat-row">
          <div className="stat">
            <span className="label">Now</span>
            <span className="value">{ms(t.stats.last)}</span>
          </div>
          <div className="stat">
            <span className="label">Min / avg / max</span>
            <span className="value netq-triple">
              {ms(t.stats.min)} / {ms(t.stats.avg)} / {ms(t.stats.max)}
            </span>
          </div>
          <div className="stat">
            <span className="label">95th percentile</span>
            <span className="value">{ms(t.stats.p95)}</span>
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
        <LatencyGraph samples={t.samples} maxPoints={120} label={`${t.label} latency, last ${t.samples.length} samples`} />
        <span className="faint small">
          Window: last {t.stats.count} samples ({t.stats.received} answered).
        </span>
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
  const [gameId, setGameId] = useState<string>('')
  const [rows, setRows] = useState<ServerRow[]>([])
  const games = data.games

  // Choosing a game loads its saved servers into the editor and tells main which game the page is editing.
  const choose = (id: string): void => {
    setGameId(id)
    const saved = id === '' ? [] : (snapshot.file.gameServers[id] ?? [])
    setRows(saved.map((s) => ({ host: s.host, port: s.port === null ? '' : String(s.port) })))
    void run('Choose game', () => invoke('netq:focusGame', id === '' ? null : id)).then((s) => s && set(s))
  }

  const save = async (): Promise<void> => {
    const servers: NetqGameServer[] = rows
      .filter((r) => r.host.trim() !== '')
      .map((r) => ({ host: r.host.trim(), port: r.port.trim() === '' ? null : Number(r.port.trim()) }))
    const next = await run('Save game servers', () => invoke('netq:setGameServers', gameId, servers), 'Servers saved')
    if (next) set(next)
  }

  return (
    <Card title="This game's server" icon={Gamepad2}>
      <div className="stack">
        <p className="muted small" style={{ margin: 0 }}>
          Type the address of the server you play on. It is measured while this page is open, and while that game runs if "Monitor while a game runs" is on. Leave the port empty to use ping; type a port (for example 27015) to time a TCP connection instead, which works when the server ignores ping.
        </p>
        {games.length === 0 ? (
          <div className="empty">Add a game on the Games page first.</div>
        ) : (
          <>
            <Field label="Game" htmlFor="nq-game">
              <select id="nq-game" className="input" value={gameId} onChange={(e) => choose(e.target.value)}>
                <option value="">Choose a game</option>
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
                      aria-label={`Server ${i + 1} address`}
                      placeholder="host name or IPv4 address"
                      value={r.host}
                      onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, host: e.target.value } : x)))}
                    />
                    <input
                      className="input mono"
                      style={{ width: 110 }}
                      aria-label={`Server ${i + 1} port`}
                      placeholder="port (empty = ping)"
                      inputMode="numeric"
                      value={r.port}
                      onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, port: e.target.value.replace(/\D/g, '').slice(0, 5) } : x)))}
                    />
                    <Button size="small" variant="ghost" iconOnly icon={Trash} aria-label={`Remove server ${i + 1}`} onClick={() => setRows(rows.filter((_, j) => j !== i))} />
                  </div>
                ))}
                <div className="btn-row">
                  <Button size="small" icon={Plus} disabled={rows.length >= NETQ_MAX_GAME_SERVERS} onClick={() => setRows([...rows, { host: '', port: '' }])}>
                    Add a server
                  </Button>
                  <AsyncButton size="small" variant="primary" onRun={save}>
                    Save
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
  const { snapshot, error, set } = useNetqSnapshot()
  const [label, setLabel] = useState('')
  const [host, setHost] = useState('')
  const [method, setMethod] = useState<'tcp' | 'icmp'>('tcp')
  const [port, setPort] = useState('443')

  if (error) return <Notice tone="danger">{error}</Notice>
  if (!snapshot) return <div className="empty">Starting the monitor</div>

  const userTargets = snapshot.file.targets
  const add = async (): Promise<void> => {
    const next = await run(
      'Add target',
      () =>
        invoke('netq:addTarget', {
          label: label.trim() || host.trim(),
          host: host.trim(),
          method,
          port: method === 'tcp' ? Number(port) : null
        }),
      'Target added'
    )
    if (next) {
      set(next)
      setLabel('')
      setHost('')
    }
  }

  return (
    <div className="stack">
      <Notice>
        Each target is measured about once per second while this page is open (every 2 s in the background while a game runs, if you turn that on below). TCP targets time the connection set-up, which is one network round trip, without starting any program; Ping targets use Windows' ping.exe. A sample with no answer within 1 second counts as lost. Jitter is the average change between neighbouring answers. Only the last {snapshot.windowSize} samples are kept, in memory.
      </Notice>
      {snapshot.runningGames.length > 0 && (
        <Notice tone="info">Running now: {snapshot.runningGames.join(', ')}. Its servers (if you typed any) are in the list below.</Notice>
      )}
      <div className="grid cols-2">
        <Card title="Background monitoring" icon={Activity}>
          <SwitchRow
            title="Monitor while a game runs"
            desc="Measure the targets (and that game's servers) every 2 seconds in the background while one of your games is running, so the graph is there when you alt-tab back. Off by default; nothing is measured at startup."
            checked={snapshot.file.settings.monitorWhileGame}
            onChange={(v) => void run('Save setting', () => invoke('netq:settings', { monitorWhileGame: v })).then((s) => s && set(s))}
          />
          <p className="faint small" style={{ margin: '8px 0 0' }}>
            {snapshot.reason === 'game' ? 'Monitoring in the background now.' : snapshot.reason === 'page' ? `Measuring every ${snapshot.intervalMs / 1000} s while this page is open.` : 'Not measuring.'}
          </p>
        </Card>
        <GameServersCard snapshot={snapshot} set={set} />
      </div>
      <div className="grid cols-2">
        {snapshot.targets.map((t) => (
          <TargetCard key={t.id} t={t} canRemove={userTargets.length > 1} onRemove={() => void run('Remove target', () => invoke('netq:removeTarget', t.id)).then((s) => s && set(s))} />
        ))}
        <Card
          title="Add a target"
          icon={Plus}
          actions={
            <AsyncButton size="small" variant="ghost" icon={RotateCcw} onRun={async () => set(await run('Restore targets', () => invoke('netq:restoreTargets')).then((s) => s ?? snapshot))}>
              Restore defaults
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
            <Field label="Name" htmlFor="nq-label">
              <input id="nq-label" className="input" value={label} placeholder="e.g. Home router" onChange={(e) => setLabel(e.target.value)} />
            </Field>
            <Field label="Host name or IPv4 address" htmlFor="nq-host">
              <input id="nq-host" className="input mono" value={host} placeholder="e.g. 192.168.1.1" onChange={(e) => setHost(e.target.value)} />
            </Field>
            <div className="row">
              <Field label="How" htmlFor="nq-method">
                <select id="nq-method" className="input" value={method} onChange={(e) => setMethod(e.target.value === 'icmp' ? 'icmp' : 'tcp')}>
                  <option value="tcp">TCP connect (no ping needed)</option>
                  <option value="icmp">Ping (ICMP)</option>
                </select>
              </Field>
              {method === 'tcp' && (
                <Field label="Port" htmlFor="nq-port">
                  <input id="nq-port" className="input mono" style={{ width: 90 }} inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, '').slice(0, 5))} />
                </Field>
              )}
            </div>
            <div className="btn-row">
              <button type="submit" className="btn primary" disabled={host.trim() === '' || (method === 'tcp' && port === '') || userTargets.length >= NETQ_MAX_TARGETS}>
                Add
              </button>
              {userTargets.length >= NETQ_MAX_TARGETS && <span className="faint small">At most {NETQ_MAX_TARGETS} targets.</span>}
            </div>
            {info.safeMode && <span className="faint small">Safe mode still measures: it only reads.</span>}
          </form>
        </Card>
      </div>
    </div>
  )
}
