/**
 * The recorder script that runs INSIDE Windows Sandbox (PowerShell 5.1, as the sandbox's own
 * user). It is written to the read-only input folder; the .wsb logon command starts it.
 *
 * What it does, in order: reads config.json; takes a baseline of processes, files under the usual
 * places, Run keys, scheduled tasks and services; copies the chosen file to the sandbox desktop
 * and starts it; every 2 seconds notes new processes, network connection attempts and new DNS
 * names; every 15 seconds looks for new or changed files; takes screenshots at the configured
 * seconds; at the time limit (or 20 quiet seconds after the program and everything it started
 * have ended) it takes a last look, writes done.json and shuts the sandbox down, which closes its
 * window.
 *
 * Output is one JSON object per line in events.jsonl (see saferun-report.ts for the shapes). A
 * problem inside the recorder is written to recorder-errors.txt and the run goes on: the report
 * shows those lines, so a blind spot is never hidden.
 *
 * No backtick and no dollar-brace appear below, so the text can be a plain raw template string.
 */
export const RECORDER_SCRIPT = String.raw`# Game Control Center - Safe Run recorder. Runs inside Windows Sandbox only.
$ErrorActionPreference = 'Continue'
$guest = 'C:\SafeRun\guest'
$res = 'C:\SafeRun\results'
$eventsFile = Join-Path $res 'events.jsonl'
$errorsFile = Join-Path $res 'recorder-errors.txt'
$clock = [Diagnostics.Stopwatch]::StartNew()

function Note-Error([string]$where, $err) {
  try { Add-Content -LiteralPath $errorsFile -Value ('[{0}s] {1}: {2}' -f [math]::Round($clock.Elapsed.TotalSeconds, 1), $where, [string]$err) -Encoding UTF8 } catch { }
}

function Emit([string]$kind, [hashtable]$data) {
  try {
    $o = [ordered]@{ t = [math]::Round($clock.Elapsed.TotalSeconds, 1); kind = $kind }
    foreach ($k in $data.Keys) { $o[$k] = $data[$k] }
    ($o | ConvertTo-Json -Compress -Depth 4) | Add-Content -LiteralPath $eventsFile -Encoding UTF8
  } catch { Note-Error 'Emit' $_ }
}

try { $cfg = Get-Content -LiteralPath (Join-Path $guest 'config.json') -Raw | ConvertFrom-Json } catch {
  Note-Error 'config.json' $_
  Set-Content -LiteralPath (Join-Path $res 'done.json') -Value '{"finished":false,"elapsedSec":0,"sampleExited":false,"exitCode":null}'
  shutdown.exe /s /t 5
  exit 1
}
$limit = [int]$cfg.limitSec

$desktop = [Environment]::GetFolderPath('Desktop')
$watch = @(
  $desktop,
  [Environment]::GetFolderPath('MyDocuments'),
  $env:APPDATA,
  $env:LOCALAPPDATA,
  $env:ProgramData,
  'C:\Users\Public',
  'C:\Program Files',
  'C:\Program Files (x86)'
) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | Select-Object -Unique

$runKeys = @(
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run',
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\RunOnce',
  'HKLM:\Software\Microsoft\Windows\CurrentVersion\Run',
  'HKLM:\Software\Microsoft\Windows\CurrentVersion\RunOnce',
  'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run',
  'HKLM:\Software\Microsoft\Windows NT\CurrentVersion\Winlogon'
)

function Get-FileMap {
  $m = @{}
  foreach ($d in $watch) {
    Get-ChildItem -LiteralPath $d -Recurse -Force -File -ErrorAction SilentlyContinue | ForEach-Object {
      $m[$_.FullName] = ('{0}|{1}' -f $_.Length, $_.LastWriteTimeUtc.Ticks)
    }
  }
  return $m
}

function Get-RunMap {
  $m = @{}
  foreach ($k in $runKeys) {
    if (-not (Test-Path -LiteralPath $k)) { continue }
    $p = Get-ItemProperty -LiteralPath $k -ErrorAction SilentlyContinue
    if ($null -eq $p) { continue }
    foreach ($n in $p.PSObject.Properties) {
      if ($n.Name -like 'PS*') { continue }
      if ($k -like '*Winlogon' -and @('Shell', 'Userinit', 'Taskman') -notcontains $n.Name) { continue }
      $m[($k + '|' + $n.Name)] = [string]$n.Value
    }
  }
  return $m
}

function Get-TaskMap {
  $m = @{}
  try {
    Get-ScheduledTask -ErrorAction Stop | ForEach-Object {
      $a = ($_.Actions | ForEach-Object { ([string]$_.Execute + ' ' + [string]$_.Arguments).Trim() }) -join ' ; '
      $m[($_.TaskPath + $_.TaskName)] = $a
    }
  } catch { Note-Error 'scheduled tasks' $_ }
  return $m
}

function Get-ServiceMap {
  $m = @{}
  try {
    Get-CimInstance -ClassName Win32_Service -ErrorAction Stop | ForEach-Object { $m[$_.Name] = [string]$_.PathName }
  } catch { Note-Error 'services' $_ }
  return $m
}

function Get-ProcList {
  try { return @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop) } catch { Note-Error 'processes' $_; return @() }
}

Emit 'start' @{ runId = [string]$cfg.runId; limitSec = $limit; internet = [bool]$cfg.allowInternet }

$baseFiles = Get-FileMap
$baseRun = Get-RunMap
$baseTasks = Get-TaskMap
$baseServices = Get-ServiceMap
$baseProcs = @{}
foreach ($p in (Get-ProcList)) { $baseProcs[[int]$p.ProcessId] = $true }
$knownDns = @{}
try { Get-DnsClientCache -ErrorAction Stop | ForEach-Object { $knownDns[[string]$_.Entry] = $true } } catch { Note-Error 'dns cache' $_ }

$seenProcs = @{}
$seenConns = @{}
$seenFiles = @{}
$seenRun = @{}
$seenTasks = @{}
$seenServices = @{}
$descendants = @{}
$sampleCopy = Join-Path $desktop ([string]$cfg.fileName)
$sampleProc = $null
$samplePid = 0
$sampleExited = $false
$exitCode = $null
$shotsTaken = @{}
$lastActivity = $clock.Elapsed.TotalSeconds
$lastScan = 0

function Take-Shot([int]$sec) {
  try {
    Add-Type -AssemblyName System.Windows.Forms, System.Drawing
    $b = [System.Windows.Forms.SystemInformation]::VirtualScreen
    $bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)
    $g.Dispose()
    $name = ('shot-{0}s.png' -f $sec)
    $bmp.Save((Join-Path $res $name), [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    Emit 'screenshot' @{ file = $name }
  } catch { Note-Error 'screenshot' $_ }
}

function Poll-Processes {
  $list = Get-ProcList
  $byPid = @{}
  foreach ($p in $list) { $byPid[[int]$p.ProcessId] = $p }
  $new = 0
  foreach ($p in $list) {
    $id = [int]$p.ProcessId
    if ($baseProcs.ContainsKey($id) -or $seenProcs.ContainsKey($id) -or $id -eq $PID) { continue }
    $parent = [int]$p.ParentProcessId
    if ($parent -eq $PID) { $seenProcs[$id] = $true; continue }
    $seenProcs[$id] = $true
    $from = ($id -eq $samplePid) -or $descendants.ContainsKey($parent)
    if ($from) { $descendants[$id] = $true }
    $new++
    Emit 'process' @{ pid = $id; ppid = $parent; name = [string]$p.Name; path = [string]$p.ExecutablePath; cmd = [string]$p.CommandLine; fromSample = [bool]$from }
  }
  $alive = 0
  foreach ($d in @($descendants.Keys)) { if ($byPid.ContainsKey([int]$d) -and [int]$d -ne $samplePid) { $alive++ } }
  return @{ New = $new; Alive = $alive; ByPid = $byPid }
}

function Poll-Network($byPid) {
  $new = 0
  try {
    Get-NetTCPConnection -ErrorAction Stop | ForEach-Object {
      $r = [string]$_.RemoteAddress
      if ($r -in @('0.0.0.0', '::', '127.0.0.1', '::1', '')) { return }
      $key = ('{0}|{1}|{2}' -f $_.OwningProcess, $r, $_.RemotePort)
      if ($seenConns.ContainsKey($key)) { return }
      $seenConns[$key] = $true
      $new++
      $pn = ''
      if ($byPid.ContainsKey([int]$_.OwningProcess)) { $pn = [string]$byPid[[int]$_.OwningProcess].Name }
      Emit 'connection' @{ pid = [int]$_.OwningProcess; process = $pn; remote = $r; port = [int]$_.RemotePort; state = [string]$_.State }
    }
  } catch { Note-Error 'tcp connections' $_ }
  try {
    Get-DnsClientCache -ErrorAction Stop | ForEach-Object {
      $n = [string]$_.Entry
      if ($knownDns.ContainsKey($n)) { return }
      $knownDns[$n] = $true
      $new++
      Emit 'dns' @{ name = $n }
    }
  } catch { Note-Error 'dns cache' $_ }
  return $new
}

function Scan-Disk {
  $new = 0
  $now = Get-FileMap
  foreach ($path in $now.Keys) {
    if ($path -eq $sampleCopy) { continue }
    $sig = $now[$path]
    if ($seenFiles[$path] -eq $sig) { continue }
    $size = [int64]($sig.Split('|')[0])
    if (-not $baseFiles.ContainsKey($path)) {
      $seenFiles[$path] = $sig; $new++
      Emit 'file' @{ action = 'created'; path = $path; size = $size }
    } elseif ($baseFiles[$path] -ne $sig) {
      $seenFiles[$path] = $sig; $new++
      Emit 'file' @{ action = 'changed'; path = $path; size = $size }
    }
  }
  $run = Get-RunMap
  foreach ($k in $run.Keys) {
    if ($seenRun[$k] -eq $run[$k]) { continue }
    if ($baseRun.ContainsKey($k) -and $baseRun[$k] -eq $run[$k]) { continue }
    $seenRun[$k] = $run[$k]; $new++
    $parts = $k.Split('|')
    Emit 'runkey' @{ key = $parts[0]; name = $parts[1]; value = $run[$k] }
  }
  $tasks = Get-TaskMap
  foreach ($k in $tasks.Keys) {
    if ($baseTasks.ContainsKey($k) -or $seenTasks.ContainsKey($k)) { continue }
    $seenTasks[$k] = $true; $new++
    Emit 'task' @{ name = $k; action = $tasks[$k] }
  }
  $svc = Get-ServiceMap
  foreach ($k in $svc.Keys) {
    if ($baseServices.ContainsKey($k) -or $seenServices.ContainsKey($k)) { continue }
    $seenServices[$k] = $true; $new++
    Emit 'service' @{ name = $k; path = $svc[$k] }
  }
  return $new
}

# ---- start the chosen file (a copy on the sandbox desktop, so installers can write next to it) ----
try {
  Copy-Item -LiteralPath (Join-Path $guest ('sample\' + [string]$cfg.fileName)) -Destination $sampleCopy -Force -ErrorAction Stop
  $work = $desktop
  switch ([string]$cfg.ext) {
    '.msi' { $sampleProc = Start-Process -FilePath 'msiexec.exe' -ArgumentList @('/i', ('"' + $sampleCopy + '"'), '/passive') -WorkingDirectory $work -PassThru -ErrorAction Stop }
    { $_ -in '.bat', '.cmd' } { $sampleProc = Start-Process -FilePath 'cmd.exe' -ArgumentList @('/c', ('"' + $sampleCopy + '"')) -WorkingDirectory $work -PassThru -ErrorAction Stop }
    '.ps1' { $sampleProc = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $sampleCopy + '"')) -WorkingDirectory $work -PassThru -ErrorAction Stop }
    { $_ -in '.vbs', '.js' } { $sampleProc = Start-Process -FilePath 'wscript.exe' -ArgumentList @(('"' + $sampleCopy + '"')) -WorkingDirectory $work -PassThru -ErrorAction Stop }
    '.jar' { $sampleProc = Start-Process -FilePath 'javaw.exe' -ArgumentList @('-jar', ('"' + $sampleCopy + '"')) -WorkingDirectory $work -PassThru -ErrorAction Stop }
    default { $sampleProc = Start-Process -FilePath $sampleCopy -WorkingDirectory $work -PassThru -ErrorAction Stop }
  }
  $samplePid = [int]$sampleProc.Id
  $descendants[$samplePid] = $true
  Emit 'sample-start' @{ pid = $samplePid; command = $sampleCopy }
} catch {
  Emit 'sample-error' @{ message = [string]$_.Exception.Message }
}

# ---- watch ----
while ($true) {
  $elapsed = $clock.Elapsed.TotalSeconds
  $poll = Poll-Processes
  $net = Poll-Network $poll.ByPid
  $activity = $poll.New + $net
  foreach ($s in $cfg.shots) {
    if ($elapsed -ge $s -and -not $shotsTaken.ContainsKey([int]$s)) { $shotsTaken[[int]$s] = $true; Take-Shot ([int]$s) }
  }
  if ($elapsed - $lastScan -ge 15) { $lastScan = $elapsed; $activity += (Scan-Disk) }
  if ($null -ne $sampleProc -and -not $sampleExited) {
    if (-not $poll.ByPid.ContainsKey($samplePid)) {
      $sampleExited = $true
      try { $sampleProc.Refresh(); $exitCode = $sampleProc.ExitCode } catch { $exitCode = $null }
      Emit 'sample-exit' @{ exitCode = $exitCode }
      $activity++
    }
  }
  if ($activity -gt 0) { $lastActivity = $elapsed }
  if ($elapsed -ge $limit) { break }
  $programDone = ($null -eq $sampleProc) -or ($sampleExited -and $poll.Alive -eq 0)
  if ($programDone -and $elapsed -ge 30 -and ($elapsed - $lastActivity) -ge 20) { break }
  Start-Sleep -Seconds 2
}

# ---- last look ----
$final = Poll-Processes
Poll-Network $final.ByPid | Out-Null
Scan-Disk | Out-Null
$elapsedSec = [math]::Round($clock.Elapsed.TotalSeconds, 1)
$done = [ordered]@{ finished = $true; elapsedSec = $elapsedSec; sampleExited = $sampleExited; exitCode = $exitCode }
($done | ConvertTo-Json -Compress) | Set-Content -LiteralPath (Join-Path $res 'done.json') -Encoding UTF8
shutdown.exe /s /t 3
`
