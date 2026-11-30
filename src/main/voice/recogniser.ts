/**
 * The local speech recogniser: the speech engine that ships with Windows (System.Speech),
 * driven through a short PowerShell script. Nothing is downloaded, nothing leaves the PC and no
 * audio is written anywhere: the engine hands back a phrase and a confidence, that is all.
 *
 * The recogniser is given a CLOSED grammar (a list of exact phrases). It cannot recognise words
 * that are not in the list. The phrases travel in an environment variable as JSON, never inside
 * the script text, so a sound name cannot inject anything.
 *
 * `check()` only creates the recogniser class and lists the installed languages; it never opens
 * the microphone.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import type { Heard } from '../../shared/voice'
import { t } from '../i18n'

export interface ListenRequest {
  phrases: string[]
  /** true: listen for one phrase for `seconds`, then close the microphone. false: keep listening until stopped. */
  once: boolean
  seconds: number
}

export interface ListenHandlers {
  onHeard: (heard: Heard) => void
  /** Called exactly once when listening is over. `error` is a plain-English reason, or null for a normal end. */
  onEnd: (error: string | null) => void
}

export interface ListenSession {
  stop(): void
}

export interface VoiceRecogniser {
  /** null when the recogniser can be created, otherwise why not (plain English). Never opens the microphone. */
  check(): Promise<string | null>
  listen(req: ListenRequest, handlers: ListenHandlers): ListenSession
}

const SCRIPT = `
$ErrorActionPreference = 'Stop'
function Send($o) { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress)); [Console]::Out.Flush() }
try {
  Add-Type -AssemblyName System.Speech
  $recs = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
  if (-not $recs -or $recs.Count -eq 0) { Send @{ type = 'error'; code = 'none'; message = 'Windows has no speech recogniser installed.' }; exit 2 }
  $info = $recs | Where-Object { $_.Culture.Name -like 'en*' } | Select-Object -First 1
  if (-not $info) {
    $have = ($recs | ForEach-Object { $_.Culture.Name }) -join ', '
    Send @{ type = 'error'; code = 'language'; found = $have; message = ('No English speech recogniser is installed (found: ' + $have + '). Add an English speech language pack in Windows Settings > Time and language > Speech.') }
    exit 2
  }
  $engine = New-Object System.Speech.Recognition.SpeechRecognitionEngine($info)
  if ($env:GCC_VOICE_MODE -eq 'check') { Send @{ type = 'ready'; culture = $info.Culture.Name }; exit 0 }
  $phrases = ConvertFrom-Json $env:GCC_VOICE_PHRASES
  $choices = New-Object System.Speech.Recognition.Choices
  foreach ($p in $phrases) { [void]$choices.Add([string]$p) }
  $gb = New-Object System.Speech.Recognition.GrammarBuilder
  $gb.Culture = $info.Culture
  $gb.Append($choices)
  $engine.LoadGrammar((New-Object System.Speech.Recognition.Grammar($gb)))
  $engine.SetInputToDefaultAudioDevice()
  Send @{ type = 'listening' }
  $once = $env:GCC_VOICE_ONCE -eq '1'
  $deadline = [DateTime]::UtcNow.AddSeconds([double]$env:GCC_VOICE_SECONDS)
  while ($true) {
    $slice = 2.0
    if ($once) {
      $left = ($deadline - [DateTime]::UtcNow).TotalSeconds
      if ($left -le 0.05) { Send @{ type = 'timeout' }; exit 0 }
      if ($left -lt $slice) { $slice = $left }
    }
    $r = $engine.Recognize([TimeSpan]::FromSeconds($slice))
    if ($r -ne $null) {
      Send @{ type = 'heard'; text = [string]$r.Text; confidence = [double]$r.Confidence }
      if ($once) { exit 0 }
    }
  }
} catch {
  Send @{ type = 'error'; code = 'engine'; message = [string]$_.Exception.Message }
  exit 1
}
`

