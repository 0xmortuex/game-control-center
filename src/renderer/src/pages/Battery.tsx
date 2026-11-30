// battery: the wireless headset's and mouse's battery level, an estimate of how long it lasts, and its history
import { useId, useMemo, useState, type ReactNode } from 'react'
import { BatteryMedium, BellRing, Headphones, Mouse, RefreshCw, Zap } from 'lucide-react'
import { agoText, estimateText, LOW_THRESHOLDS, stateText, type BatteryDeviceView, type BatterySample, type BatterySettingsPatch, type BatterySnapshot } from '../../../shared/battery'
import { invoke } from '../api'
import { AsyncButton, Badge, Card, EmptyState, Notice, PageHead, Segmented, Spinner, SwitchRow } from '../components/ui'
import { useBattery } from '../hooks'
import { useApp, useNow } from '../state'
import './battery.css'

const HOUR = 3600_000
/** Two points further apart than this were not read in one go: the line is broken there. */
const LINE_GAP_MS = 30 * 60_000

type Range = '24h' | '7d'
const RANGE_MS: Record<Range, number> = { '24h': 24 * HOUR, '7d': 7 * 24 * HOUR }

function clock(t: number, range: Range): string {
  const d = new Date(t)
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return range === '24h' ? time : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`
}

/**
 * The level over time: one line on a fixed 0 to 100 % scale. The line is broken where the device was not being
 * read (it was off, or the PC was), and joined by a faint dashed stretch, so a guess is not drawn as a measurement.
 * Charging is the band along the bottom. Moving the pointer over it shows the level at that time.
 */
function HistoryChart({ name, samples, range, now }: { name: string; samples: BatterySample[]; range: Range; now: number }): ReactNode {
  const [hover, setHover] = useState<number | null>(null)
  const w = 600
  const h = 120
  const from = now - RANGE_MS[range]
  const pts = useMemo(() => samples.filter((s) => s.t >= from), [samples, from])
  const x = (t: number): number => ((t - from) / RANGE_MS[range]) * w
  const y = (p: number): number => h - 8 - (p / 100) * (h - 16)
  if (pts.length < 2) {
    return <p className="small faint bat-chart-empty">The history appears here after the device has been read for a few minutes.</p>
  }
  let solid = ''
  let dashed = ''
  const charging: { x: number; w: number }[] = []
  pts.forEach((s, i) => {
    const prev = pts[i - 1]
    const joined = prev !== undefined && s.t - prev.t <= LINE_GAP_MS
    solid += `${joined ? 'L' : 'M'}${x(s.t).toFixed(1)},${y(s.p).toFixed(1)} `
    if (prev !== undefined && !joined) dashed += `M${x(prev.t).toFixed(1)},${y(prev.p).toFixed(1)} L${x(s.t).toFixed(1)},${y(s.p).toFixed(1)} `
    if (prev !== undefined && joined && prev.c && s.c) charging.push({ x: x(prev.t), w: Math.max(1, x(s.t) - x(prev.t)) })
  })
  const first = pts[0] as BatterySample
  const last = pts[pts.length - 1] as BatterySample
  const shown = hover !== null ? (pts[hover] ?? null) : null
  const nearest = (clientX: number, box: DOMRect): number => {
    const t = from + ((clientX - box.left) / box.width) * RANGE_MS[range]
    let best = 0
    pts.forEach((s, i) => {
      if (Math.abs(s.t - t) < Math.abs((pts[best] as BatterySample).t - t)) best = i
    })
    return best
  }
  return (
    <div className="bat-chart">
      <div className="bat-chart-plot">
        <svg
          className="graph"
          viewBox={`0 0 ${w} ${h}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={`${name} battery level over the last ${range === '24h' ? '24 hours' : '7 days'}: from ${first.p}% (${clock(first.t, range)}) to ${last.p}% (${clock(last.t, range)})`}
          style={{ height: h }}
          onPointerMove={(e) => setHover(nearest(e.clientX, e.currentTarget.getBoundingClientRect()))}
          onPointerLeave={() => setHover(null)}
        >
          {[0, 50, 100].map((p) => (
            <line key={p} className="grid-line" x1="0" x2={w} y1={y(p)} y2={y(p)} />
          ))}
          {charging.map((c, i) => (
            <rect key={i} className="bat-charging" x={c.x} y={h - 4} width={c.w} height={4} />
          ))}
          <path className="line bat-line-gap" d={dashed} vectorEffect="non-scaling-stroke" />
          <path className="line bat-line" d={solid} vectorEffect="non-scaling-stroke" />
          {shown && <line className="bat-cross" x1={x(shown.t)} x2={x(shown.t)} y1="0" y2={h} vectorEffect="non-scaling-stroke" />}
        </svg>
        {/* Outside the stretched SVG, so the marker stays round and the labels keep their shape. */}
        {shown && <span className="bat-dot" style={{ left: `${(x(shown.t) / w) * 100}%`, top: y(shown.p) }} aria-hidden="true" />}
        <span className="bat-axis bat-axis-top" aria-hidden="true">
          100%
        </span>
        <span className="bat-axis bat-axis-mid" aria-hidden="true">
          50%
        </span>
      </div>
      <div className="row between small faint bat-chart-foot">
        <span>{range === '24h' ? '24 hours ago' : '7 days ago'}</span>
        <span className="bat-readout">
          {shown ? `${clock(shown.t, range)}: ${shown.p}%${shown.c ? ', charging' : ''}` : charging.length > 0 ? 'Green band = charging' : ''}
        </span>
        <span>now</span>
      </div>
    </div>
  )
}

