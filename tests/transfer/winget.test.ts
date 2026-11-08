// App migration with winget: parsing of captured winget output, the app list sent between PCs,
// selection, and the install runner. winget itself is always mocked: nothing is ever installed.

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appListItem } from '../../src/engine/transfer/items'
import type { ReceiveResult } from '../../src/engine/transfer/protocol'
import { Receiver } from '../../src/engine/transfer/receiver'
import { sendTransfer } from '../../src/engine/transfer/sender'
import {
  ADMIN_MESSAGE,
  APP_LIST_PATH,
  buildAppList,
  chosenApps,
  classifyInstall,
  defaultSelection,
  installApps,
  installArgs,
  installedIds,
  lastMessage,
  parseAppList,
  parseWingetExport,
  parseWingetList,
  readAppList,
  serializeAppList,
  WINGET_MISSING,
  type AppList,
  type InstallProgress,
  type ListedApp,
  type WingetExec,
  type WingetRun
} from '../../src/engine/transfer/winget'

const FIXTURES = join(__dirname, 'fixtures')
const fixture = (name: string) => readFile(join(FIXTURES, name), 'utf8')
const run = (code: number, stdout = '', stderr = ''): WingetRun => ({ code, stdout, stderr })

/** Console width of a string the way winget measures it (CJK takes two columns). */
function width(s: string): number {
  let w = 0
  for (const ch of s) w += /[ᄀ-ᅟ⺀-〾ぁ-㏿㐀-䶿一-鿿가-힣＀-｠]/.test(ch) ? 2 : 1
  return w
}

/** Builds a table like winget does: each column padded by on-screen width to the widest cell + 1. */
function table(header: string[], rows: string[][]): string {
  const widths = header.map((h, i) => Math.max(width(h), ...rows.map((r) => width(r[i] ?? ''))) + 1)
  const line = (cells: string[]) => cells.map((c, i) => (i === cells.length - 1 ? c : c + ' '.repeat(widths[i]! - width(c)))).join('')
  return [line(header), '-'.repeat(widths.reduce((a, b) => a + b, 0)), ...rows.map(line)].join('\r\n') + '\r\n'
}

describe('parseWingetExport', () => {
  it('reads package IDs, versions and sources from a captured export', async () => {
    const pkgs = parseWingetExport(await fixture('winget-export.json'))
    expect(pkgs).toHaveLength(5)
    expect(pkgs[0]).toEqual({ id: '7zip.7zip', version: '25.01', source: 'winget' })
    expect(pkgs.find((p) => p.id === 'XP99VR1BPSBQJ2')).toEqual({ id: 'XP99VR1BPSBQJ2', version: '1.3.170.0', source: 'msstore' })
  })

  it('accepts a byte-order mark and a missing version', () => {
    const text = '﻿' + JSON.stringify({ Sources: [{ SourceDetails: { Name: 'winget' }, Packages: [{ PackageIdentifier: 'Git.Git' }] }] })
    expect(parseWingetExport(text)).toEqual([{ id: 'Git.Git', version: '', source: 'winget' }])
  })

  it('throws on anything that is not an export', () => {
    expect(() => parseWingetExport('not json')).toThrow(/not valid JSON/)
    expect(() => parseWingetExport('{}')).toThrow(/Sources/)
    expect(() => parseWingetExport(JSON.stringify({ Sources: [{ Packages: [] }] }))).toThrow(/source without a name/)
    expect(() => parseWingetExport(JSON.stringify({ Sources: [{ SourceDetails: { Name: 'winget' }, Packages: [{ Version: '1' }] }] }))).toThrow(/without an identifier/)
  })
})

