import { useEffect, useState, type ReactNode } from 'react'
import { CircleHelp, FolderCog, History, KeyRound, Lock, Palette, Wrench } from 'lucide-react'
import { APP_NAME } from '../../../shared/app'
import { effectiveUiMode } from '../../../shared/friendly'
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
  const s = data.settings
  const [zapretDir, setZapretDir] = useState(s.zapretDir)
  const guide = useGuide() // guide: the tour
  useEffect(() => setZapretDir(s.zapretDir), [s.zapretDir])
  const h = status.helper
  const dirProblem = zapretDirProblem(zapretDir)
  const dirChanged = normalizeZapretDir(zapretDir) !== s.zapretDir
  /** Save a hotkey unless another app hotkey already uses it (said in words, nothing is saved). */
  const saveHotkey = (owner: HotkeyOwner, hotkey: string): void => {
    const conflict = hotkeyConflict(s, owner, hotkey)
    void run('Save hotkey', () => (conflict ? Promise.reject(new Error(conflict)) : invoke('settings:update', { [owner]: { ...s[owner], hotkey } })))
  }

  return (
    <div className="page">
      <PageHead title="Settings" sub={`${APP_NAME} ${info.version}${info.isDev ? ' (development)' : ''}. Data is stored in ${info.dataDir}.`} />
      <div className="grid cols-2">
        <Card title="Admin helper" icon={Wrench} className="span-all" actions={<HelperBadge h={h} />}>
          <div className="grid cols-2">
            <div className="stack">
              <p style={{ margin: 0 }}>
                The app itself runs as you, without admin rights. A few things need admin rights: the bypass (winws and its network driver), FPS capture (PresentMon), the power plan and a game's priority, DNS, power throttling and CPU sets, and the disk scan. For those, a small helper runs elevated through a Windows scheduled task that you create once. It does not need Zapret.
              </p>
              <p className="muted small" style={{ margin: 0 }}>
                The helper only starts when the app needs it, connects to a private named pipe that the app creates, with a fresh random key each time (it logs what it does to the helper log), and accepts only that fixed list of commands. It cannot run other programs, and it only runs the winws.exe pinned in its task (checked by its SHA-256). Importing Zapret on the Bypass page pins the new winws.exe with one admin prompt; if you use your own Zapret folder instead, run the setup again after updating it.
              </p>
              {h.message && <Notice tone={h.state === 'error' ? 'danger' : 'info'}>{h.message}</Notice>}
              {h.state === 'connected' && <Notice tone="ok">Connected and elevated. PresentMon: {h.presentMon ?? 'not installed (FPS unavailable)'}.</Notice>}
            </div>
            <div className="stack">
              <Notice tone="warn" title="One admin prompt">
                "Set up" shows a single Windows admin prompt (UAC). It registers the task "{APP_NAME} Helper" with "run with highest privileges" and no trigger, so it never starts by itself. "Remove" deletes it again (also one prompt).
              </Notice>
              <div className="btn-row">
                <AsyncButton
                  variant="primary"
                  icon={Lock}
                  disabled={info.safeMode}
                  onRun={() => run('Helper setup', () => invoke('helper:install'), 'Admin helper is set up')}
                >
                  {h.state === 'installed' || h.state === 'connected' || h.state === 'starting' ? 'Set up again' : 'Set up admin helper'}
                </AsyncButton>
                <AsyncButton disabled={info.safeMode || h.state === 'not-installed'} onRun={() => run('Start helper', () => invoke('helper:connect'), 'Helper connected')}>
                  Test connection
                </AsyncButton>
                <AsyncButton variant="ghost" disabled={info.safeMode} onRun={() => run('Open helper log', () => invoke('helper:openLog'), 'Opened the helper log')}>
                  Open helper log
                </AsyncButton>
                <AsyncButton variant="ghost" disabled={info.safeMode || h.state === 'not-installed'} onRun={() => run('Remove helper', () => invoke('helper:uninstall'), 'Helper removed')}>
                  Remove
                </AsyncButton>
              </div>
              {info.safeMode && <p className="faint small">Disabled in safe mode.</p>}
            </div>
          </div>
        </Card>

        <Card title="Appearance and startup" icon={Palette}>
          <div className="stack">
            <div className="switch-row">
              <div className="text">
                <span>Theme</span>
              </div>
              <Segmented
                label="Theme"
                value={s.theme}
                onChange={(theme) => void run('Theme', () => invoke('settings:update', { theme }))}
                options={[
                  { value: 'dark', label: 'Dark' },
                  { value: 'light', label: 'Light' }
                ]}
              />
            </div>
            <div className="switch-row">
              <div className="text">
                <span>Interface</span>
                <span className="desc">Simple shows the everyday pages and keeps the rest under More tools. Advanced shows every page. Nothing is removed, and Ctrl+K finds any page.</span>
              </div>
              <Segmented
                label="Interface mode"
                value={effectiveUiMode(s)}
                onChange={(uiMode) => void run('Interface mode', () => invoke('settings:update', { uiMode }))}
                options={[
                  { value: 'simple', label: 'Simple' },
                  { value: 'advanced', label: 'Advanced' }
                ]}
              />
            </div>
            <SwitchRow
              title="Start minimized to the tray"
              desc="The window stays hidden at start; open it from the tray icon."
              checked={s.startMinimized}
              onChange={(v) => void run('Save', () => invoke('settings:update', { startMinimized: v }))}
            />
            <p className="faint small" style={{ margin: 0 }}>
              Closing the window keeps the app in the tray. Use the tray menu's Quit to exit; quitting restores gamma, boost and stops the app's bypass.
            </p>
          </div>
        </Card>

        {/* guide: begin */}
        <Card title="Getting started" icon={CircleHelp}>
          <div className="stack">
            <p className="muted small" style={{ margin: 0 }}>
              A short tour of the sidebar, one or two sentences per page. It is also under the ? button at the top of the window. The Game boost page has its own checklist at the top.
            </p>
            {guide.state?.loadError && (
              <Notice tone="warn" title="The help file could not be read">
                {guide.state.loadError}
              </Notice>
            )}
            {guide.error && <Notice tone="warn">{guide.error}</Notice>}
            <div className="btn-row">
              <Button icon={CircleHelp} onClick={showTour}>
                Show the tour again
              </Button>
              {guide.state?.loadError && (
                <AsyncButton onRun={() => run('Start the help file fresh', () => guide.resetBroken(), 'A copy was kept and the help file was reset')}>Keep a copy and start fresh</AsyncButton>
              )}
            </div>
          </div>
        </Card>
        {/* guide: end */}

        <Card title="Hotkeys" icon={KeyRound}>
          <div className="stack">
            <Field label="Overlay on/off">
              <HotkeyInput label="Overlay hotkey" value={s.overlay.hotkey} onChange={(hotkey) => saveHotkey('overlay', hotkey)} />
            </Field>
            {status.hotkeys.overlay && <Notice tone="warn">{status.hotkeys.overlay}</Notice>}
            <Field label="Gamma light on/off">
              <HotkeyInput label="Gamma hotkey" value={s.gamma.hotkey} onChange={(hotkey) => saveHotkey('gamma', hotkey)} />
            </Field>
            {status.hotkeys.gamma && <Notice tone="warn">{status.hotkeys.gamma}</Notice>}
            <Field label="Crosshair on/off">
              <HotkeyInput label="Crosshair hotkey" value={s.crosshair.hotkey} onChange={(hotkey) => saveHotkey('crosshair', hotkey)} />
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
        <Card title="Change history" icon={History}>
          <div className="stack">
            <p className="muted small" style={{ margin: 0 }}>
              Everything the app has changed on this PC, what it was before, and one button to put it back. It lives on the Doctor page, under History.
            </p>
            <div className="btn-row">
              <Button
                icon={History}
                onClick={() => {
                  requestDoctorHistory()
                  go('doctor')
                }}
              >
                Open the change history
              </Button>
            </div>
          </div>
        </Card>
        {/* restore: end */}

        {/* blackbox: begin */}
        <BlackBoxSettingsCard />
        {/* blackbox: end */}

        <Card title="Zapret" icon={FolderCog} className="span-all">
          <div className="stack">
            <Field label="Zapret folder" htmlFor="zapret-dir" hint="winws.exe is expected in binaries\windows-x86_64 inside it. The app never changes files there.">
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
                  onRun={() => run('Save folder', () => invoke('settings:update', { zapretDir: normalizeZapretDir(zapretDir) }), 'Saved. Run the helper setup again so the helper uses this folder.')}
                >
                  Save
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
