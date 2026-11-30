import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { FileDown, Plus, Save, ScrollText, ShieldCheck, Trash } from 'lucide-react'
import type { BypassProfile } from '../../../shared/schemas'
import type { LogLine } from '../../../shared/types'
import { invoke, on } from '../api'
import { useApp, useNow } from '../state'
import { AsyncButton, Badge, Button, Card, Field, Notice, PageHead, Segmented } from '../components/ui'
import { BypassBadge } from '../components/status'
import { formatUptime, slug, timeOfDay } from '../format'
// zapret: begin
import type { ZapretOverview } from '../../../shared/zapret'
import { BypassExtra } from './bypass-extra/BypassExtra'
// zapret: end
import { DependencyCard } from '../components/DependencyCard' // deps

function useBypassLog(): LogLine[] {
  const [lines, setLines] = useState<LogLine[]>([])
  useEffect(() => {
    let alive = true
    void invoke('bypass:logs').then((l) => alive && setLines(l))
    const off = on('bypass:log', (line) => setLines((prev) => [...prev.slice(-999), line]))
    return () => {
      alive = false
      off()
    }
  }, [])
  return lines
}

function LogView({ lines }: { lines: LogLine[] }): ReactNode {
  const [filter, setFilter] = useState<'all' | 'winws' | 'app'>('all')
  const ref = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const shown = lines.filter((l) => filter === 'all' || (filter === 'app' ? l.stream === 'app' : l.stream !== 'app'))
  useEffect(() => {
    const el = ref.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [shown.length])
  return (
    <div className="stack">
      <Segmented
        label="Log filter"
        value={filter}
        onChange={setFilter}
        options={[
          { value: 'all', label: 'All' },
          { value: 'winws', label: 'winws output' },
          { value: 'app', label: 'App events' }
        ]}
      />
      <div
        className="log"
        ref={ref}
        role="log"
        aria-label="Bypass log"
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
        }}
      >
        {shown.length === 0 ? (
          <span className="faint">Nothing logged yet. winws output appears here while the app runs the bypass.</span>
        ) : (
          shown.map((l, i) => (
            <div key={`${l.at}-${i}`} className="line">
              <span className="time">{timeOfDay(l.at)}</span>
              <span className={l.stream === 'stdout' ? '' : l.stream}>{l.text}</span>
            </div>
          ))
        )}
      </div>
    </div>
  )
}

