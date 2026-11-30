// runcard: begin
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { applyInclude, defaultInclude, gameShown, hardwareText, lagText, oneDecimal, RUNCARD_TOGGLES, tweakShown, verdictText, type CardInclude, type CardPrepared, type CardToggle, type RunCard } from '../../../shared/runcard'
import type { I18n } from '../../../shared/i18n'
import { useI18n } from '../i18n'
import type { SessionRecord } from '../../../shared/sessions'
import { invoke } from '../api'
import { errorMessage } from '../errors'
import { AsyncButton, Button, CheckRow, Field, Modal, Notice } from './ui'
import './runcard.css'

/** What a switch controls, as the value that would be written (or why there is none). */
function valueFor({ t, fmt }: Pick<I18n, 't' | 'fmt'>, card: RunCard, toggle: CardToggle): string {
  switch (toggle) {
    case 'histogram':
      return card.histogram ? t('runcard.val.histogram') : t('runcard.val.noFrames')
    case 'bottleneck':
      return card.bottleneck ? verdictText(t, card) : t('runcard.val.noVerdict')
    case 'lag':
      return card.lag ? lagText(t, card) : t('runcard.val.noFrames')
    case 'throttle':
      return card.throttleShare === null ? t('runcard.val.noLag') : t('runcard.throttleShare', { pct: fmt.percent(Math.round(card.throttleShare * 100)) })
    case 'resolution':
      return card.settings.resolution ?? t('runcard.val.nothingTyped')
    case 'preset':
      return card.settings.preset ?? t('runcard.val.nothingTyped')
    case 'boost':
      return card.settings.boostPreset ?? t('runcard.val.noBoost')
    case 'tweaks':
      return card.settings.tweaks.length > 0 ? card.settings.tweaks.map((x) => tweakShown(t, x)).join(', ') : t('runcard.val.none')
    case 'gpu':
      return card.hardware.gpu ?? t('runcard.val.notRead')
    case 'cpu':
      return card.hardware.cpu ?? t('runcard.val.notRead')
    case 'ram':
      return card.hardware.ramGb === null ? t('runcard.val.notRead') : t('runcard.val.gb', { n: card.hardware.ramGb })
    case 'os':
      return card.hardware.osBuild ?? t('runcard.val.notRead')
    case 'note':
      return card.note ?? t('runcard.val.nothingTyped')
  }
}

export function RunCardShare({ session, onClose }: { session: SessionRecord; onClose: () => void }): ReactNode {
  const i18n = useI18n()
  const { t } = i18n
  const dec = (v: number | null): string => (v === null ? t('runcard.share.notRecorded') : oneDecimal(i18n, v))
  const [user, setUser] = useState({ resolution: '', preset: '', note: '' })
  const [include, setInclude] = useState<CardInclude>(defaultInclude())
  const [prepared, setPrepared] = useState<CardPrepared | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<{ tone: 'ok' | 'warn'; title: string; text: string } | null>(null)

  useEffect(() => {
    let cancelled = false
    const timer = window.setTimeout(() => {
      invoke('runcard:prepare', session.id, user).then(
        (p) => {
          if (!cancelled) {
            setPrepared(p)
            setError(null)
          }
        },
        (err: unknown) => {
          if (!cancelled) setError(errorMessage(err))
        }
      )
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [session.id, user])

  const shown = useMemo(() => (prepared ? applyInclude(prepared.card, include) : null), [prepared, include])

  const save = async (): Promise<void> => {
    try {
      const path = await invoke('runcard:saveFile', session.id, user, include)
      if (path) setResult({ tone: 'ok', title: t('runcard.share.saved'), text: t('runcard.share.savedText', { path }) })
    } catch (err) {
      setResult({ tone: 'warn', title: t('runcard.share.notSaved'), text: errorMessage(err) })
    }
  }
  const copy = async (): Promise<void> => {
    try {
      const code = await invoke('runcard:copyCode', session.id, user, include)
      setResult({ tone: 'ok', title: t('runcard.share.copied'), text: t('runcard.share.copiedText', { n: code.length }) })
    } catch (err) {
      setResult({ tone: 'warn', title: t('runcard.share.noCode'), text: errorMessage(err) })
    }
  }

  return (
    <Modal
      title={t('runcard.share.title')}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t('runcard.close')}</Button>
          <AsyncButton disabled={!prepared || error !== null} onRun={save}>
            {t('runcard.share.saveFile')}
          </AsyncButton>
          <AsyncButton variant="primary" disabled={!prepared || error !== null} onRun={copy}>
            {t('runcard.share.copyCode')}
          </AsyncButton>
        </>
      }
    >
      <div className="runcard-share">
        <p className="muted small" style={{ margin: 0 }}>
          {t('runcard.share.intro')}
        </p>

        {error && (
          <Notice tone="danger" title={t('runcard.share.prepError')}>
            {error}
          </Notice>
        )}
        {prepared && prepared.notes.length > 0 && (
          <Notice tone="warn" title={t('runcard.share.thin')}>
            <ul className="sessions-list">
              {prepared.notes.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          </Notice>
        )}

        {shown && (
          <>
            <dl className="kv runcard-always" aria-label={t('runcard.share.alwaysAria')}>
              <dt>{t('runcard.share.game')}</dt>
              <dd>{gameShown(t, shown.game)}</dd>
              <dt>{t('runcard.share.date')}</dt>
              <dd>{shown.date}</dd>
              <dt>{t('runcard.share.length')}</dt>
              <dd>{t('runcard.min', { n: Math.round(shown.durationSec / 60) })}</dd>
              <dt>{t('runcard.share.avgFps')}</dt>
              <dd>{dec(shown.avgFps)}</dd>
              <dt>{t('runcard.share.lows')}</dt>
              <dd>
                {dec(shown.low1Fps)} / {dec(shown.low01Fps)}
              </dd>
            </dl>

            <div className="runcard-fields">
              <Field label={t('runcard.share.resolution')} htmlFor="rc-res">
                <input id="rc-res" className="input" maxLength={80} value={user.resolution} onChange={(e) => setUser({ ...user, resolution: e.target.value })} placeholder="1920x1080" />
              </Field>
              <Field label={t('runcard.share.preset')} htmlFor="rc-preset">
                <input id="rc-preset" className="input" maxLength={80} value={user.preset} onChange={(e) => setUser({ ...user, preset: e.target.value })} placeholder={t('runcard.share.presetPh')} />
              </Field>
            </div>
            <Field label={t('runcard.share.note')} htmlFor="rc-note">
              <textarea id="rc-note" className="input" rows={2} maxLength={280} value={user.note} onChange={(e) => setUser({ ...user, note: e.target.value })} />
            </Field>

            <fieldset className="runcard-toggles">
              <legend>{t('runcard.share.legend')}</legend>
              {RUNCARD_TOGGLES.map((tg) => (
                <CheckRow key={tg} label={t(`runcard.toggle.${tg}`)} desc={valueFor(i18n, prepared?.card ?? shown, tg)} checked={include[tg]} onChange={(v) => setInclude({ ...include, [tg]: v })} />
              ))}
            </fieldset>

            <p className="muted small" style={{ margin: 0 }} aria-live="polite">
              {t('runcard.share.hardware', { hw: hardwareText(t, shown) })}
            </p>
          </>
        )}

        {result && (
          <Notice tone={result.tone} title={result.title}>
            {result.text}
          </Notice>
        )}
      </div>
    </Modal>
  )
}
// runcard: end
