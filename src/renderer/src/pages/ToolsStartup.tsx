import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { Power, RotateCcw } from 'lucide-react'
import type { StartupEntry, StartupImpact, StartupList } from '../../../shared/extras'
import { invoke } from '../api'
import { errorMessage } from '../errors'
import { useApp } from '../state'
import { useI18n } from '../i18n'
import { AsyncButton, Badge, Button, Card, Modal, Notice, Spinner, Switch } from '../components/ui'
import './startup.css'

const IMPACT_TONE: Record<StartupImpact, 'default' | 'warn' | 'accent'> = { high: 'warn', medium: 'accent', low: 'default', unknown: 'default' }

export function StartupTool({ active }: { active: boolean }): ReactNode {
  const { t, locale } = useI18n()
  const { run } = useApp()
  const when = (iso: string): string => new Date(iso).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' })
  const [list, setList] = useState<StartupList | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmSelf, setConfirmSelf] = useState<StartupEntry | null>(null)

  const load = useCallback(async () => {
    try {
      setList(await invoke('startup:list'))
      setError(null)
    } catch (err) {
      setError(errorMessage(err))
    }
  }, [])
  useEffect(() => {
    if (active && list === null && error === null) void load()
  }, [active, list, error, load])

  const set = async (entry: StartupEntry, enabled: boolean): Promise<void> => {
    const next = await run(enabled ? t('tools.startup.turnOn', { name: entry.name }) : t('tools.startup.turnOff', { name: entry.name }), () => invoke('startup:set', entry.id, enabled))
    if (next) setList(next)
  }

  if (error) {
    return (
      <Notice tone="danger" title={t('tools.startup.readError')}>
        {error}
        <div className="btn-row" style={{ marginTop: 10 }}>
          <Button onClick={() => void load()}>{t('tools.tryAgain')}</Button>
        </div>
      </Notice>
    )
  }
  if (!list) return <Spinner label={t('tools.startup.reading')} />

  const enabledCount = list.entries.filter((e) => e.enabled).length
  const recent = list.changes.filter((c) => !c.undone).slice(0, 8)

  return (
    <div className="stack">
      <Notice tone="info" title={t('tools.startup.whatTitle')}>
        {t('tools.startup.what')}
      </Notice>
      {list.safeMode && <Notice tone="warn">{t('tools.startup.safe')}</Notice>}
      {list.problems.length > 0 && (
        <Notice tone="warn" title={t('tools.startup.problemsTitle')}>
          <ul className="startup-problems">
            {list.problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </Notice>
      )}
      <Card
        title={t('tools.startup.listTitle', { on: enabledCount, total: list.entries.length })}
        icon={Power}
        actions={
          <Button size="small" onClick={() => void load()}>
            {t('tools.refresh')}
          </Button>
        }
      >
        {list.entries.length === 0 ? (
          <p className="muted small" style={{ margin: 0 }}>
            {t('tools.startup.empty')}
          </p>
        ) : (
          <table className="table startup-table">
            <thead>
              <tr>
                <th scope="col">{t('tools.program')}</th>
                <th scope="col">{t('tools.startup.colPublisher')}</th>
                <th scope="col">{t('tools.startup.colImpact')}</th>
                <th scope="col">{t('tools.startup.colOn')}</th>
              </tr>
            </thead>
            <tbody>
              {list.entries.map((e) => (
                <tr key={e.id} className={e.enabled ? undefined : 'startup-off'}>
                  <th scope="row">
                    <div className="startup-name">
                      {e.name}
                      {e.isSelf && <Badge tone="accent">{t('tools.startup.thisApp')}</Badge>}
                    </div>
                    <div className="startup-path mono small faint" title={e.command}>
                      {e.path ?? e.command}
                    </div>
                    <div className="small faint">{t(`tools.startup.source.${e.source}`)}</div>
                  </th>
                  <td>{e.publisher ?? <span className="faint">{t('tools.startup.unknown')}</span>}</td>
                  <td>
                    <span title={e.impactNote}>
                      <Badge tone={IMPACT_TONE[e.impact]}>{t(`tools.startup.impact.${e.impact}`)}</Badge>
                    </span>
                  </td>
                  <td>
                    <div title={e.readOnlyReason ?? undefined}>
                      <Switch
                        label={t('tools.startup.switch', { name: e.name })}
                        checked={e.enabled}
                        disabled={!e.canChange}
                        onChange={(v) => {
                          if (e.isSelf && !v) setConfirmSelf(e)
                          else void set(e, v)
                        }}
                      />
                    </div>
                    {!e.canChange && <div className="small faint">{t('tools.startup.needsAdmin')}</div>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <Card title={t('tools.startup.recentTitle')} icon={RotateCcw}>
        {recent.length === 0 ? (
          <p className="muted small" style={{ margin: 0 }}>
            {t('tools.startup.noChanges')}
          </p>
        ) : (
          <ul className="startup-changes">
            {recent.map((c) => (
              <li key={c.id}>
                <span>
                  <strong>{c.name}</strong> <span className="muted small">{when(c.at)}</span>
                </span>
                <AsyncButton
                  size="small"
                  onRun={async () => {
                    const next = await run(t('tools.startup.undoRun'), () => invoke('startup:undo', c.id), t('tools.startup.undoDone', { name: c.name }))
                    if (next) setList(next)
                  }}
                >
                  {t('tools.startup.undo')}
                </AsyncButton>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {confirmSelf && (
        <Modal
          title={t('tools.startup.selfTitle')}
          onClose={() => setConfirmSelf(null)}
          footer={
            <>
              <Button onClick={() => setConfirmSelf(null)}>{t('tools.startup.keep')}</Button>
              <AsyncButton
                variant="primary"
                onRun={async () => {
                  const entry = confirmSelf
                  setConfirmSelf(null)
                  await set(entry, false)
                }}
              >
                {t('tools.startup.turnItOff')}
              </AsyncButton>
            </>
          }
        >
          <p style={{ margin: 0 }}>
            {t('tools.startup.selfBody')}
          </p>
        </Modal>
      )}
    </div>
  )
}