export function BypassPage(): ReactNode {
  const { data, status, run, info } = useApp()
  const now = useNow()
  const lines = useBypassLog()
  const [selectedId, setSelectedId] = useState<string>(data.bypassProfiles[0]?.id ?? '')
  const selected = data.bypassProfiles.find((p) => p.id === selectedId) ?? null
  const [draft, setDraft] = useState<{ name: string; args: string } | null>(null)
  const [batName, setBatName] = useState('roblox.bat')
  const b = status.bypass
  // zapret: begin
  /** No Zapret yet: Settings points at the app's own copy and nothing was imported into it (from the Zapret section's status). */
  const [noZapret, setNoZapret] = useState(false)
  const onZapretOverview = useCallback((o: ZapretOverview) => setNoZapret(o.bundle.settingsPointsHere && o.bundle.record === null), [])
  // zapret: end

  useEffect(() => {
    setDraft(selected ? { name: selected.name, args: selected.args.join('\n') } : null)
  }, [selected])

  const draftProfile = (): BypassProfile | null =>
    selected && draft
      ? {
          id: selected.id,
          name: draft.name.trim(),
          args: draft.args
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter((s) => s !== ''),
          builtIn: selected.builtIn
        }
      : null
  const dirty = selected !== null && draft !== null && (draft.name !== selected.name || draft.args !== selected.args.join('\n'))

  const newProfile = async (): Promise<void> => {
    const base = 'custom'
    let id = base
    for (let i = 2; data.bypassProfiles.some((p) => p.id === id); i++) id = `${base}-${i}`
    const r = await run('New profile', () =>
      invoke('bypass:saveProfile', { id, name: 'Custom profile', args: ['--wf-tcp=443', '--filter-tcp=443', '--hostlist=list.txt', '--dpi-desync=fake,split2'], builtIn: false })
    )
    if (r) setSelectedId(id)
  }

  const running = b.state === 'running'
  const startBlocked = b.state === 'external' || b.state === 'starting' || b.state === 'stopping' || info.safeMode || status.helper.state === 'not-installed'

  return (
    <div className="page">
      <PageHead title="Bypass" sub={`Zapret winws profiles. winws runs from ${data.settings.zapretDir} through the admin helper; it needs admin rights for its network driver.`} />

      <div className="stack" style={{ marginBottom: 16 }}>
        {b.state === 'external' && (
          <Notice tone="info" title={`winws is already running outside the app (PID ${b.externalPids.join(', ')})`}>
            Probably your "Zapret Roblox Bypass" scheduled task. The app leaves it alone and will not start a second winws, because two would fight over the same traffic. Stop that one first if you want the app to run a profile.
          </Notice>
        )}
        {b.state === 'error' && b.message && <Notice tone="danger" title="Bypass problem">{b.message}</Notice>}
        {noZapret && (
          <Notice tone="warn" title="Zapret is not imported yet">
            The bypass runs winws from Zapret, which does not come with the app. Import it from your Zapret folder in "Zapret in the app" below (Zapret files).
          </Notice>
        )}
        {noZapret && <DependencyCard id="zapret" place="bypass" /> /* deps */}
        {status.helper.state === 'not-installed' && !info.safeMode && (
          <Notice tone="warn" title="The admin helper is not set up">
            Starting winws needs the one-time helper setup in Settings.
          </Notice>
        )}
      </div>

      <div className="grid sidebar-layout">
        <Card title="Profiles" icon={ShieldCheck} actions={<Button size="small" icon={Plus} onClick={() => void newProfile()}>New</Button>}>
          <div className="list" role="listbox" aria-label="Bypass profiles">
            {data.bypassProfiles.map((p) => (
              <button key={p.id} type="button" role="option" className="list-item" aria-selected={p.id === selectedId} onClick={() => setSelectedId(p.id)}>
                <div className="grow">
                  <div className="title">{p.name}</div>
                  <div className="sub">{p.args.length} arguments{p.builtIn ? ' - built in' : ''}</div>
                </div>
                {b.profileId === p.id && running && (
                  <Badge tone="ok" live>
                    On
                  </Badge>
                )}
              </button>
            ))}
          </div>
          <div className="divider" />
          {!data.bypassProfiles.some((p) => p.id === 'roblox') && (
            <AsyncButton
              size="small"
              icon={Plus}
              onRun={async () => {
                const r = await run('Add Roblox preset', () => invoke('bypass:addRobloxPreset'))
                if (r) setSelectedId('roblox')
              }}
            >
              Add Roblox preset
            </AsyncButton>
          )}
          <p className="faint small" style={{ margin: 0 }}>
            Games can start a profile automatically when they launch (Games page).
          </p>
        </Card>

        <div className="stack">
          {selected && draft && (
            <Card
              title={selected.name}
              actions={
                <>
                  <BypassBadge s={b.profileId === selected.id || b.state === 'external' ? b : { ...b, state: 'stopped' }} />
                  {running && b.profileId === selected.id ? (
                    <AsyncButton variant="danger" onRun={() => run('Stop bypass', () => invoke('bypass:stop'))}>
                      Stop
                    </AsyncButton>
                  ) : (
                    <AsyncButton variant="primary" disabled={startBlocked || running || dirty} onRun={() => run('Start bypass', () => invoke('bypass:start', selected.id))}>
                      Start
                    </AsyncButton>
                  )}
                </>
              }
            >
              <div className="stack">
                {running && b.profileId === selected.id && (
                  <div className="stat-row">
                    <div className="stat">
                      <span className="label">PID</span>
                      <span className="value">{b.pid}</span>
                    </div>
                    <div className="stat">
                      <span className="label">Uptime</span>
                      <span className="value">{formatUptime(b.startedAt, now)}</span>
                    </div>
                    {b.autoStartedFor && (
                      <div className="stat">
                        <span className="label">Auto-started for</span>
                        <span className="value">{b.autoStartedFor}</span>
                      </div>
                    )}
                  </div>
                )}
                <Field label="Name" htmlFor="bp-name">
                  <input id="bp-name" className="input" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
                </Field>
                <Field
                  label="winws arguments (one per line)"
                  htmlFor="bp-args"
                  hint="Only known winws options are accepted. Files (hostlists, ipsets, fake payloads) must be inside the Zapret folder; relative names are read from binaries\windows-x86_64."
                >
                  <textarea id="bp-args" className="input" rows={9} spellCheck={false} value={draft.args} onChange={(e) => setDraft({ ...draft, args: e.target.value })} />
                </Field>
                <div className="row between">
                  <div className="btn-row">
                    <input aria-label=".bat file in the Zapret folder" className="input" style={{ width: 160 }} value={batName} onChange={(e) => setBatName(e.target.value)} />
                    <AsyncButton
                      icon={FileDown}
                      onRun={() =>
                        run('Read .bat', async () => {
                          const args = await invoke('bypass:readBat', batName.trim())
                          setDraft({ ...draft, args: args.join('\n') })
                        })
                      }
                    >
                      Load arguments from .bat
                    </AsyncButton>
                  </div>
                  <div className="btn-row">
                    {!selected.builtIn && (
                      <AsyncButton
                        variant="ghost"
                        icon={Trash}
                        onRun={() =>
                          run('Delete profile', async () => {
                            await invoke('bypass:deleteProfile', selected.id)
                            setSelectedId(data.bypassProfiles[0]?.id ?? '')
                          })
                        }
                      >
                        Delete
                      </AsyncButton>
                    )}
                    <AsyncButton
                      variant="primary"
                      icon={Save}
                      disabled={!dirty}
                      onRun={() =>
                        run(
                          'Save profile',
                          async () => {
                            const p = draftProfile()
                            if (!p) return
                            await invoke('bypass:saveProfile', { ...p, id: p.id || slug(p.name) })
                          },
                          'Profile saved'
                        )
                      }
                    >
                      Save
                    </AsyncButton>
                  </div>
                </div>
              </div>
            </Card>
          )}

          <Card title="Log" icon={ScrollText}>
            <LogView lines={lines} />
          </Card>
        </div>
      </div>
      {/* zapret: begin */}
      <BypassExtra onOverview={onZapretOverview} />
      {/* zapret: end */}
    </div>
  )
}
