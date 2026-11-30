import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { ClipboardPaste, Plus, Search, Undo2, X } from 'lucide-react'
import type { HostlistEditResult, HostlistOverview, HostlistView } from '../../../../shared/zapret'
import { HOSTLIST_HISTORY_LIMIT } from '../../../../shared/zapret'
import { invoke } from '../../api'
import { useApp } from '../../state'
import { useT } from '../../i18n'
import { AsyncButton, Badge, Button, Card, Field, Notice } from '../../components/ui'
import { defaultProfileId, describeEdit, filterLines, hasDiscordHosts, isRobloxProfile, listsForProfile, nonRobloxHosts, restartTarget, splitPasted } from './logic'

export function Hostlists(): ReactNode {
  const { status, run } = useApp()
  const t = useT()
  const [overview, setOverview] = useState<HostlistOverview | null>(null)
  const [profileId, setProfileId] = useState<string | null>(null)
  const [file, setFile] = useState<string | null>(null)
  const [view, setView] = useState<HostlistView | null>(null)
  const [query, setQuery] = useState('')
  const [site, setSite] = useState('')
  const [pasted, setPasted] = useState('')
  const [feedback, setFeedback] = useState<string[] | null>(null)

  const loadOverview = useCallback(async (): Promise<void> => {
    const o = await run(t('bypass.hostlists.readRun'), () => invoke('zapret:hostlists'))
    if (!o) return
    setOverview(o)
    setProfileId((cur) => cur ?? defaultProfileId(o))
  }, [run, t])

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
    void run(t('bypass.hostlists.readListRun'), () => invoke('zapret:hostlistView', file)).then((v) => alive && v && setView(v))
    return () => {
      alive = false
    }
  }, [file, run, t])

  const applyResult = (r: HostlistEditResult): void => {
    setView(r.view)
    setFeedback(describeEdit(r, t))
    void loadOverview()
  }

  const edit = async (kind: 'add', inputs: string[]): Promise<void> => {
    if (!file) return
    const r = await run(t('bypass.hostlists.editRun'), () => invoke('zapret:hostlistEdit', file, { kind, inputs }))
    if (r) applyResult(r)
  }

  if (!overview) return <p className="muted">{t('bypass.hostlists.reading')}</p>
  if (!overview.available) {
    return (
      <Notice tone="info" title={t('bypass.hostlists.unavailable')}>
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
        <Notice tone="warn" title={t('bypass.hostlists.notReachTitle')}>
          {overview.warning}
        </Notice>
      )}
      <Notice tone="info" title={t('bypass.hostlists.nextStartTitle')}>
        {restart ? t('bypass.hostlists.nextStartRestart') : t('bypass.hostlists.nextStart')}
      </Notice>

      <Card
        title={t('bypass.hostlists.title')}
        actions={
          <>
            <AsyncButton
              icon={Undo2}
              disabled={overview.historyCount === 0}
              title={overview.lastEdit ? t('bypass.hostlists.undoTitle', { label: overview.lastEdit.label }) : t('bypass.hostlists.nothingToUndo')}
              onRun={() =>
                run(t('bypass.hostlists.undoRun'), async () => {
                  const r = await invoke('zapret:hostlistUndo')
                  setFeedback([t('bypass.hostlists.undone', { label: r.label })])
                  setFile(r.file)
                  setView(r.view)
                  await loadOverview()
                })
              }
            >
              {t('bypass.hostlists.undo', { n: overview.historyCount, max: HOSTLIST_HISTORY_LIMIT })}
            </AsyncButton>
            {restart && (
              <AsyncButton
                onRun={() =>
                  run(
                    t('bypass.hostlists.restart'),
                    async () => {
                      await invoke('bypass:stop')
                      await invoke('bypass:start', restart)
                    },
                    t('bypass.hostlists.restarted')
                  )
                }
              >
                {t('bypass.hostlists.restart')}
              </AsyncButton>
            )}
          </>
        }
      >
        <div className="stack">
          <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
            <Field label={t('bypass.hostlists.profile')} htmlFor="hl-profile">
              <select id="hl-profile" className="input" value={profileId ?? ''} onChange={(e) => setProfileId(e.target.value)}>
                {overview.profiles.map((p) => (
                  <option key={p.profileId} value={p.profileId}>
                    {p.profileName}
                  </option>
                ))}
              </select>
            </Field>
            <Field label={t('bypass.hostlists.listFile')} htmlFor="hl-file">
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
              {t('bypass.hostlists.outside', { files: profile.outside.join(', ') })}
            </p>
          )}

          {roblox && view && (
            <div className="stack tight" aria-label={t('bypass.hostlists.robloxAria')}>
              <span className="faint small">{t('bypass.hostlists.robloxNeeds')}</span>
              <div className="btn-row">
                {view.robloxCoverage.map((c) => (
                  <Badge key={c.host} tone={c.present ? 'ok' : 'warn'}>
                    {c.present ? (c.by === c.host ? t('bypass.hostlists.hostInList', { host: c.host }) : t('bypass.hostlists.hostCovered', { host: c.host, by: c.by ?? '' })) : t('bypass.hostlists.hostMissing', { host: c.host })}
                  </Badge>
                ))}
              </div>
            </div>
          )}

          {roblox && view && nonRobloxHosts(view.hosts).length > 0 && (
            <Notice tone="warn" title={t('bypass.hostlists.otherSitesTitle')}>
              {hasDiscordHosts(view.hosts)
                ? t('bypass.hostlists.otherSitesDiscord', { hosts: nonRobloxHosts(view.hosts).join(', ') })
                : t('bypass.hostlists.otherSites', { hosts: nonRobloxHosts(view.hosts).join(', ') })}
              <div className="btn-row" style={{ marginTop: 8 }}>
                <AsyncButton
                  variant="primary"
                  onRun={async () => {
                    if (!file) return
                    const r = await run(t('bypass.hostlists.robloxOnly'), () => invoke('zapret:hostlistEdit', file, { kind: 'remove', hosts: nonRobloxHosts(view.hosts) }))
                    if (r) applyResult(r)
                  }}
                >
                  {t('bypass.hostlists.robloxOnly')}
                </AsyncButton>
              </div>
            </Notice>
          )}

          <div className="divider" />
          <Field label={t('bypass.hostlists.addSite')} htmlFor="hl-site" hint={t('bypass.hostlists.addSiteHint')}>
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
                {t('bypass.hostlists.add')}
              </AsyncButton>
            </div>
          </Field>
          <Field label={t('bypass.hostlists.addMany')} htmlFor="hl-paste">
            <textarea id="hl-paste" className="input" rows={3} value={pasted} spellCheck={false} onChange={(e) => setPasted(e.target.value)} placeholder={t('bypass.hostlists.pastePlaceholder')} />
          </Field>
          <div className="btn-row">
            <AsyncButton
              icon={ClipboardPaste}
              onRun={() =>
                run(t('bypass.hostlists.clipboardRun'), async () => {
                  setPasted(await invoke('zapret:readClipboard'))
                })
              }
            >
              {t('bypass.hostlists.paste')}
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
              {t('bypass.hostlists.addThese')}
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

      <Card title={file ?? t('bypass.hostlists.list')} actions={view ? <Badge>{t('bypass.hostlists.domains', { count: view.hosts.length })}</Badge> : undefined}>
        <div className="stack">
          <div className="btn-row">
            <Search size={16} aria-hidden="true" />
            <input aria-label={t('bypass.hostlists.searchAria')} className="input" style={{ flex: 1 }} value={query} placeholder={t('bypass.hostlists.search')} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <div className="log" role="list" aria-label={t('bypass.hostlists.linesAria')}>
            {filtered.shown.length === 0 ? (
              <span className="faint">{view ? t('bypass.hostlists.noMatch') : t('bypass.hostlists.readingShort')}</span>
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
                      aria-label={t('bypass.hostlists.removeAria', { host: l.host })}
                      onClick={() => {
                        if (!file || !l.host) return
                        const host = l.host
                        void run(t('bypass.hostlists.removeRun'), () => invoke('zapret:hostlistEdit', file, { kind: 'remove', hosts: [host] })).then((r) => r && applyResult(r))
                      }}
                    />
                  )}
                </div>
              ))
            )}
          </div>
          {filtered.hidden > 0 && <span className="faint small">{t('bypass.hostlists.moreMatch', { count: filtered.hidden })}</span>}
        </div>
      </Card>
    </div>
  )
}