function DeviceCard({ d, range, now }: { d: BatteryDeviceView; range: Range; now: number }): ReactNode {
  const meterId = useId()
  const on = d.state === 'on'
  const tone = !on ? 'idle' : d.charging ? 'charging' : d.low ? 'low' : 'normal'
  return (
    <Card
      title={d.name}
      icon={d.kind === 'headset' ? Headphones : Mouse}
      actions={
        <Badge tone={!on ? 'default' : d.charging ? 'ok' : d.low ? 'danger' : 'accent'} live={on}>
          {d.low ? 'Battery low' : stateText(d)}
        </Badge>
      }
    >
      <div className="stack">
        <div className={`bat-level ${tone}`}>
          <div className="bat-number">
            <span className="big-number" id={meterId}>
              {d.percent === null ? '--' : `${d.percent}%`}
            </span>
            {d.charging && <Zap size={18} className="bat-zap" aria-hidden="true" />}
          </div>
          <div
            className="bat-meter"
            role="meter"
            aria-labelledby={meterId}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={d.percent ?? 0}
            aria-valuetext={d.percent === null ? 'not known' : `${d.percent} percent${on ? '' : ', last known'}`}
          >
            <span className="bat-fill" style={{ width: `${d.percent ?? 0}%` }} />
          </div>
        </div>
        <div className="stack tight">
          {on && <span>{estimateText(d.estimate)}</span>}
          {!on && d.percent !== null && d.seenAt !== null && <span>Last level: read {agoText(d.seenAt, now)}</span>}
          {!on && d.percent === null && <span>It has not answered with a level yet.</span>}
          <span className="small muted">
            {d.link}
            {on && d.estimate.kind === 'left' ? `, using about ${d.estimate.perHour.toFixed(1)}% per hour of use` : ''}
          </span>
        </div>
        <HistoryChart name={d.name} samples={d.history} range={range} now={now} />
      </div>
    </Card>
  )
}

