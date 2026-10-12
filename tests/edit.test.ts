import { describe, expect, it, vi } from 'vitest'
import { editCommandForKey, isEditableElement } from '../src/shared/edit-keys'
import { buildContextMenuTemplate, menuLabels, pasteText, runEditCommand, type EditFlagsLike } from '../src/main/edit'
import { ipcArgSchemas } from '../src/main/ipc-validation'
import { INVOKE_CHANNELS } from '../src/shared/ipc'

const key = (k: string, mods: Partial<{ ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }> = {}) => ({
  key: k,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  ...mods
})

describe('editing shortcuts', () => {
  it('maps the standard combinations', () => {
    expect(editCommandForKey(key('v', { ctrlKey: true }))).toBe('paste')
    expect(editCommandForKey(key('V', { ctrlKey: true }))).toBe('paste') // caps lock
    expect(editCommandForKey(key('c', { ctrlKey: true }))).toBe('copy')
    expect(editCommandForKey(key('x', { ctrlKey: true }))).toBe('cut')
    expect(editCommandForKey(key('a', { ctrlKey: true }))).toBe('selectAll')
    expect(editCommandForKey(key('z', { ctrlKey: true }))).toBe('undo')
    expect(editCommandForKey(key('y', { ctrlKey: true }))).toBe('redo')
    expect(editCommandForKey(key('z', { ctrlKey: true, shiftKey: true }))).toBe('redo')
    expect(editCommandForKey(key('Insert', { shiftKey: true }))).toBe('paste')
    expect(editCommandForKey(key('Insert', { ctrlKey: true }))).toBe('copy')
    expect(editCommandForKey(key('Delete', { shiftKey: true }))).toBe('cut')
  })

  it('leaves everything else alone, including the app hotkeys and Alt/Meta combos', () => {
    expect(editCommandForKey(key('v'))).toBeNull()
    expect(editCommandForKey(key('g', { ctrlKey: true, shiftKey: true }))).toBeNull() // gamma hotkey
    expect(editCommandForKey(key('o', { ctrlKey: true, shiftKey: true }))).toBeNull() // overlay hotkey
    expect(editCommandForKey(key('v', { ctrlKey: true, shiftKey: true }))).toBeNull()
    expect(editCommandForKey(key('v', { ctrlKey: true, altKey: true }))).toBeNull()
    expect(editCommandForKey(key('v', { ctrlKey: true, metaKey: true }))).toBeNull()
    expect(editCommandForKey(key('Enter', { ctrlKey: true }))).toBeNull()
  })

  it('only treats writable text fields as editable (not the hotkey-capture button, sliders or read-only boxes)', () => {
    expect(isEditableElement({ tagName: 'INPUT', type: 'text' })).toBe(true)
    expect(isEditableElement({ tagName: 'INPUT', type: '' })).toBe(true)
    expect(isEditableElement({ tagName: 'TEXTAREA' })).toBe(true)
    expect(isEditableElement({ tagName: 'DIV', isContentEditable: true })).toBe(true)
    expect(isEditableElement({ tagName: 'BUTTON' })).toBe(false) // HotkeyInput
    expect(isEditableElement({ tagName: 'INPUT', type: 'range' })).toBe(false)
    expect(isEditableElement({ tagName: 'INPUT', type: 'checkbox' })).toBe(false)
    expect(isEditableElement({ tagName: 'INPUT', type: 'text', readOnly: true })).toBe(false)
    expect(isEditableElement({ tagName: 'INPUT', type: 'text', disabled: true })).toBe(false)
    expect(isEditableElement(null)).toBe(false)
  })
})

