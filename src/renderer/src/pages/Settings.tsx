import { useEffect, useState, type ReactNode } from 'react'
import { CircleHelp, FolderCog, History, KeyRound, Lock, Palette, Wrench } from 'lucide-react'
import { APP_NAME } from '../../../shared/app'
import { effectiveUiMode } from '../../../shared/friendly'
import { LANGUAGE_NAMES, LANGUAGES } from '../../../shared/i18n'
import { useI18n } from '../i18n'
import { invoke } from '../api'
import { useGuide } from '../hooks' // guide: the tour
import { showTour } from '../components/Tour' // guide: the tour
import { useApp } from '../state'
import { AsyncButton, Button, Card, Field, HotkeyInput, Notice, PageHead, Segmented, SwitchRow } from '../components/ui'
import { QuickHotkeys } from '../components/QuickHotkeys' // quick: hotkeys
import { VoicePanel } from '../components/VoicePanel' // voice
import { HelperBadge } from '../components/status'
import { BlackBoxSettingsCard } from '../components/BlackBoxSettings' // blackbox
import { requestDoctorHistory } from '../restore-nav' // restore: link to the History tab
// netq: begin
import { NetqSettingsCard } from './netq/SettingsCard'
// netq: end
import { hotkeyConflict, normalizeZapretDir, zapretDirProblem, type HotkeyOwner } from './settings-logic'

