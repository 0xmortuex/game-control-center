// battery: the wireless headset's and mouse's battery level, an estimate of how long it lasts, and its history
import { useId, useMemo, useState, type ReactNode } from 'react'
import { BatteryMedium, BellRing, Headphones, Mouse, RefreshCw, Zap } from 'lucide-react'
import { agoText, CRITICAL_PERCENT, estimateText, linkText, LOW_THRESHOLDS, stateText, type BatteryDeviceView, type BatterySample, type BatterySettingsPatch, type BatterySnapshot } from '../../../shared/battery'
import type { I18n } from '../../../shared/i18n'
import { invoke } from '../api'
import { useI18n } from '../i18n'
import { AsyncButton, Badge, Card, EmptyState, Notice, PageHead, Segmented, Spinner, SwitchRow } from '../components/ui'
import { useBattery } from '../hooks'
import { useApp, useNow } from '../state'
import './battery.css'

const HOUR = 3600_000
/** Two points further apart than this were not read in one go: the line is broken there. */
const LINE_GAP_MS = 30 * 60_000

type Range = '24h' | '7d'
const RANGE_MS: Record<Range, number> = { '24h': 24 * HOUR, '7d': 7 * 24 * HOUR }

function clock(at: number, range: Range, fmt: I18n['fmt']): string {
  const time = fmt.time(at, { hour: '2-digit', minute: '2-digit' })
  return range === '24h' ? time : `${fmt.date(at, { weekday: 'short' })} ${time}`
}

/**
 * The level over time: one line on a fixed 0 to 100 % scale. The line is broken where the device was not being
 * read (it was off, or the PC was), and joined by a faint dashed stretch, so a guess is not drawn as a measurement.
 * Charging is the band along the bottom. Moving the pointer over it shows the level at that time.
 */
function HistoryChart({ name, samples, range, now }: { name: string; samples: BatterySample[]; range: Range; now: number }): ReactNode {
  const { t, fmt } = useI18n()
  const [hover, setHover] = useState<number | null>(null)
  const w = 600
  const h = 120
  const from = now - RANGE_MS[range]
  const pts = useMemo(() => samples.filter((s) => s.t >= from), [samples, from])
  const x = (t: number): number => ((t - from) / RANGE_MS[range]) * w
  const y = (p: number): number => h - 8 - (p / 100) * (h - 16)
  if (pts.length < 2) {
    return <p className="small faint bat-chart-empty">{t('battery.chartEmpty')}</p>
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
          aria-label={t(`battery.chartAria.${range}`, {
            device: name,
            from: fmt.percent(first.p),
            fromTime: clock(first.t, range, fmt),
            to: fmt.percent(last.p),
            toTime: clock(last.t, range, fmt)
          })}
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
          {fmt.percent(100)}
        </span>
        <span className="bat-axis bat-axis-mid" aria-hidden="true">
          {fmt.percent(50)}
        </span>
      </div>
      <div className="row between small faint bat-chart-foot">
        <span>{t(`battery.ago.${range}`)}</span>
        <span className="bat-readout">
          {shown
            ? t(shown.c ? 'battery.readoutCharging' : 'battery.readout', { time: clock(shown.t, range, fmt), percent: fmt.percent(shown.p) })
            : charging.length > 0
              ? t('battery.chargingBand')
              : ''}
        </span>
        <span>{t('battery.now')}</span>
      </div>
    </div>
  )
}

function DeviceCard({ d, range, now }: { d: BatteryDeviceView; range: Range; now: number }): ReactNode {
  const i18n = useI18n()
  const { t, fmt } = i18n
  const meterId = useId()
  const on = d.state === 'on'
  const tone = !on ? 'idle' : d.charging ? 'charging' : d.low ? 'low' : 'normal'
  return (
    <Card
      title={d.name}
      icon={d.kind === 'headset' ? Headphones : Mouse}
      actions={
        <Badge tone={!on ? 'default' : d.charging ? 'ok' : d.low ? 'danger' : 'accent'} live={on}>
          {d.low ? t('battery.batteryLow') : stateText(d, t)}
        </Badge>
      }
    >
      <div className="stack">
        <div className={`bat-level ${tone}`}>
          <div className="bat-number">
            <span className="big-number" id={meterId}>
              {d.percent === null ? '--' : fmt.percent(d.percent)}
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
            aria-valuetext={
              d.percent === null ? t('battery.valueUnknown') : t(on ? 'battery.valueText' : 'battery.valueTextLast', { percent: fmt.number(d.percent) })
            }
          >
            <span className="bat-fill" style={{ width: `${d.percent ?? 0}%` }} />
          </div>
        </div>
        <div className="stack tight">
          {on && <span>{estimateText(d.estimate, i18n)}</span>}
          {!on && d.percent !== null && d.seenAt !== null && <span>{t('battery.lastLevel', { ago: agoText(d.seenAt, now, t) })}</span>}
          {!on && d.percent === null && <span>{t('battery.noLevelYet')}</span>}
          <span className="small muted">
            {on && d.estimate.kind === 'left' ? t('battery.linkUsage', { link: linkText(d.link, t), rate: fmt.percent(d.estimate.perHour, 1) }) : linkText(d.link, t)}
          </span>
        </div>
        <HistoryChart name={d.name} samples={d.history} range={range} now={now} />
      </div>
    </Card>
  )
}