function encoded(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64')
}

interface Line {
  type: string
  text?: string
  confidence?: number
  message?: string
  /** For type 'error' from the script's own checks: 'none' (no recogniser) or 'language' (no English one). */
  code?: string
  /** For code 'language': the recogniser languages that are installed. */
  found?: string
}

/** The script's own errors carry a code, so the person reads them in the app's language; anything else is passed on as the script wrote it. */
function scriptError(l: Line, fallback: string): string {
  if (l.code === 'none') return t('assist.voice.rec.none')
  if (l.code === 'language') return t('assist.voice.rec.language', { found: typeof l.found === 'string' ? l.found : '' })
  return l.message ?? fallback
}

function parseLine(raw: string): Line | null {
  try {
    const v: unknown = JSON.parse(raw)
    if (typeof v === 'object' && v !== null && typeof (v as Line).type === 'string') return v as Line
  } catch {
    // PowerShell can print a banner or a warning; only JSON lines are ours.
  }
  return null
}

function run(env: Record<string, string>, onLine: (l: Line) => void, onExit: (code: number | null, stderr: string) => void): ChildProcess {
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded(SCRIPT)], {
    windowsHide: true,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let buf = ''
  let err = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (d: string) => {
    buf += d
    let nl = buf.indexOf('\n')
    while (nl >= 0) {
      const line = parseLine(buf.slice(0, nl).trim())
      buf = buf.slice(nl + 1)
      if (line) onLine(line)
      nl = buf.indexOf('\n')
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d: string) => (err += d))
  child.on('error', (e) => onExit(null, e.message))
  child.on('close', (code) => onExit(code, err.trim()))
  return child
}

export class WindowsRecogniser implements VoiceRecogniser {
  check(): Promise<string | null> {
    return new Promise((resolve) => {
      let settled = false
      const done = (v: string | null): void => {
        if (!settled) {
          settled = true
          resolve(v)
        }
      }
      let child: ChildProcess | null = null
      const timer = setTimeout(() => {
        done(t('assist.voice.rec.timeout'))
        child?.kill()
      }, 30000)
      child = run(
        { GCC_VOICE_MODE: 'check' },
        (l) => {
          if (l.type === 'ready') done(null)
          if (l.type === 'error') done(scriptError(l, t('assist.voice.rec.notCreated')))
        },
        (code, stderr) => {
          clearTimeout(timer)
          const exit = code === null ? '' : ` (exit ${code})`
          done(stderr ? t('assist.voice.rec.notStartedDetail', { exit, detail: stderr }) : t('assist.voice.rec.notStarted', { exit }))
        }
      )
    })
  }

  listen(req: ListenRequest, h: ListenHandlers): ListenSession {
    let ended = false
    let stopped = false
    let lastError: string | null = null
    const end = (error: string | null): void => {
      if (ended) return
      ended = true
      h.onEnd(error)
    }
    const child = run(
      { GCC_VOICE_MODE: 'listen', GCC_VOICE_PHRASES: JSON.stringify(req.phrases), GCC_VOICE_ONCE: req.once ? '1' : '0', GCC_VOICE_SECONDS: String(req.seconds) },
      (l) => {
        if (stopped) return
        if (l.type === 'heard' && typeof l.text === 'string' && typeof l.confidence === 'number') h.onHeard({ text: l.text, confidence: l.confidence })
        if (l.type === 'error') lastError = scriptError(l, t('assist.voice.rec.failed'))
      },
      (code, stderr) => {
        if (stopped || code === 0) end(null)
        else {
          const exit = String(code ?? 'unknown')
          end(lastError ?? (stderr ? t('assist.voice.rec.stoppedDetail', { exit, detail: stderr }) : t('assist.voice.rec.stopped', { exit })))
        }

      }
    )
    return {
      stop: () => {
        if (stopped) return
        stopped = true
        child.kill()
        end(null)
      }
    }
  }
}
