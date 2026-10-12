import { useState, type ReactNode } from 'react'
import { Check, ClipboardCopy, Copy, Eye, FileDown, FileUp, LibraryBig, Pencil, Trash2, Upload, Wand2 } from 'lucide-react'
import { CROSSHAIR_STYLE_LABELS, STOCK_CROSSHAIRS } from '../../../../shared/crosshair-presets'
import type { CrosshairSpec, UserCrosshair } from '../../../../shared/schemas'
import { errorMessage, invoke } from '../../api'
import { useApp } from '../../state'
import { AsyncButton, Badge, Button, Card, Field, Modal, Notice } from '../../components/ui'
import { CrosshairThumb } from '../../components/CrosshairGame'

interface Entry {
  id: string
  name: string
  spec: CrosshairSpec
  stock: boolean
}

function IconButton({ label, icon: Icon, onClick, disabled }: { label: string; icon: typeof Eye; onClick: () => void; disabled?: boolean }): ReactNode {
  return <Button size="small" variant="ghost" iconOnly icon={Icon} aria-label={label} title={label} disabled={disabled} onClick={onClick} />
}

export function PresetLibrary({
  onEdit,
  onImported,
  newId,
  current
}: {
  /** Load a crosshair into the designer. `saved` is false for stock ones (they are copied, not edited). */
  onEdit: (e: { id: string; name: string; spec: CrosshairSpec; stock: boolean }) => void
  onImported: (name: string, spec: CrosshairSpec) => void
  newId: (name: string) => string
  /** What the designer holds right now (for "save as a file"). */
  current: { name: string; spec: CrosshairSpec }
}): ReactNode {
  const { data, status, run } = useApp()
  const [undo, setUndo] = useState<UserCrosshair | null>(null)
  const [renaming, setRenaming] = useState<UserCrosshair | null>(null)
  const [renameText, setRenameText] = useState('')
  const [importText, setImportText] = useState('')
  const [importError, setImportError] = useState<string | null>(null)
  const defaultId = data.settings.crosshair.defaultPresetId

  const entries: Entry[] = [
    ...data.crosshairs.map((c) => ({ id: c.id, name: c.name, spec: c.spec, stock: false })),
    ...STOCK_CROSSHAIRS.map((c) => ({ id: c.id, name: c.name, spec: c.spec, stock: true }))
  ]
  const setDefault = (id: string): void => {
    void run('Set the default crosshair', () => invoke('settings:update', { crosshair: { ...data.settings.crosshair, defaultPresetId: id } }), 'Default crosshair set. The hotkey and the tray show it.')
  }
  const copyCode = (spec: CrosshairSpec): Promise<unknown> =>
    run(
      'Copy the share code',
      async () => {
        const code = await invoke('crosshair:encode', spec)
        await invoke('crosshair:copy', code)
      },
      'Share code copied. Paste it to someone, or into "Import a share code" on another PC.'
    )
  const remove = (c: UserCrosshair): void => {
    void run('Delete the crosshair', () => invoke('crosshair:delete', c.id)).then((r) => {
      if (r) setUndo(c)
    })
  }

  return (
    <Card title="Crosshair library" icon={LibraryBig} className="span-all">
      <div className="stack">
        {undo && (
          <div className="notice" role="status">
            <Trash2 size={18} aria-hidden="true" />
            <div className="notice-body">
              <strong>Deleted "{undo.name}".</strong>
              <div className="row" style={{ marginTop: 6 }}>
                <AsyncButton
                  size="small"
                  variant="primary"
                  onRun={async () => {
                    const r = await run('Undo the delete', () => invoke('crosshair:save', undo), `"${undo.name}" is back.`)
                    if (r) setUndo(null)
                  }}
                >
                  Undo
                </AsyncButton>
                <Button size="small" variant="ghost" onClick={() => setUndo(null)}>
                  Dismiss
                </Button>
              </div>
            </div>
          </div>
        )}

        <h3 className="xh-h">Your crosshairs</h3>
        {data.crosshairs.length === 0 ? (
          <p className="muted small" style={{ margin: 0 }}>
            None yet. Design one above and press "Save as a new crosshair", or copy a stock one with "Use in the designer".
          </p>
        ) : null}
        <ul className="xh-list" aria-label="Your crosshairs">
          {entries
            .filter((e) => !e.stock)
            .map((e) => (
              <PresetItem key={e.id} e={e} isDefault={e.id === defaultId} onEdit={onEdit} onDefault={setDefault} onCopy={copyCode} run={run}>
                <IconButton
                  label={`Duplicate ${e.name}`}
                  icon={Copy}
                  onClick={() => void run('Duplicate', () => invoke('crosshair:save', { id: newId(`${e.name} copy`), name: `${e.name} copy`.slice(0, 40), spec: e.spec }), `Duplicated as "${e.name} copy".`)}
                />
                <IconButton
                  label={`Rename ${e.name}`}
                  icon={Pencil}
                  onClick={() => {
                    const c = data.crosshairs.find((x) => x.id === e.id)
                    if (c) {
                      setRenaming(c)
                      setRenameText(c.name)
                    }
                  }}
                />
                <IconButton
                  label={`Delete ${e.name}`}
                  icon={Trash2}
                  onClick={() => {
                    const c = data.crosshairs.find((x) => x.id === e.id)
                    if (c) remove(c)
                  }}
                />
              </PresetItem>
            ))}
        </ul>

        <h3 className="xh-h">Stock crosshairs</h3>
        <ul className="xh-list" aria-label="Stock crosshairs">
          {entries
            .filter((e) => e.stock)
            .map((e) => (
              <PresetItem key={e.id} e={e} isDefault={e.id === defaultId} onEdit={onEdit} onDefault={setDefault} onCopy={copyCode} run={run} />
            ))}
        </ul>

        <div className="divider" />
        <h3 className="xh-h">Share and import</h3>
        <div className="grid cols-2">
          <div className="stack">
            <Field label="Import a share code or a pasted crosshair file" htmlFor="xh-import" hint="A code looks like GCC-XH1-... . It is checked before anything is used.">
              <textarea
                id="xh-import"
                className="input mono"
                rows={3}
                value={importText}
                spellCheck={false}
                aria-invalid={importError ? true : undefined}
                aria-describedby={importError ? 'xh-import-err' : undefined}
                onChange={(e) => {
                  setImportText(e.target.value)
                  setImportError(null)
                }}
              />
            </Field>
            {importError && (
              <Notice tone="danger" title="That code was not accepted">
                <span id="xh-import-err">{importError}</span>
              </Notice>
            )}
            <div className="row">
              <AsyncButton
                icon={Upload}
                variant="primary"
                disabled={importText.trim() === ''}
                onRun={async () => {
                  try {
                    const r = await invoke('crosshair:decode', importText)
                    setImportError(null)
                    setImportText('')
                    onImported(r.name, r.spec)
                  } catch (err) {
                    setImportError(errorMessage(err))
                  }
                }}
              >
                Import into the designer
              </AsyncButton>
            </div>
          </div>
          <div className="stack">
            <p className="small muted" style={{ margin: 0 }}>
              Files are plain JSON ({'"'}gcc-crosshair{'"'} format). Export the design that is open in the designer, or load a file someone sent you. Both ask where in a normal Windows dialog.
            </p>
            <div className="row">
              <FileButtons onImported={onImported} current={current} />
            </div>
            <p className="small muted" style={{ margin: 0 }}>
              {status.safeMode ? 'File dialogs are off in safe mode.' : 'Nothing is uploaded anywhere; codes and files stay between you and the people you give them to.'}
            </p>
          </div>
        </div>
      </div>

      {renaming && (
        <Modal
          title={`Rename "${renaming.name}"`}
          onClose={() => setRenaming(null)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setRenaming(null)}>
                Cancel
              </Button>
              <AsyncButton
                variant="primary"
                icon={Check}
                disabled={renameText.trim() === ''}
                onRun={async () => {
                  const r = await run('Rename', () => invoke('crosshair:save', { ...renaming, name: renameText.trim() }), 'Renamed.')
                  if (r) setRenaming(null)
                }}
              >
                Rename
              </AsyncButton>
            </>
          }
        >
          <Field label="New name" htmlFor="xh-rename">
            <input id="xh-rename" className="input" value={renameText} maxLength={40} onChange={(e) => setRenameText(e.target.value)} />
          </Field>
        </Modal>
      )}
    </Card>
  )
}

