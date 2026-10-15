/**
 * How the mixer talks to Windows. One interface, two real implementations and the fakes the tests use.
 *
 * The real one is plain PowerShell with a little inline C# (Add-Type) that calls the documented
 * Core Audio interfaces: IMMDeviceEnumerator -> IAudioSessionManager2 -> IAudioSessionControl2 and
 * ISimpleAudioVolume. Nothing is downloaded, nothing new is bundled, and it only ever reads or sets
 * ONE session's own volume and mute. It never touches the system master volume (IAudioEndpointVolume),
 * never a device's default, never a device's settings.
 */
import fs from 'node:fs'
import { runFile } from '../exec'
import type { MixerSession } from '../../shared/mixer'

export interface MixerSetRequest {
  /** 0..1, or undefined to leave the volume alone. */
  volume?: number | undefined
  muted?: boolean | undefined
}

export interface MixerBackend {
  /** Throws a plain-English Error when app volume control cannot work on this PC. */
  check(): Promise<void>
  /** Every open audio session on the active playback devices (expired ones are not listed). */
  list(): Promise<MixerSession[]>
  /** Set one session. Returns false when the session is gone (not an error: apps exit). */
  set(id: string, req: MixerSetRequest): Promise<boolean>
}

// ---- the PowerShell + C# backend --------------------------------------------------------------

const CSHARP = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;

public class MixRow { public string Id; public int Pid; public string Exe; public string Name; public double Volume; public bool Muted; public int State; public bool System; }

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] public class MMDeviceEnumeratorCom { }