export function BatteryPage(): ReactNode {
  const { t, fmt } = useI18n()
  const { run } = useApp()
  const { snapshot, error, setSnapshot } = useBattery()
  const [range, setRange] = useState<Range>('24h')
  const now = useNow(30_000)

  if (error) {
    return (
      <div className="page">
        <PageHead title={t('battery.title')} />
        <Notice tone="danger" title={t('battery.loadFailed')}>
          {error}
        </Notice>
      </div>
    )
  }
  if (!snapshot) {
    return (
      <div className="page">
        <PageHead title={t('battery.title')} />
        <Spinner label={t('battery.loading')} />
      </div>
    )
  }

  const apply = (s: BatterySnapshot | undefined): void => {
    if (s) setSnapshot(s)
  }
  const save = (patch: BatterySettingsPatch): void => void run(t('battery.saveSetting'), () => invoke('battery:set', patch)).then(apply)
  const s = snapshot.settings
  const asking = s.enabled && snapshot.mode !== 'safe-mode'

  return (
    <div className="page">
      <PageHead
        title={t('battery.title')}
        sub={t('battery.sub')}
        actions={
          <>
            <Segmented
              label={t('battery.historyRange')}
              value={range}
              onChange={setRange}
              options={[
                { value: '24h', label: t('battery.range.24h') },
                { value: '7d', label: t('battery.range.7d') }
              ]}
            />
            <AsyncButton icon={RefreshCw} disabled={!asking} onRun={() => run(t('battery.checkRun'), () => invoke('battery:refresh')).then(apply)}>
              {t('battery.checkNow')}
            </AsyncButton>
          </>
        }
      />
      <div className="stack">
        {snapshot.mode === 'safe-mode' && <Notice title={t('battery.safeTitle')}>{t('battery.safeBody')}</Notice>}
        {snapshot.mode === 'fixture' && <Notice title={t('battery.fixtureTitle')}>{t('battery.fixtureBody')}</Notice>}
        {snapshot.loadError && (
          <Notice tone="warn" title={t('battery.historyErrorTitle')}>
            <p>{t('battery.historyErrorBody', { error: snapshot.loadError })}</p>
            <AsyncButton size="small" onRun={() => run(t('battery.resetRun'), () => invoke('battery:resetBroken')).then(apply)}>
              {t('battery.resetButton')}
            </AsyncButton>
          </Notice>
        )}
        {snapshot.problems.map((p) => (
          <Notice key={p} tone="warn">
            {p}
          </Notice>
        ))}
        {!s.enabled && <Notice title={t('battery.offTitle')}>{t('battery.offBody')}</Notice>}

        {snapshot.devices.length === 0 ? (
          <Card>
            <EmptyState icon={BatteryMedium} title={asking && snapshot.checkedAt === null ? t('battery.looking') : t('battery.noneAnswered')}>
              {t('battery.emptyBody')}
            </EmptyState>
          </Card>
        ) : (
          <div className="grid cols-2 bat-grid">
            {snapshot.devices.map((d) => (
              <DeviceCard key={d.id} d={d} range={range} now={now} />
            ))}
          </div>
        )}

        <Card title={t('battery.notices')} icon={BellRing}>
          <div className="stack">
            <SwitchRow title={t('battery.read.title')} desc={t('battery.read.desc')} checked={s.enabled} onChange={(v) => save({ enabled: v })} />
            <SwitchRow title={t('battery.taskbar.title')} desc={t('battery.taskbar.desc')} checked={s.taskbar} disabled={!s.enabled} onChange={(v) => save({ taskbar: v })} />
            <SwitchRow
              title={t('battery.low.title')}
              desc={t('battery.low.desc', { critical: fmt.percent(CRITICAL_PERCENT) })}
              checked={s.notifyLow}
              disabled={!s.enabled}
              onChange={(v) => save({ notifyLow: v })}
            />
            <div className="row between">
              <span>{t('battery.lowMeans')}</span>
              <Segmented
                label={t('battery.lowLevel')}
                value={String(s.lowThreshold)}
                onChange={(v) => save({ lowThreshold: LOW_THRESHOLDS.find((x) => String(x) === v) ?? s.lowThreshold })}
                options={LOW_THRESHOLDS.map((x) => ({ value: String(x), label: fmt.percent(x) }))}
              />
            </div>
            <SwitchRow title={t('battery.full.title')} checked={s.notifyFull} disabled={!s.enabled} onChange={(v) => save({ notifyFull: v })} />
            {snapshot.checkedAt !== null && asking && <span className="small faint">{t('battery.lastAsked', { ago: agoText(snapshot.checkedAt, now, t) })}</span>}
          </div>
        </Card>
      </div>
    </div>
  )
}