function FileButtons({ onImported, current }: { onImported: (name: string, spec: CrosshairSpec) => void; current: { name: string; spec: CrosshairSpec } }): ReactNode {
  const { run, status } = useApp()
  return (
    <>
      <AsyncButton
        icon={FileUp}
        disabled={status.safeMode}
        onRun={async () => {
          const r = await run('Open a crosshair file', () => invoke('crosshair:importFile'))
          if (r) onImported(r.name, r.spec)
        }}
      >
        Open a crosshair file
      </AsyncButton>
      <ExportButton current={current} />
    </>
  )
}

function ExportButton({ current }: { current: { name: string; spec: CrosshairSpec } }): ReactNode {
  const { run, status } = useApp()
  const [savedTo, setSavedTo] = useState<string | null>(null)
  return (
    <>
      <AsyncButton
        icon={FileDown}
        disabled={status.safeMode}
        onRun={async () => {
          const path = await run('Save the crosshair file', () => invoke('crosshair:exportFile', current.name.trim() === '' ? 'Crosshair' : current.name.trim(), current.spec))
          if (path) setSavedTo(path)
        }}
      >
        Save the designer's crosshair as a file
      </AsyncButton>
      {savedTo && (
        <span className="small muted" role="status">
          Saved to {savedTo}
        </span>
      )}
    </>
  )
}

function PresetItem({
  e,
  isDefault,
  onEdit,
  onDefault,
  onCopy,
  run,
  children
}: {
  e: Entry
  isDefault: boolean
  onEdit: (e: Entry) => void
  onDefault: (id: string) => void
  onCopy: (spec: CrosshairSpec) => Promise<unknown>
  run: ReturnType<typeof useApp>['run']
  children?: ReactNode
}): ReactNode {
  return (
    <li className="xh-item">
      <CrosshairThumb spec={e.spec} />
      <div className="xh-item-main">
        <span className="xh-item-name">{e.name}</span>
        <div className="row xh-item-badges">
          {isDefault && <Badge tone="accent">Default</Badge>}
          <span className="faint small">{CROSSHAIR_STYLE_LABELS[e.spec.style]}</span>
        </div>
        <div className="row xh-item-actions" role="group" aria-label={`Actions for ${e.name}`}>
          <IconButton label={e.stock ? `Use ${e.name} in the designer (makes a copy)` : `Edit ${e.name} in the designer`} icon={Wand2} onClick={() => onEdit(e)} />
          <IconButton label={`Show ${e.name} on the screen`} icon={Eye} onClick={() => void run('Show the crosshair', () => invoke('crosshair:show', e.id))} />
          <IconButton label={`Make ${e.name} the default crosshair`} icon={Check} disabled={isDefault} onClick={() => onDefault(e.id)} />
          <IconButton label={`Copy the share code of ${e.name}`} icon={ClipboardCopy} onClick={() => void onCopy(e.spec)} />
          {children}
        </div>
      </div>
    </li>
  )
}