export function SettingsPage(): ReactNode {
  const { data, status, info, run, go } = useApp()
  const { t, lang } = useI18n()
  const s = data.settings
  const [zapretDir, setZapretDir] = useState(s.zapretDir)
  const guide = useGuide() // guide: the tour
  useEffect(() => setZapretDir(s.zapretDir), [s.zapretDir])
  const h = status.helper
  const dirProblem = zapretDirProblem(zapretDir, t)
  const dirChanged = normalizeZapretDir(zapretDir) !== s.zapretDir
  /** Save a hotkey unless another app hotkey already uses it (said in words, nothing is saved). */
  const saveHotkey = (owner: HotkeyOwner, hotkey: string): void => {
    const conflict = hotkeyConflict(s, owner, hotkey, t)
    void run(t('settings.hotkeys.save'), () => (conflict ? Promise.reject(new Error(conflict)) : invoke('settings:update', { [owner]: { ...s[owner], hotkey } })))
  }

  return (
    <div className="page">
      <PageHead title={t('settings.title')} sub={t('settings.sub', { app: APP_NAME, version: info.version, dev: info.isDev ? t('settings.subDev') : '', dir: info.dataDir })} />
      <div className="grid cols-2">
        <Card title={t('settings.helper.title')} icon={Wrench} className="span-all" actions={<HelperBadge h={h} />}>
          <div className="grid cols-2">
            <div className="stack">
              <p style={{ margin: 0 }}>{t('settings.helper.why')}</p>
              <p className="muted small" style={{ margin: 0 }}>
                {t('settings.helper.safety')}
              </p>
              {h.message && <Notice tone={h.state === 'error' ? 'danger' : 'info'}>{h.message}</Notice>}
              {h.state === 'connected' && <Notice tone="ok">{t('settings.helper.connected', { presentMon: h.presentMon ?? t('settings.helper.noPresentMon') })}</Notice>}
            </div>
            <div className="stack">
              <Notice tone="warn" title={t('settings.helper.promptTitle')}>
                {t('settings.helper.prompt', { task: `${APP_NAME} Helper` })}
              </Notice>
              <div className="btn-row">
                <AsyncButton
                  variant="primary"
                  icon={Lock}
                  disabled={info.safeMode}
                  onRun={() => run(t('settings.helper.setUpRun'), () => invoke('helper:install'), t('settings.helper.setUpDone'))}
                >
                  {h.state === 'installed' || h.state === 'connected' || h.state === 'starting' ? t('settings.helper.setUpAgain') : t('settings.helper.setUp')}
                </AsyncButton>
                <AsyncButton disabled={info.safeMode || h.state === 'not-installed'} onRun={() => run(t('settings.helper.testRun'), () => invoke('helper:connect'), t('settings.helper.testDone'))}>
                  {t('settings.helper.test')}
                </AsyncButton>
                <AsyncButton variant="ghost" disabled={info.safeMode} onRun={() => run(t('settings.helper.openLog'), () => invoke('helper:openLog'), t('settings.helper.openLogDone'))}>
                  {t('settings.helper.openLog')}
                </AsyncButton>
                <AsyncButton variant="ghost" disabled={info.safeMode || h.state === 'not-installed'} onRun={() => run(t('settings.helper.removeRun'), () => invoke('helper:uninstall'), t('settings.helper.removeDone'))}>
                  {t('settings.helper.remove')}
                </AsyncButton>
              </div>
              {info.safeMode && <p className="faint small">{t('common.disabledInSafeMode')}</p>}
            </div>
          </div>
        </Card>

        <Card title={t('settings.appearance.title')} icon={Palette}>
          <div className="stack">
            <div className="switch-row">
              <div className="text">
                <span>{t('settings.appearance.language')}</span>
                <span className="desc">{t('settings.appearance.languageDesc')}</span>
              </div>
              <Segmented
                label={t('settings.appearance.language')}
                value={lang}
                onChange={(language) => void run(t('settings.appearance.language'), () => invoke('settings:update', { language }))}
                options={LANGUAGES.map((value) => ({ value, label: LANGUAGE_NAMES[value] }))}
              />
            </div>
            <div className="switch-row">
              <div className="text">
                <span>{t('settings.appearance.theme')}</span>
              </div>
              <Segmented
                label={t('settings.appearance.theme')}
                value={s.theme}
                onChange={(theme) => void run(t('settings.appearance.theme'), () => invoke('settings:update', { theme }))}
                options={[
                  { value: 'dark', label: t('settings.appearance.dark') },
                  { value: 'light', label: t('settings.appearance.light') }
                ]}
              />
            </div>
            <div className="switch-row">
              <div className="text">
                <span>{t('settings.appearance.interface')}</span>
                <span className="desc">{t('settings.appearance.interfaceDesc')}</span>
              </div>
              <Segmented
                label={t('settings.appearance.interfaceMode')}
                value={effectiveUiMode(s)}
                onChange={(uiMode) => void run(t('settings.appearance.interfaceMode'), () => invoke('settings:update', { uiMode }))}
                options={[
                  { value: 'simple', label: t('settings.appearance.simple') },
                  { value: 'advanced', label: t('settings.appearance.advanced') }
                ]}
              />
            </div>
            <SwitchRow
              title={t('settings.appearance.startMinimized')}
              desc={t('settings.appearance.startMinimizedDesc')}
              checked={s.startMinimized}
              onChange={(v) => void run(t('common.save'), () => invoke('settings:update', { startMinimized: v }))}
            />
            <p className="faint small" style={{ margin: 0 }}>
              {t('settings.appearance.closeNote')}
            </p>
          </div>
        </Card>

        {/* guide: begin */}
        <Card title={t('settings.guide.title')} icon={CircleHelp}>
          <div className="stack">
            <p className="muted small" style={{ margin: 0 }}>
              {t('settings.guide.text')}
            </p>
            {guide.state?.loadError && (
              <Notice tone="warn" title={t('settings.guide.loadError')}>
                {guide.state.loadError}
              </Notice>
            )}
            {guide.error && <Notice tone="warn">{guide.error}</Notice>}
            <div className="btn-row">
              <Button icon={CircleHelp} onClick={showTour}>
                {t('settings.guide.showAgain')}
              </Button>
              {guide.state?.loadError && (
                <AsyncButton onRun={() => run(t('settings.guide.resetRun'), () => guide.resetBroken(), t('settings.guide.resetDone'))}>{t('settings.guide.reset')}</AsyncButton>
              )}
            </div>
          </div>
        </Card>
        {/* guide: end */}

        <Card title={t('settings.hotkeys.title')} icon={KeyRound}>
          <div className="stack">
            <Field label={t('settings.hotkeys.overlay')}>
              <HotkeyInput label={t('settings.hotkeys.overlayInput')} value={s.overlay.hotkey} onChange={(hotkey) => saveHotkey('overlay', hotkey)} />
            </Field>
            {status.hotkeys.overlay && <Notice tone="warn">{status.hotkeys.overlay}</Notice>}
            <Field label={t('settings.hotkeys.gamma')}>
              <HotkeyInput label={t('settings.hotkeys.gammaInput')} value={s.gamma.hotkey} onChange={(hotkey) => saveHotkey('gamma', hotkey)} />
            </Field>
            {status.hotkeys.gamma && <Notice tone="warn">{status.hotkeys.gamma}</Notice>}
            <Field label={t('settings.hotkeys.crosshair')}>
              <HotkeyInput label={t('settings.hotkeys.crosshairInput')} value={s.crosshair.hotkey} onChange={(hotkey) => saveHotkey('crosshair', hotkey)} />
            </Field>
            {status.hotkeys.crosshair && <Notice tone="warn">{status.hotkeys.crosshair}</Notice>}
            <QuickHotkeys /> {/* quick: the new quick-action hotkeys */}
          </div>
        </Card>

        {/* voice: begin */}
        <VoicePanel />
        {/* voice: end */}

        {/* netq: begin */}
        <NetqSettingsCard />
        {/* netq: end */}

        {/* restore: begin */}
        <Card title={t('settings.history.title')} icon={History}>
          <div className="stack">
            <p className="muted small" style={{ margin: 0 }}>
              {t('settings.history.text')}
            </p>
            <div className="btn-row">
              <Button
                icon={History}
                onClick={() => {
                  requestDoctorHistory()
                  go('doctor')
                }}
              >
                {t('settings.history.open')}
              </Button>
            </div>
          </div>
        </Card>
        {/* restore: end */}

        {/* blackbox: begin */}
        <BlackBoxSettingsCard />
        {/* blackbox: end */}

        <Card title={t('settings.zapret.title')} icon={FolderCog} className="span-all">
          <div className="stack">
            <Field label={t('settings.zapret.folder')} htmlFor="zapret-dir" hint={t('settings.zapret.folderHint')}>
              <div className="row">
                <input
                  id="zapret-dir"
                  className="input mono"
                  style={{ flex: 1 }}
                  value={zapretDir}
                  aria-invalid={dirProblem && zapretDir !== s.zapretDir ? true : undefined}
                  aria-describedby={dirProblem && zapretDir !== s.zapretDir ? 'zapret-dir-problem' : undefined}
                  onChange={(e) => setZapretDir(e.target.value)}
                />
                <AsyncButton
                  disabled={!dirChanged || dirProblem !== null}
                  onRun={() => run(t('settings.zapret.saveRun'), () => invoke('settings:update', { zapretDir: normalizeZapretDir(zapretDir) }), t('settings.zapret.saveDone'))}
                >
                  {t('common.save')}
                </AsyncButton>
              </div>
            </Field>
            {dirProblem && zapretDir !== s.zapretDir && (
              <p className="small" id="zapret-dir-problem" role="status" style={{ margin: 0 }}>
                {dirProblem}
              </p>
            )}
          </div>
        </Card>
      </div>
    </div>
  )
}
