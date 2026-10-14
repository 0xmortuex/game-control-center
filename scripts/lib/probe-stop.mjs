// Stops a dev app that a probe started, without ever pattern-killing and without `taskkill /T`.
//
// The rules (a pattern-matched or stale-PID kill once closed programs that were not ours):
//  - nothing is ended by name;
//  - a PID is ended only after its LIVE ExecutablePath and CommandLine are read again and prove it
//    is ours: the dev server (its command line holds this repo's electron-vite CLI and this run's
//    unique debugging port) or a process whose command line holds this run's unique throwaway data
//    folder, or the electron program of this repo's node_modules that the dev server started;
//  - when the check fails the PID is NOT ended and is reported;
//  - each PID is ended on its own (process.kill), never as a tree.
import { spawnSync } from 'node:child_process'
import path from 'node:path'

function powershell(command) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return (r.stdout || '').trim()
}

function liveProcessInfo(pid) {
  const text = powershell(`Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}' | Select-Object ProcessId, ExecutablePath, CommandLine | ConvertTo-Json -Compress`)
  if (text === '') return null
  const o = JSON.parse(text)
  return { pid: o.ProcessId, exe: o.ExecutablePath ?? '', cmd: o.CommandLine ?? '' }
}

function listProcesses() {
  const text = powershell('@(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, ExecutablePath, CommandLine) | ConvertTo-Json -Compress')
  const rows = JSON.parse(text || '[]')
  return (Array.isArray(rows) ? rows : [rows]).map((o) => ({ pid: o.ProcessId, ppid: o.ParentProcessId, exe: o.ExecutablePath ?? '', cmd: o.CommandLine ?? '' }))
}

/**
 * @param {{ pid: number, port: number, cli: string, dataDir: string, root: string }} app
 * @returns {{ stopped: number[], notKilled: number[] }}
 */
export function stopDevApp(app) {
  const modules = path.join(app.root, 'node_modules').toLowerCase()
  const stopped = []
  const notKilled = []
  const killIfOurs = (pid, label, isOurs) => {
    const live = liveProcessInfo(pid)
    if (live === null) {
      console.log('already gone:', label, 'PID', pid)
      return
    }
    if (!isOurs(live)) {
      console.log('NOT ended (live check failed):', label, 'PID', pid, 'exe', live.exe, 'cmd', live.cmd.slice(0, 200))
      notKilled.push(pid)
      return
    }
    try {
      process.kill(pid)
      console.log('ended', label, 'PID', pid)
      stopped.push(pid)
    } catch (err) {
      console.log('could not end', label, 'PID', pid, String(err))
      notKilled.push(pid)
    }
  }
  // The processes this run owns, found before anything is ended (the dev server's children).
  const ours = listProcesses().filter(
    (o) => o.pid !== process.pid && o.pid !== app.pid && (o.cmd.includes(app.dataDir) || (o.ppid === app.pid && o.exe.toLowerCase().startsWith(modules)))
  )
  killIfOurs(app.pid, 'dev server', (l) => l.cmd.includes(app.cli) && l.cmd.includes(`--remote-debugging-port=${app.port}`))
  for (const o of ours) killIfOurs(o.pid, 'dev app process', (l) => l.cmd.includes(app.dataDir) || l.exe.toLowerCase().startsWith(modules))
  return { stopped, notKilled }
}
