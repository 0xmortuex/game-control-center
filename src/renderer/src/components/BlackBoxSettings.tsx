import { useEffect, useState, type ReactNode } from 'react'
import { Archive, FolderOpen, Trash2 } from 'lucide-react'
import type { BlackBoxSnapshot } from '../../../shared/blackbox'
import { errorMessage, invoke } from '../api'
import { useApp } from '../state'
import { AsyncButton, Button, Card, Field, Modal, Notice, SwitchRow } from './ui'
import { useI18n } from '../i18n'

const DAYS = [30, 90, 180, 365]
const MEGABYTES = [100, 200, 500, 1000]


/** A translated sentence with one value (a folder path) in the monospace font. */
function monoPart(text: string, part: string): ReactNode {
  const i = part === '' ? -1 : text.indexOf(part)
  if (i < 0) return text
  return (
    <>
      {text.slice(0, i)}
      <span className="mono">{part}</span>
      {text.slice(i + part.length)}
    </>
  )
}

/** Settings card for the PC Black Box: on/off, how long to keep, the folder, and clearing it. */
export function BlackBoxSettingsCard(): ReactNode {
  const { t, fmt } = useI18n()
  const mb = (bytes: number): string => t('blackbox.mb', { n: fmt.number(bytes / 1048576, { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false }) })
  const { run } = useApp()
  const [snap, setSnap] = useState<BlackBoxSnapshot | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)

  useEffect(() => {
    let alive = true
    invoke('blackbox:get').then(
      (s) => alive && setSnap(s),
      (e: unknown) => alive && setError(errorMessage(e))
    )
    return () => {
      alive = false
    }
  }, [])

  const set = (patch: Parameters<typeof invoke<'blackbox:set'>>[1]): Promise<void> => run(t('blackbox.set.saveRun'), async () => setSnap(await invoke('blackbox:set', patch)))
  const s = snap?.settings

  return (
    <Card title={t('blackbox.set.title')} icon={Archive}>
      <div className="stack">
        <p className="muted small" style={{ margin: 0 }}>
          {t('blackbox.set.intro')}
        </p>
        {error && <Notice tone="danger">{error}</Notice>}
        {snap?.loadError && (
          <Notice tone="danger" title={t('blackbox.set.brokenTitle')}>
            {snap.loadError}
            <div className="btn-row" style={{ marginTop: 10 }}>
              <AsyncButton onRun={() => run(t('blackbox.set.run'), async () => setSnap(await invoke('blackbox:resetBroken')), t('blackbox.set.freshDone'))}>
                {t('blackbox.set.keepCopy')}
              </AsyncButton>
            </div>
          </Notice>
        )}
        {snap?.writeProblem && (
          <Notice tone="warn" title={t('blackbox.tl.writeProblem')}>
            {snap.writeProblem}
          </Notice>
        )}
        {s && snap && (
          <>
            <SwitchRow title={t('blackbox.set.record')} desc={t('blackbox.set.recordDesc')} checked={s.enabled} onChange={(enabled) => void set({ enabled })} />
            <div className="grid cols-2">
              <Field label={t('blackbox.set.keepFor')} htmlFor="bb-days">
                <select id="bb-days" className="input" value={s.retentionDays} onChange={(e) => void set({ retentionDays: Number(e.target.value) })}>
                  {[...new Set([...DAYS, s.retentionDays])]
                    .sort((a, b) => a - b)
                    .map((d) => (
                      <option key={d} value={d}>
                        {t('blackbox.set.days', { n: d })}
                      </option>
                    ))}
                </select>
              </Field>
              <Field label={t('blackbox.set.atMost')} htmlFor="bb-mb" hint={t('blackbox.set.atMostHint')}>
                <select id="bb-mb" className="input" value={s.maxMegabytes} onChange={(e) => void set({ maxMegabytes: Number(e.target.value) })}>
                  {[...new Set([...MEGABYTES, s.maxMegabytes])]
                    .sort((a, b) => a - b)
                    .map((m) => (
                      <option key={m} value={m}>
                        {t('blackbox.mb', { n: m })}
                      </option>
                    ))}
                </select>
              </Field>
            </div>
            <p className="faint small" style={{ margin: 0 }}>
              {snap.oldestDay ? t('blackbox.set.filesFrom', { n: snap.files, size: mb(snap.bytes), day: snap.oldestDay }) : t('blackbox.set.files', { n: snap.files, size: mb(snap.bytes) })}.{' '}
              {monoPart(t('blackbox.set.folder', { dir: snap.dir }), snap.dir)}
            </p>
            <div className="btn-row">
              <AsyncButton icon={FolderOpen} disabled={snap.safeMode} onRun={() => run(t('blackbox.set.openRun'), () => invoke('blackbox:openFolder'))}>
                {t('blackbox.set.open')}
              </AsyncButton>
              <Button variant="danger" icon={Trash2} disabled={snap.files === 0} onClick={() => setConfirmClear(true)}>
                {t('blackbox.set.clear')}
              </Button>
            </div>
          </>
        )}
      </div>
      {confirmClear && snap && (
        <Modal
          title={t('blackbox.set.clearTitle')}
          onClose={() => setConfirmClear(false)}
          footer={
            <>
              <Button onClick={() => setConfirmClear(false)}>{t('blackbox.set.keepIt')}</Button>
              <AsyncButton
                variant="danger"
                onRun={() =>
                  run(t('blackbox.set.clear'), async () => {
                    setSnap(await invoke('blackbox:clear'))
                    setConfirmClear(false)
                  })
                }
              >
                {t('blackbox.set.deleteFiles', { n: snap.files })}
              </AsyncButton>
            </>
          }
        >
          <p style={{ margin: 0 }}>
            {t('blackbox.set.clearBody', { size: mb(snap.bytes) })}
          </p>
        </Modal>
      )}
    </Card>
  )
}
