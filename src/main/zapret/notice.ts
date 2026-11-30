/**
 * The NOTICE written next to the app's own copy of Zapret and shown in the UI.
 * It states the licences as the upstream projects publish them; the owner is
 * pointed at the upstream licence texts rather than asked to trust this file.
 */
export const ZAPRET_NOTICE = [
  'Game Control Center: third-party files in this folder',
  '=====================================================',
  '',
  'This folder is the app\'s own copy of files that were imported, byte for byte,',
  'from a Zapret folder (the import screen shows each file and its SHA-256 before',
  'anything is copied). That folder is either one you chose on this PC, or the',
  'official Zapret release the app downloaded when you clicked Download: one fixed',
  'version from github.com/bol-van/zapret whose SHA-256 is written into the app,',
  'checked before the file is unpacked. The app downloads nothing on its own and',
  'does not build or modify these files. To update, import again from a newer folder.',
  '',
  'Zapret (winws.exe and its hostlist/ipset format)',
  '  Project: https://github.com/bol-van/zapret',
  '  Licence: MIT. The licence text is in the upstream repository (file "docs/LICENSE.txt"',
  '  at the time of writing). winws.exe here is the upstream binary, unmodified.',
  '',
  'WinDivert (WinDivert.dll, WinDivert64.sys)',
  '  Project: https://github.com/basil00/WinDivert (https://reqrypt.org/windivert.html)',
  '  Licence: dual-licensed by its author under LGPL-3.0-or-later OR GPL-2.0-or-later.',
  '  WinDivert is shipped here as its own separate files (a DLL and a kernel driver),',
  '  unmodified. The app does not link against it and contains none of its code; winws.exe',
  '  loads WinDivert.dll at run time. If you redistribute these files, the LGPL/GPL terms',
  '  apply to them: keep this notice and offer the WinDivert source (see the project page).',
  '',
  'cygwin1.dll (the Cygwin runtime winws.exe is built against)',
  '  Project: https://www.cygwin.com/',
  '  Licence: the Cygwin runtime is licensed under the GNU LGPL (version 3 or later) with',
  '  linking exceptions for some parts; see https://cygwin.com/licensing.html. It is a',
  '  separate DLL here and is not linked into the app.',
  '',
  'Check the upstream licence texts yourself: this notice is a summary written from',
  'the projects\' public statements, not legal advice.',
  ''
].join('\r\n')