export function BatteryPage(): ReactNode {
  const { run } = useApp()
  const { snapshot, error, setSnapshot } = useBattery()
  const [range, setRange] = useState<Range>('24h')
  const now = useNow(30_000)

  if (error) {
    return (
      <div className="page">
        <PageHead title="Battery" />
        <Notice tone="danger" title="The battery levels could not be loaded">
          {error}
        </Notice>
      </div>
    )
  }
  if (!snapshot) {
    return (
      <div className="page">
        <PageHead title="Battery" />
        <Spinner label="Loading the battery levels" />
      </div>
    )
  }

  const apply = (s: BatterySnapshot | undefined): void => {
    if (s) setSnapshot(s)
  }
  const save = (patch: BatterySettingsPatch): void => void run('Save setting', () => invoke('battery:set', patch)).then(apply)
  const s = snapshot.settings
  const asking = s.enabled && snapshot.mode !== 'safe-mode'

  return (
    <div className="page">
      <PageHead
        title="Battery"
        sub="How full your wireless headset and mouse are, how long that lasts, and a notice before one runs out."
        actions={
          <>
            <Segmented
              label="History range"
              value={range}
              onChange={setRange}
              options={[
                { value: '24h', label: '24 hours' },
                { value: '7d', label: '7 days' }
              ]}
            />
            <AsyncButton icon={RefreshCw} disabled={!asking} onRun={() => run('Check the batteries', () => invoke('battery:refresh')).then(apply)}>
              Check now
            </AsyncButton>
          </>
        }
      />
      <div className="stack">
        {snapshot.mode === 'safe-mode' && <Notice title="Safe mode: no device is asked for its battery level">Start the app normally to see the levels.</Notice>}
        {snapshot.mode === 'fixture' && <Notice title="Made-up devices">These levels come from a fixture file, not from a device.</Notice>}
        {snapshot.loadError && (
          <Notice tone="warn" title="The battery history could not be read">
            <p>{snapshot.loadError}. The levels are still shown, but no history is kept and settings cannot be saved.</p>
            <AsyncButton size="small" onRun={() => run('Start a fresh history', () => invoke('battery:resetBroken')).then(apply)}>
              Keep a copy and start fresh
            </AsyncButton>
          </Notice>
        )}
        {snapshot.problems.map((p) => (
          <Notice key={p} tone="warn">
            {p}
          </Notice>
        ))}
        {!s.enabled && <Notice title="Reading is switched off">No device is asked until you switch it on below. The levels shown are the last ones read.</Notice>}

        {snapshot.devices.length === 0 ? (
          <Card>
            <EmptyState icon={BatteryMedium} title={asking && snapshot.checkedAt === null ? 'Looking for your devices' : 'No wireless device has answered yet'}>
              This page reads a SteelSeries Arctis Nova 5 (through its 2.4 GHz receiver) and a Wraith W1 mouse (through its receiver or its cable). Plug the receiver in and switch the device on; it
              shows up here within a few seconds.
            </EmptyState>
          </Card>
        ) : (
          <div className="grid cols-2 bat-grid">
            {snapshot.devices.map((d) => (
              <DeviceCard key={d.id} d={d} range={range} now={now} />
            ))}
          </div>
        )}

        <Card title="Notices" icon={BellRing}>
          <div className="stack">
            <SwitchRow
              title="Read the battery levels"
              desc="The headset is asked every 10 seconds with the read-only question its own software asks; the mouse reports by itself while it moves and is listened to. Nothing on a device is changed. Time left is learned from how fast the level drops while you use it."
              checked={s.enabled}
              onChange={(v) => save({ enabled: v })}
            />
            <SwitchRow
              title="Show the levels on the taskbar"
              desc="An icon and the level for each device, just left of the clock's icons. It hides while a game or a video fills the screen, and clicks go through it to the taskbar."
              checked={s.taskbar}
              disabled={!s.enabled}
              onChange={(v) => save({ taskbar: v })}
            />
            <SwitchRow title="Tell me when a battery is low" desc="A Windows notice at the level you pick, and once more at 5%." checked={s.notifyLow} disabled={!s.enabled} onChange={(v) => save({ notifyLow: v })} />
            <div className="row between">
              <span>Low means at or below</span>
              <Segmented
                label="Low battery level"
                value={String(s.lowThreshold)}
                onChange={(v) => save({ lowThreshold: LOW_THRESHOLDS.find((t) => String(t) === v) ?? s.lowThreshold })}
                options={LOW_THRESHOLDS.map((t) => ({ value: String(t), label: `${t}%` }))}
              />
            </div>
            <SwitchRow title="Tell me when a device is fully charged" checked={s.notifyFull} disabled={!s.enabled} onChange={(v) => save({ notifyFull: v })} />
            {snapshot.checkedAt !== null && asking && <span className="small faint">Last asked {agoText(snapshot.checkedAt, now)}.</span>}
          </div>
        </Card>
      </div>
    </div>
  )
}