describe('parseWingetList', () => {
  it('reads a captured English table, with Turkish names, IDs containing spaces and empty sources', async () => {
    const rows = parseWingetList(await fixture('winget-list-en.txt'))
    expect(rows).toHaveLength(15)
    expect(rows[0]).toEqual({ name: '7-Zip 25.01 (x64)', id: '7zip.7zip', source: 'winget', idTruncated: false })
    expect(rows.find((r) => r.name === 'Aimlabs')).toMatchObject({ id: 'ARP\\Machine\\X64\\Steam App 714010', source: '' })
    expect(rows.find((r) => r.id === 'XP99VR1BPSBQJ2')).toMatchObject({ name: 'Epic Games Launcher', source: 'msstore' })
    expect(rows.map((r) => r.name)).toContain('NVIDIA Grafik Sürücüsü 610.88')
    expect(rows.find((r) => r.name === 'Fotoğraflar')).toMatchObject({ id: 'ARP\\Machine\\X64\\ODPhotosOneDriveSetup.exe', source: '' })
  })

  it('handles translated headers, a missing Available column, wide characters, spinners and truncated IDs', () => {
    const out =
      '\r-\r\\\r|\r   \r' +
      table(
        ['Name', 'ID', 'Version', 'Quelle'],
        [
          ['微信', 'Tencent.WeChat', '3.9.12', 'winget'],
          ['メモ帳++', 'Notepad++.Notepad++', '8.7', 'winget'],
          ['Ein sehr langes Programm', 'Vendor.SomeVeryLongPackageNam…', '1.0', 'winget'],
          ['Lokales Tool', 'ARP\\Machine\\X64\\Lokales Tool', '2.0', '']
        ]
      ) +
      '\r\n2 Pakete haben Pins, die ein Upgrade verhindern.\r\n'
    const rows = parseWingetList(out)
    expect(rows).toEqual([
      { name: '微信', id: 'Tencent.WeChat', source: 'winget', idTruncated: false },
      { name: 'メモ帳++', id: 'Notepad++.Notepad++', source: 'winget', idTruncated: false },
      { name: 'Ein sehr langes Programm', id: 'Vendor.SomeVeryLongPackageNam', source: 'winget', idTruncated: true },
      { name: 'Lokales Tool', id: 'ARP\\Machine\\X64\\Lokales Tool', source: '', idTruncated: false }
    ])
  })

  it('copes with a multi-word column title between Id and Source', () => {
    const out = table(
      ['Nom', 'ID', 'Version', 'Version disponible', 'Source'],
      [['Visual Studio Code', 'Microsoft.VisualStudioCode', '1.95', '1.96', 'winget']]
    )
    expect(parseWingetList(out)).toEqual([{ name: 'Visual Studio Code', id: 'Microsoft.VisualStudioCode', source: 'winget', idTruncated: false }])
  })

  it('reads LF-only output and ignores colour codes', () => {
    const out = table(['Name', 'Id', 'Version', 'Source'], [['Git', 'Git.Git', '2.47', 'winget']]).replace(/\r\n/g, '\n').replace('Git.Git', '\x1b[1mGit.Git\x1b[0m')
    // The escape codes are removed before columns are measured.
    expect(parseWingetList(out.replace('\x1b[1m', '').replace('\x1b[0m', ''))[0]).toMatchObject({ id: 'Git.Git' })
    expect(parseWingetList(out)[0]).toMatchObject({ name: 'Git', source: 'winget' })
  })

  it('throws when there is no table or the columns do not line up', () => {
    expect(() => parseWingetList('No installed package found matching input criteria.\r\n')).toThrow(/did not print its table/)
    const bad = table(['Name', 'Id', 'Version', 'Source'], [['App', 'Some.App', '1', 'winget']]).replace('winget', 'win get here')
    expect(() => parseWingetList(bad)).toThrow(/can't read/)
  })
})

describe('buildAppList', () => {
  it('joins export IDs with list names; registry-only programs are listed to install by hand', async () => {
    const list = buildAppList(parseWingetExport(await fixture('winget-export.json')), parseWingetList(await fixture('winget-list-en.txt')), 'OLD-PC', new Date('2026-11-08T10:00:00Z'))
    expect(list.from).toBe('OLD-PC')
    expect(list.created).toBe('2026-11-08T10:00:00.000Z')
    expect(list.apps.map((a) => a.id)).toEqual(['7zip.7zip', 'Adobe.Acrobat.Pro', 'Microsoft.AppInstaller', 'XP99VR1BPSBQJ2', 'Microsoft.UI.Xaml.2.7'])
    expect(list.apps[0]).toEqual({ id: '7zip.7zip', name: '7-Zip 25.01 (x64)', version: '25.01', source: 'winget' })
    expect(list.apps.find((a) => a.id === 'XP99VR1BPSBQJ2')).toMatchObject({ name: 'Epic Games Launcher', source: 'msstore' })
    // ARP rows without a source; MSIX rows (Store system packages) are left out.
    expect(list.manual.map((m) => m.name)).toEqual(['ADB & Fastboot++', 'Aimlabs', 'Fotoğraflar', 'NVIDIA Grafik Sürücüsü 610.88', 'YUNZII B75 Keyboard'])
  })

  it('lists packages from other sources or with odd IDs by hand, and never uses a truncated ID for a name', () => {
    const list = buildAppList(
      [
        { id: 'Corp.Tool', version: '1', source: 'company-repo' },
        { id: '--force', version: '1', source: 'winget' },
        { id: 'Vendor.Long', version: '2', source: 'winget' },
        { id: 'vendor.long', version: '2', source: 'winget' }
      ],
      [{ name: 'Wrong name', id: 'Vendor.Long', source: 'winget', idTruncated: true }],
      'PC',
      new Date()
    )
    expect(list.apps).toEqual([{ id: 'Vendor.Long', name: 'Vendor.Long', version: '2', source: 'winget' }])
    expect(list.manual.map((m) => m.name).sort()).toEqual(['--force', 'Corp.Tool'])
  })
})

describe('app list file', () => {
  const sample: AppList = {
    from: 'OLD-PC',
    created: '2026-11-08T10:00:00.000Z',
    apps: [
      { id: '7zip.7zip', name: '7-Zip', version: '25.01', source: 'winget' },
      { id: 'XP99VR1BPSBQJ2', name: 'Epic Games Launcher', version: '1.3', source: 'msstore' }
    ],
    manual: [{ name: 'Fotoğraflar', version: '' }]
  }
  const raw = (patch: Record<string, unknown>) => JSON.stringify({ ...JSON.parse(serializeAppList(sample)), ...patch })
  const withApp = (app: Record<string, unknown>) => raw({ apps: [app] })

  it('round-trips', () => {
    expect(parseAppList(serializeAppList(sample))).toEqual(sample)
  })

  it('rejects other formats, versions and malformed entries', () => {
    expect(() => parseAppList('nope')).toThrow(/not valid JSON/)
    expect(() => parseAppList(raw({ format: 'other' }))).toThrow(/not a DriveKit app list/)
    expect(() => parseAppList(raw({ version: 2 }))).toThrow(/version 2/)
    expect(() => parseAppList(raw({ apps: 'x' }))).toThrow(/malformed/)
    expect(() => parseAppList(withApp({ id: '--override', name: 'x', version: '', source: 'winget' }))).toThrow(/invalid package ID/)
    expect(() => parseAppList(withApp({ id: 'a b', name: 'x', version: '', source: 'winget' }))).toThrow(/invalid package ID/)
    expect(() => parseAppList(withApp({ id: 'A.B', name: 'x', version: '', source: 'evil' }))).toThrow(/unknown source/)
    expect(() => parseAppList(withApp({ id: 'A.B', version: '', source: 'winget' }))).toThrow(/without a name/)
    const dupe = { id: 'A.B', name: 'x', version: '', source: 'winget' }
    expect(() => parseAppList(raw({ apps: [dupe, { ...dupe, id: 'a.b' }] }))).toThrow(/twice/)
  })

  it('strips control characters from names shown in the UI', () => {
    const list = parseAppList(withApp({ id: 'A.B', name: 'Bad\u0007\nName', version: '1', source: 'winget' }))
    expect(list.apps[0]!.name).toBe('Bad  Name')
  })
})

describe('selection', () => {
  const list: AppList = {
    from: 'PC',
    created: '',
    apps: [
      { id: 'A.One', name: 'One', version: '', source: 'winget' },
      { id: 'B.Two', name: 'Two', version: '', source: 'winget' },
      { id: 'C.Three', name: 'Three', version: '', source: 'msstore' }
    ],
    manual: []
  }

  it('ticks only apps not installed yet', () => {
    expect(defaultSelection(list.apps, new Set(['b.two']))).toEqual(['A.One', 'C.Three'])
    expect(defaultSelection(list.apps, new Set(['a.one', 'b.two', 'c.three']))).toEqual([])
  })

  it('returns the ticked apps in list order, ignoring case', () => {
    expect(chosenApps(list, ['c.three', 'A.One']).map((a) => a.id)).toEqual(['A.One', 'C.Three'])
  })

  it('refuses IDs that are not in the received list, and empty choices', () => {
    expect(() => chosenApps(list, ['A.One', 'Evil.Package'])).toThrow(/not in the app list/)
    expect(() => chosenApps(list, [])).toThrow(/No apps chosen/)
    expect(() => chosenApps(list, 'A.One')).toThrow(/No apps chosen/)
    expect(() => chosenApps(list, [1])).toThrow(/No apps chosen/)
  })
})

describe('install runner (winget mocked)', () => {
  const apps: ListedApp[] = [
    { id: 'A.One', name: 'One', version: '1', source: 'winget' },
    { id: 'XP99VR1BPSBQJ2', name: 'Store app', version: '1', source: 'msstore' },
    { id: 'C.Three', name: 'Three', version: '1', source: 'winget' }
  ]

  it('builds the exact install command', () => {
    expect(installArgs(apps[1]!)).toEqual([
      'install',
      '--id',
      'XP99VR1BPSBQJ2',
      '-e',
      '--source',
      'msstore',
      '--accept-package-agreements',
      '--accept-source-agreements',
      '--silent',
      '--disable-interactivity'
    ])
  })

  it('classifies winget exit codes', () => {
    expect(classifyInstall(run(0))).toEqual({ state: 'installed', message: 'Installed' })
    expect(classifyInstall(run(0x8a150061)).state).toBe('already-installed')
    expect(classifyInstall(run(0x8a15002b)).state).toBe('already-installed')
    expect(classifyInstall(run(0x8a150019))).toEqual({ state: 'needs-admin', message: ADMIN_MESSAGE })
    expect(classifyInstall(run(1223)).state).toBe('needs-admin')
    expect(classifyInstall(run(0x8a150014))).toEqual({ state: 'failed', message: 'winget found no package with this ID' })
    expect(classifyInstall(run(0x8a150109)).state).toBe('installed')
    expect(classifyInstall(run(0x80070005, 'Found App [A.One]\r\n  ██████▒▒▒  50%\r\nInstaller failed with exit code: 5\r\n'))).toEqual({
      state: 'failed',
      message: 'winget stopped with code 0x80070005: Installer failed with exit code: 5'
    })
  })

  it('lastMessage skips spinners and progress bars', () => {
    expect(lastMessage(run(1, 'Downloading\r\n  ██████████  100%\r\n-\r\n'))).toBe('Downloading')
  })

  it('installs one app at a time, in order, and reports each result', async () => {
    const calls: string[][] = []
    let running = 0
    const exec: WingetExec = async (args, timeoutMs) => {
      expect(timeoutMs).toBeGreaterThan(0)
      expect(++running).toBe(1)
      calls.push(args)
      await new Promise((r) => setTimeout(r, 5))
      running--
      const id = args[2]
      return id === 'A.One' ? run(0) : id === 'XP99VR1BPSBQJ2' ? run(0x8a150019) : run(0x8a150061)
    }
    const events: InstallProgress[] = []
    const res = await installApps(apps, { exec, onProgress: (p) => events.push(p) })
    expect(calls.map((c) => c[2])).toEqual(['A.One', 'XP99VR1BPSBQJ2', 'C.Three'])
    expect(res.map((r) => r.state)).toEqual(['installed', 'needs-admin', 'already-installed'])
    expect(res[1]).toMatchObject({ message: ADMIN_MESSAGE, code: 0x8a150019 })
    expect(events.map((e) => `${e.index}:${e.state}`)).toEqual(['0:installing', '0:installed', '1:installing', '1:needs-admin', '2:installing', '2:already-installed'])
  })

  it('reports winget failing to run for one app and goes on with the next', async () => {
    let n = 0
    const exec: WingetExec = async () => {
      if (n++ === 0) throw new Error('winget install did not finish within 30 minutes and was stopped')
      return run(0)
    }
    const res = await installApps(apps.slice(0, 2), { exec })
    expect(res.map((r) => [r.state, r.message])).toEqual([
      ['failed', 'winget install did not finish within 30 minutes and was stopped'],
      ['installed', 'Installed']
    ])
  })

  it('stopping lets the current app finish and installs nothing after it', async () => {
    const ctl = new AbortController()
    const called: string[] = []
    const exec: WingetExec = async (args) => {
      called.push(args[2]!)
      ctl.abort()
      return run(0)
    }
    const res = await installApps(apps, { exec, signal: ctl.signal })
    expect(called).toEqual(['A.One'])
    expect(res.map((r) => r.state)).toEqual(['installed', 'skipped', 'skipped'])
  })

  it('installs nothing for an empty choice', async () => {
    const exec: WingetExec = async () => {
      throw new Error('must not run')
    }
    expect(await installApps([], { exec })).toEqual([])
  })
})

describe('reading the app list (winget mocked)', () => {
  /** A fake winget: export writes the captured export file; list prints the captured table. */
  const fakeWinget = (o: { exportCode?: number; listCode?: number } = {}): { exec: WingetExec; calls: string[][] } => {
    const calls: string[][] = []
    const exec: WingetExec = async (args) => {
      calls.push(args)
      if (args[0] === 'export') {
        if (o.exportCode) return run(o.exportCode, 'Failed when searching source: winget\r\n')
        await writeFile(args[2]!, await fixture('winget-export.json'))
        return run(0, 'Installed package is not available from any source: Quick Assist\r\n')
      }
      if (args[0] === 'list') return o.listCode ? run(o.listCode, '', 'boom') : run(0, await fixture('winget-list-en.txt'))
      throw new Error(`unexpected winget ${args.join(' ')}`)
    }
    return { exec, calls }
  }

  it.runIf(process.platform === 'win32')('runs export then list, read-only, and builds the list', async () => {
    const { exec, calls } = fakeWinget()
    const list = await readAppList('OLD-PC', exec, new Date('2026-11-08T00:00:00Z'))
    expect(calls.map((c) => c[0])).toEqual(['export', 'list'])
    expect(calls[0]).toEqual(['export', '-o', calls[0]![2], '--include-versions', '--accept-source-agreements', '--disable-interactivity'])
    expect(list.apps).toHaveLength(5)
    expect(list.manual).toHaveLength(5)
  })

  it.runIf(process.platform === 'win32')('throws with the exit code when export or list fails', async () => {
    await expect(readAppList('PC', fakeWinget({ exportCode: 0x8a15000f }).exec)).rejects.toThrow(/winget export failed \(0x8A15000F\): Failed when searching source: winget/)
    await expect(readAppList('PC', fakeWinget({ listCode: 1 }).exec)).rejects.toThrow(/winget list failed \(0x00000001\): boom/)
  })

  it.runIf(process.platform === 'win32')('passes on the explicit error when winget is missing', async () => {
    const exec: WingetExec = async () => {
      throw new Error(WINGET_MISSING)
    }
    await expect(readAppList('PC', exec)).rejects.toThrow(/winget was not found/)
    await expect(installedIds(exec)).rejects.toThrow(/winget was not found/)
  })

  it.runIf(process.platform === 'win32')('installedIds returns lower-cased IDs from the export', async () => {
    const ids = await installedIds(fakeWinget().exec)
    expect(ids.has('7zip.7zip')).toBe(true)
    expect(ids.has('xp99vr1bpsbqj2')).toBe(true)
  })
})

describe('app list over the transfer protocol', () => {
  let base: string
  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'dk-winget-'))
  })
  afterEach(async () => {
    await rm(base, { recursive: true, force: true })
  })

  async function receive(items: Parameters<typeof sendTransfer>[0]['items']): Promise<ReceiveResult> {
    const dest = join(base, 'dest')
    await mkdir(dest, { recursive: true })
    let done!: (r: ReceiveResult) => void
    const finished = new Promise<ReceiveResult>((res) => (done = res))
    const r: Receiver = new Receiver({ host: '127.0.0.1', port: 0, onOffer: () => void r.accept(dest), onDone: done })
    const { port, code } = await r.start()
    await sendTransfer({ host: '127.0.0.1', port, code, from: 'OLD-PC', items })
    return finished
  }

  it('the new PC gets the verified list in memory and as a saved file', async () => {
    const list: AppList = { from: 'OLD-PC', created: '2026-11-08T00:00:00.000Z', apps: [{ id: '7zip.7zip', name: '7-Zip', version: '25.01', source: 'winget' }], manual: [] }
    const res = await receive([appListItem(list)])
    expect(res.outcome).toBe('done')
    expect(parseAppList(res.appList!)).toEqual(list)
    expect(parseAppList(await readFile(join(base, 'dest', ...APP_LIST_PATH.split('/')), 'utf8'))).toEqual(list)
  })

  it('a file at that path inside a folder item is not taken as the app list', async () => {
    const data = Buffer.from(serializeAppList({ from: 'X', created: '', apps: [], manual: [] }))
    const res = await receive([{ kind: 'folder', label: 'Installed apps', files: [{ rel: APP_LIST_PATH, size: data.length, data }], bytes: data.length, problems: [] }])
    expect(res.outcome).toBe('done')
    expect(res.appList).toBeUndefined()
  })
})