describe('right-click menu template', () => {
  const flags = (over: Partial<EditFlagsLike> = {}): EditFlagsLike => ({
    canUndo: false,
    canRedo: false,
    canCut: false,
    canCopy: false,
    canPaste: false,
    canSelectAll: true,
    ...over
  })

  it('editable field: Undo, Redo, Cut, Copy, Paste, Select all with the editFlags as enabled states', () => {
    const t = buildContextMenuTemplate({ isEditable: true, selectionText: '', editFlags: flags({ canPaste: true, canUndo: true }) }, () => undefined)
    expect(menuLabels(t)).toEqual(['Undo', 'Redo', 'Cut', 'Copy', 'Paste', 'Select all'])
    const byLabel = (l: string) => t.find((i) => i.label === l || i.role === l.toLowerCase().replace('select all', 'selectAll'))
    expect(byLabel('Undo')?.enabled).toBe(true)
    expect(byLabel('Redo')?.enabled).toBe(false)
    expect(byLabel('Cut')?.enabled).toBe(false)
    expect(byLabel('Copy')?.enabled).toBe(false)
    expect(byLabel('Paste')?.enabled).toBe(true)
    expect(byLabel('Select all')?.enabled).toBe(true)
  })

  it('uses roles for everything but Paste, which pastes through the main process clipboard', () => {
    const paste = vi.fn()
    const t = buildContextMenuTemplate({ isEditable: true, selectionText: 'abc', editFlags: flags({ canCut: true, canCopy: true, canPaste: true }) }, paste)
    expect(t.filter((i) => i.role).map((i) => i.role)).toEqual(['undo', 'redo', 'cut', 'copy', 'selectAll'])
    const p = t.find((i) => i.label === 'Paste')
    expect(p?.role).toBeUndefined()
    ;(p?.click as () => void)()
    expect(paste).toHaveBeenCalledOnce()
  })

  it('selected static text gets only Copy; empty space gets no menu', () => {
    expect(menuLabels(buildContextMenuTemplate({ isEditable: false, selectionText: 'hello', editFlags: flags({ canCopy: true }) }, () => undefined))).toEqual(['Copy'])
    expect(buildContextMenuTemplate({ isEditable: false, selectionText: '   ', editFlags: flags() }, () => undefined)).toEqual([])
    expect(buildContextMenuTemplate({ isEditable: false, selectionText: '', editFlags: flags() }, () => undefined)).toEqual([])
  })

  it('has no emoji or non-ASCII labels', () => {
    const t = buildContextMenuTemplate({ isEditable: true, selectionText: '', editFlags: flags() }, () => undefined)
    for (const l of menuLabels(t)) expect(l).toMatch(/^[\x20-\x7e]+$/)
  })
})

describe('running editing commands', () => {
  const fakeWc = () => ({
    insertText: vi.fn(async () => undefined),
    undo: vi.fn(),
    redo: vi.fn(),
    cut: vi.fn(),
    copy: vi.fn(),
    selectAll: vi.fn()
  })

  it('paste inserts the clipboard text at the caret', async () => {
    const wc = fakeWc()
    await runEditCommand(wc, 'paste', async () => 'pasted text')
    expect(wc.insertText).toHaveBeenCalledWith('pasted text')
  })

  it('paste with an empty clipboard does nothing', async () => {
    const wc = fakeWc()
    await pasteText(wc, async () => '')
    expect(wc.insertText).not.toHaveBeenCalled()
  })

  it('the other commands go to the matching editing command', async () => {
    const wc = fakeWc()
    for (const c of ['undo', 'redo', 'cut', 'copy', 'selectAll'] as const) await runEditCommand(wc, c, async () => '')
    expect(wc.undo).toHaveBeenCalledOnce()
    expect(wc.redo).toHaveBeenCalledOnce()
    expect(wc.cut).toHaveBeenCalledOnce()
    expect(wc.copy).toHaveBeenCalledOnce()
    expect(wc.selectAll).toHaveBeenCalledOnce()
    expect(wc.insertText).not.toHaveBeenCalled()
  })

  it('the IPC channel is allow-listed and takes exactly one known command', () => {
    expect(INVOKE_CHANNELS).toContain('edit:run')
    const schema = ipcArgSchemas['edit:run']
    expect(schema.safeParse(['paste']).success).toBe(true)
    expect(schema.safeParse(['format-disk']).success).toBe(false)
    expect(schema.safeParse([]).success).toBe(false)
    expect(schema.safeParse(['paste', 'copy']).success).toBe(false)
  })
})
