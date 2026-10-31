import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { ClipboardPaste, Plus, Search, Undo2, X } from 'lucide-react'
import type { HostlistEditResult, HostlistOverview, HostlistView } from '../../../../shared/zapret'
import { HOSTLIST_HISTORY_LIMIT } from '../../../../shared/zapret'
import { invoke } from '../../api'
import { useApp } from '../../state'
import { AsyncButton, Badge, Button, Card, Field, Notice } from '../../components/ui'
import { defaultProfileId, describeEdit, filterLines, hasDiscordHosts, isRobloxProfile, listsForProfile, nonRobloxHosts, restartTarget, splitPasted } from './logic'

export function Hostlists(): ReactNode {
  const { status, run } = useApp()
  const [overview, setOverview] = useState<HostlistOverview | null>(null)
  const [profileId, setProfileId] = useState<string | null>(null)
  const [file, setFile] = useState<string | null>(null)
  const [view, setView] = useState<HostlistView | null>(null)
  const [query, setQuery] = useState('')
  const [site, setSite] = useState('')
  const [pasted, setPasted] = useState('')
  const [feedback, setFeedback] = useState<string[] | null>(null)

  const loadOverview = useCallback(async (): Promise<void> => {
    const o = await run('Read hostlists', () => invoke('zapret:hostlists'))
    if (!o) return
    setOverview(o)
    setProfileId((cur) => cur ?? defaultProfileId(o))
  }, [run])

  useEffect(() => {
    void loadOverview()
  }, [loadOverview])

  const files = useMemo(() => (overview ? listsForProfile(overview, profileId) : []), [overview, profileId])
  useEffect(() => {
    setFile((cur) => (cur && files.includes(cur) ? cur : (files[0] ?? null)))
  }, [files])

  useEffect(() => {
    let alive = true
    if (!file) {
      setView(null)
      return
    }
    void run('Read list', () => invoke('zapret:hostlistView', file)).then((v) => alive && v && setView(v))
    return () => {
      alive = false
    }
  }, [file, run])

  const applyResult = (r: HostlistEditResult): void => {
    setView(r.view)
    setFeedback(describeEdit(r))
    void loadOverview()
  }

  const edit = async (kind: 'add', inputs: string[]): Promise<void> => {
    if (!file) return
    const r = await run('Edit hostlist', () => invoke('zapret:hostlistEdit', file, { kind, inputs }))
    if (r) applyResult(r)
  }

  if (!overview) return <p className="muted">Reading the hostlists...</p>
  if (!overview.available) {
    return (
      <Notice tone="info" title="Hostlist editor is not available yet">
        {overview.reason}
      </Notice>
    )
  }

  const filtered = view ? filterLines(view.lines, query) : { shown: [], hidden: 0 }
  const profile = overview.profiles.find((p) => p.profileId === profileId)
  const restart = restartTarget(status.bypass)
  const roblox = isRobloxProfile(profileId, profile?.profileName)

  return (
    <div className="stack">
      {overview.warning && (
        <Notice tone="warn" title="Edits here would not reach your profiles">
          {overview.warning}
        </Notice>
      )}
      <Notice tone="info" title="Changes apply the next time a profile starts">
        winws reads its hostlist when it starts. After editing, start the profile again{restart ? ' (the Restart button below does that)' : ''}.
      </Notice>

      <Card
        title="Hostlist"
        actions={
          <>
            <AsyncButton
              icon={Undo2}
              disabled={overview.historyCount === 0}
              title={overview.lastEdit ? `Undo: ${overview.lastEdit.label}` : 'Nothing to undo'}
              onRun={() =>
                run('Undo', async () => {
                  const r = await invoke('zapret:hostlistUndo')
                  setFeedback([`Undone: ${r.label}`])
                  setFile(r.file)
                  setView(r.view)
                  await loadOverview()
                })
              }
            >
              Undo last edit ({overview.historyCount}/{HOSTLIST_HISTORY_LIMIT})
            </AsyncButton>
            {restart && (
              <AsyncButton
                onRun={() =>
                  run(
                    'Restart bypass',
                    async () => {
                      await invoke('bypass:stop')
                      await invoke('bypass:start', restart)
                    },
                    'Bypass restarted'
                  )
                }
              >
                Restart bypass
              </AsyncButton>
            )}
          </>
        }
      >
        <div className="stack">
          <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
            <Field label="Profile" htmlFor="hl-profile">
              <select id="hl-profile" className="input" value={profileId ?? ''} onChange={(e) => setProfileId(e.target.value)}>
                {overview.profiles.map((p) => (
                  <option key={p.profileId} value={p.profileId}>
                    {p.profileName}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="List file" htmlFor="hl-file">
              <select id="hl-file" className="input" value={file ?? ''} onChange={(e) => setFile(e.target.value)}>
                {files.map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          {profile && profile.outside.length > 0 && (
            <p className="faint small" style={{ margin: 0 }}>
              This profile also reads {profile.outside.join(', ')}, which is outside the app's lists folder and not editable here.
            </p>
          )}

          {roblox && view && (
            <div className="stack tight" aria-label="Roblox hosts">
              <span className="faint small">The Roblox preset needs these hosts (nothing is added for you):</span>
              <div className="btn-row">
                {view.robloxCoverage.map((c) => (
                  <Badge key={c.host} tone={c.present ? 'ok' : 'warn'}>
                    {c.host}: {c.present ? (c.by === c.host ? 'in the list' : `covered by ${c.by ?? ''}`) : 'missing'}
                  </Badge>
                ))}
              </div>
            </div>
          )}

          {roblox && view && nonRobloxHosts(view.hosts).length > 0 && (
            <Notice tone="warn" title="This Roblox list holds other sites">
              {hasDiscordHosts(view.hosts) ? 'Discord is in this list: it can break Discord screen sharing. ' : ''}
              The Roblox preset only needs roblox.com and rbxcdn.com. Other sites in the list: {nonRobloxHosts(view.hosts).join(', ')}.
              <div className="btn-row" style={{ marginTop: 8 }}>
                <AsyncButton
                  variant="primary"
                  onRun={async () => {
                    if (!file) return
                    const r = await run('Roblox only', () => invoke('zapret:hostlistEdit', file, { kind: 'remove', hosts: nonRobloxHosts(view.hosts) }))
                    if (r) applyResult(r)
                  }}
                >
                  Keep Roblox only
                </AsyncButton>
              </div>
            </Notice>
          )}

          <div className="divider" />
          <Field label="Add a site" htmlFor="hl-site" hint="Type or paste the site you are on (an address like https://www.example.com/page works). Lower-cased and de-duplicated; a domain also covers its subdomains.">
            <div className="btn-row">
              <input
                id="hl-site"
                className="input"
                style={{ flex: 1 }}
                value={site}
                placeholder="example.com"
                spellCheck={false}
                onChange={(e) => setSite(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && site.trim() !== '') void edit('add', [site.trim()]).then(() => setSite(''))
                }}
              />
              <AsyncButton
                variant="primary"
                icon={Plus}
                disabled={site.trim() === '' || !file}
                onRun={async () => {
                  await edit('add', [site.trim()])
                  setSite('')
                }}
              >
                Add
              </AsyncButton>
            </div>
          </Field>
          <Field label="Add many (paste a list)" htmlFor="hl-paste">
            <textarea id="hl-paste" className="input" rows={3} value={pasted} spellCheck={false} onChange={(e) => setPasted(e.target.value)} placeholder="one domain per line; # comments are ignored" />
          </Field>
          <div className="btn-row">
            <AsyncButton
              icon={ClipboardPaste}
              onRun={() =>
                run('Read clipboard', async () => {
                  setPasted(await invoke('zapret:readClipboard'))
                })
              }
            >
              Paste from clipboard
            </AsyncButton>
            <AsyncButton
              variant="primary"
              disabled={pasted.trim() === '' || !file}
              onRun={async () => {
                const inputs = splitPasted(pasted)
                if (inputs.length === 0) return
                await edit('add', inputs)
                setPasted('')
              }}
            >
              Add these
            </AsyncButton>
          </div>

          {feedback && (
            <div className="stack tight" role="status">
              {feedback.map((l) => (
                <span key={l} className="small">
                  {l}
                </span>
              ))}
            </div>
          )}
        </div>
      </Card>

      <Card title={file ?? 'List'} actions={view ? <Badge>{view.hosts.length} domains</Badge> : undefined}>
        <div className="stack">
          <div className="btn-row">
            <Search size={16} aria-hidden="true" />
            <input aria-label="Search the list" className="input" style={{ flex: 1 }} value={query} placeholder="Search" onChange={(e) => setQuery(e.target.value)} />
          </div>
          <div className="log" role="list" aria-label="Hostlist lines">
            {filtered.shown.length === 0 ? (
              <span className="faint">{view ? 'No lines match.' : 'Reading...'}</span>
            ) : (
              filtered.shown.map((l, i) => (
                <div key={`${i}-${l.text}`} className="line" role="listitem" style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <span className={l.kind === 'host' ? 'mono' : 'faint mono'} style={{ flex: 1, whiteSpace: 'pre-wrap' }}>
                    {l.text === '' ? ' ' : l.text}
                  </span>
                  {l.kind === 'host' && l.host && (
                    <Button
                      size="small"
                      variant="ghost"
                      iconOnly
                      icon={X}
                      aria-label={`Remove ${l.host}`}
                      onClick={() => {
                        if (!file || !l.host) return
                        const host = l.host
                        void run('Remove domain', () => invoke('zapret:hostlistEdit', file, { kind: 'remove', hosts: [host] })).then((r) => r && applyResult(r))
                      }}
                    />
                  )}
                </div>
              ))
            )}
          </div>
          {filtered.hidden > 0 && <span className="faint small">{filtered.hidden} more lines match; narrow the search to see them.</span>}
        </div>
      </Card>
    </div>
  )
}