[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDeviceEnumerator {
  [PreserveSig] int EnumAudioEndpoints(int dataFlow, int stateMask, out IMMDeviceCollection devices);
  [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
  [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice device);
  [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr client);
  [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr client);
}
[ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDeviceCollection {
  [PreserveSig] int GetCount(out int count);
  [PreserveSig] int Item(int index, out IMMDevice device);
}
[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDevice {
  [PreserveSig] int Activate(ref Guid iid, int clsCtx, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object iface);
  [PreserveSig] int OpenPropertyStore(int access, out IntPtr properties);
  [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
  [PreserveSig] int GetState(out int state);
}
[ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioSessionManager2 {
  [PreserveSig] int GetAudioSessionControl(IntPtr a, int b, out IntPtr c);
  [PreserveSig] int GetSimpleAudioVolume(IntPtr a, int b, out IntPtr c);
  [PreserveSig] int GetSessionEnumerator(out IAudioSessionEnumerator sessions);
  [PreserveSig] int RegisterSessionNotification(IntPtr p);
  [PreserveSig] int UnregisterSessionNotification(IntPtr p);
  [PreserveSig] int RegisterDuckNotification([MarshalAs(UnmanagedType.LPWStr)] string id, IntPtr p);
  [PreserveSig] int UnregisterDuckNotification(IntPtr p);
}
[ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioSessionEnumerator {
  [PreserveSig] int GetCount(out int count);
  [PreserveSig] int GetSession(int index, out IAudioSessionControl2 session);
}
[ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioSessionControl2 {
  [PreserveSig] int GetState(out int state);
  [PreserveSig] int GetDisplayName([MarshalAs(UnmanagedType.LPWStr)] out string name);
  [PreserveSig] int SetDisplayName([MarshalAs(UnmanagedType.LPWStr)] string name, ref Guid ctx);
  [PreserveSig] int GetIconPath([MarshalAs(UnmanagedType.LPWStr)] out string path);
  [PreserveSig] int SetIconPath([MarshalAs(UnmanagedType.LPWStr)] string path, ref Guid ctx);
  [PreserveSig] int GetGroupingParam(out Guid g);
  [PreserveSig] int SetGroupingParam(ref Guid g, ref Guid ctx);
  [PreserveSig] int RegisterAudioSessionNotification(IntPtr p);
  [PreserveSig] int UnregisterAudioSessionNotification(IntPtr p);
  [PreserveSig] int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
  [PreserveSig] int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
  [PreserveSig] int GetProcessId(out uint pid);
  [PreserveSig] int IsSystemSoundsSession();
  [PreserveSig] int SetDuckingPreference([MarshalAs(UnmanagedType.Bool)] bool optOut);
}
[ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface ISimpleAudioVolume {
  [PreserveSig] int SetMasterVolume(float level, ref Guid ctx);
  [PreserveSig] int GetMasterVolume(out float level);
  [PreserveSig] int SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, ref Guid ctx);
  [PreserveSig] int GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
}

public static class Mixer {
  static void Check(int hr, string what) { if (hr < 0) throw new InvalidOperationException(what + " failed (0x" + hr.ToString("X8") + ")"); }

  static List<IAudioSessionControl2> Sessions() {
    var found = new List<IAudioSessionControl2>();
    var en = (IMMDeviceEnumerator)(new MMDeviceEnumeratorCom());
    IMMDeviceCollection devs;
    Check(en.EnumAudioEndpoints(0, 1, out devs), "Listing the playback devices");
    int n; Check(devs.GetCount(out n), "Counting the playback devices");
    Guid iid = new Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");
    for (int i = 0; i < n; i++) {
      IMMDevice d; if (devs.Item(i, out d) < 0) continue;
      object o; if (d.Activate(ref iid, 23, IntPtr.Zero, out o) < 0) continue;
      var mgr = (IAudioSessionManager2)o;
      IAudioSessionEnumerator se; if (mgr.GetSessionEnumerator(out se) < 0) continue;
      int c; if (se.GetCount(out c) < 0) continue;
      for (int j = 0; j < c; j++) {
        IAudioSessionControl2 s; if (se.GetSession(j, out s) < 0) continue;
        found.Add(s);
      }
    }
    return found;
  }

  static string InstanceId(IAudioSessionControl2 s) { string id; if (s.GetSessionInstanceIdentifier(out id) < 0 || id == null) return ""; return id; }

  public static List<MixRow> List() {
    var rows = new List<MixRow>();
    var seen = new HashSet<string>();
    foreach (var s in Sessions()) {
      int state; if (s.GetState(out state) < 0) continue;
      if (state == 2) continue;
      string id = InstanceId(s);
      if (id == "" || !seen.Add(id)) continue;
      var v = (ISimpleAudioVolume)s;
      float vol; bool mute;
      if (v.GetMasterVolume(out vol) < 0) continue;
      if (v.GetMute(out mute) < 0) continue;
      var r = new MixRow();
      r.Id = id; r.Volume = vol; r.Muted = mute; r.State = state == 1 ? 1 : 0;
      r.System = s.IsSystemSoundsSession() == 0;
      uint pid = 0; s.GetProcessId(out pid); r.Pid = (int)pid;
      r.Exe = ""; r.Name = "";
      if (!r.System && pid != 0) {
        try { var p = Process.GetProcessById((int)pid); r.Exe = p.ProcessName.ToLowerInvariant() + ".exe"; r.Name = p.ProcessName; } catch (Exception) { }
      }
      string dn; if (s.GetDisplayName(out dn) >= 0 && !String.IsNullOrEmpty(dn) && dn[0] != '@' && r.Name == "") r.Name = dn;
      rows.Add(r);
    }
    return rows;
  }

  public static int Set(string id, double volume, int mute) {
    foreach (var s in Sessions()) {
      if (InstanceId(s) != id) continue;
      int state; if (s.GetState(out state) < 0 || state == 2) return 0;
      if (s.IsSystemSoundsSession() == 0) throw new InvalidOperationException("Windows system sounds are never changed.");
      var v = (ISimpleAudioVolume)s;
      Guid ctx = Guid.Empty;
      if (volume >= 0) Check(v.SetMasterVolume((float)volume, ref ctx), "Setting the volume");
      if (mute >= 0) Check(v.SetMute(mute == 1, ref ctx), "Setting the mute");
      return 1;
    }
    return 0;
  }
}
`

function script(op: 'list' | 'set', arg: object | null): string {
  const b64 = Buffer.from(JSON.stringify(arg ?? {}), 'utf8').toString('base64')
  const common = `$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @'
${CSHARP}
'@
$arg = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}')) | ConvertFrom-Json
`
  if (op === 'list') {
    return (
      common +
      `$rows = [Mixer]::List() | ForEach-Object { [pscustomobject]@{ id=$_.Id; pid=$_.Pid; exe=$_.Exe; name=$_.Name; volume=$_.Volume; muted=$_.Muted; state=$_.State; system=$_.System } }
$parts = @($rows | ForEach-Object { $_ | ConvertTo-Json -Compress })
Write-Output ('[' + ($parts -join ',') + ']')
`
    )
  }
  return (
    common +
    `$vol = -1.0; if ($null -ne $arg.volume) { $vol = [double]$arg.volume }
$mute = -1; if ($null -ne $arg.muted) { if ($arg.muted) { $mute = 1 } else { $mute = 0 } }
$r = [Mixer]::Set([string]$arg.id, $vol, $mute)
Write-Output ('{"found":' + $(if ($r -eq 1) { 'true' } else { 'false' }) + '}')
`
  )
}

function encoded(ps: string): string[] {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(ps, 'utf16le').toString('base64')]
}

export class PowerShellMixerBackend implements MixerBackend {
  constructor(private readonly timeoutMs = 25000) {}

  async check(): Promise<void> {
    if (process.platform !== 'win32') throw new Error('App volumes are only available on Windows.')
    await this.list()
  }

  async list(): Promise<MixerSession[]> {
    const out = await this.run(script('list', null))
    let raw: unknown
    try {
      raw = JSON.parse(out.trim() === '' ? '[]' : out.trim())
    } catch (err) {
      throw new Error(`Windows answered, but not in a form the mixer understands (${(err as Error).message}).`, { cause: err })
    }
    if (!Array.isArray(raw)) throw new Error('Windows answered, but not with a list of apps.')
    const sessions: MixerSession[] = []
    for (const r of raw as Record<string, unknown>[]) {
      if (typeof r['id'] !== 'string' || typeof r['volume'] !== 'number' || typeof r['muted'] !== 'boolean') continue
      sessions.push({
        id: r['id'],
        pid: typeof r['pid'] === 'number' ? r['pid'] : 0,
        exe: typeof r['exe'] === 'string' ? r['exe'].toLowerCase() : '',
        name: typeof r['name'] === 'string' ? r['name'] : '',
        volume: Math.min(1, Math.max(0, r['volume'])),
        muted: r['muted'],
        state: r['state'] === 1 ? 1 : 0,
        system: r['system'] === true
      })
    }
    return sessions
  }

  async set(id: string, req: MixerSetRequest): Promise<boolean> {
    if (req.volume !== undefined && !(req.volume >= 0 && req.volume <= 1)) throw new Error('A volume must be between 0 and 1.')
    const out = await this.run(script('set', { id, volume: req.volume ?? null, muted: req.muted ?? null }))
    const m = /"found"\s*:\s*(true|false)/.exec(out)
    if (!m) throw new Error(`Windows did not confirm the change (${out.trim().slice(0, 120) || 'no answer'}).`)
    return m[1] === 'true'
  }

  private async run(ps: string): Promise<string> {
    try {
      const { stdout } = await runFile('powershell.exe', encoded(ps), this.timeoutMs)
      return stdout
    } catch (err) {
      // The ExecError message carries the exit code and what PowerShell wrote to stderr.
      throw new Error(`Could not read or change app volumes: ${(err as Error).message.split('[').pop()?.replace(/\]$/, '') ?? (err as Error).message}`, { cause: err })
    }
  }
}

// ---- a file-backed fake: the safe-mode probe drives the real app against it --------------------

interface FakeFile {
  sessions: MixerSession[]
  /** Set to a sentence to make `check` fail (the "not supported on this PC" screen). */
  unsupported?: string
  /** Every set call, in order. */
  log?: { id: string; volume?: number; muted?: boolean }[]
}

/** GCC_MIXER_FAKE=<file>: sessions and their volumes live in that JSON file; the probe edits it mid-run. */
export class FileMixerBackend implements MixerBackend {
  constructor(private readonly file: string) {}

  private read(): FakeFile {
    return JSON.parse(fs.readFileSync(this.file, 'utf8')) as FakeFile
  }

  async check(): Promise<void> {
    const f = this.read()
    if (f.unsupported) throw new Error(f.unsupported)
  }

  async list(): Promise<MixerSession[]> {
    const f = this.read()
    if (f.unsupported) throw new Error(f.unsupported)
    return f.sessions
  }

  async set(id: string, req: MixerSetRequest): Promise<boolean> {
    const f = this.read()
    const s = f.sessions.find((x) => x.id === id)
    if (!s) return false
    if (req.volume !== undefined) s.volume = req.volume
    if (req.muted !== undefined) s.muted = req.muted
    f.log = [...(f.log ?? []), { id, ...(req.volume !== undefined ? { volume: req.volume } : {}), ...(req.muted !== undefined ? { muted: req.muted } : {}) }]
    fs.writeFileSync(this.file, JSON.stringify(f, null, 2))
    return true
  }
}
