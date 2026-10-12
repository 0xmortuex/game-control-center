# Game Control Center

A Windows 11 desktop app for one gaming PC. It brings five things together in one place:

1. **Bypass control.** Start and stop Zapret `winws` profiles (your Roblox preset, Discord, or your own). It can start a profile on its own when a game launches, and it shows live status and the winws log.
2. **Game boost.** Close or freeze chosen apps, raise the game's priority and switch the power plan while you play. Everything is put back when the game exits. You always see a preview first.
3. **Network panel.** Live ping, jitter and packet loss to 1.1.1.1, 8.8.8.8, Discord, Roblox or your own targets. It shows the DNS servers per adapter, switches DNS with one click (Cloudflare, Google, Quad9, ISP default), and can restore the original DNS.
4. **In-game overlay.** A small click-through window that stays on top: FPS (when PresentMon is installed), ping, CPU/GPU load and temperatures, and a clock. Toggle it with a hotkey.
5. **Gamma light.** Brightens dark games with presets or your own curve, toggled by a hotkey or applied per game. Your original screen gamma always comes back.

The app name is one constant, `APP_NAME` in `src/shared/app.ts`.

![Dashboard](docs/screenshots/dashboard.png)

| | |
|---|---|
| ![Games](docs/screenshots/games.png) | ![Bypass](docs/screenshots/bypass.png) |
| ![Boost preview](docs/screenshots/boost-preview.png) | ![Network](docs/screenshots/network.png) |
| ![Gamma](docs/screenshots/gamma.png) | ![Overlay settings](docs/screenshots/overlay-settings.png) |
| ![Settings](docs/screenshots/settings.png) | ![Light theme](docs/screenshots/dashboard-light.png) |

The overlay window itself: ![Overlay](docs/screenshots/overlay-window.png)

The screenshots were taken in **safe mode** (see below), so no admin helper is connected and nothing on the PC was changed. The data in them is real, read from this PC: the running Roblox, the winws that the "Zapret Roblox Bypass" task had already started, ping times, and CPU/GPU load.

## Commands

| Command | What it does |
|---|---|
| `pnpm install` | Installs dependencies. If `node_modules\electron\dist\electron.exe` is missing afterwards, run `node node_modules/electron/install.js`. |
| `pnpm dev` | Starts the app with hot reload. |
| `pnpm build` | Builds the bundles, then the NSIS installer into `dist\`. |
| `pnpm build:app` | Builds the bundles only (into `out\`). |
| `pnpm test` | Runs the unit tests (Vitest). |
| `pnpm lint` | Runs ESLint with zero warnings allowed. |
| `pnpm typecheck` | Runs strict TypeScript on the main, preload and renderer code. |
| `pnpm contrast` | Checks that the theme colours meet a 4.5:1 contrast ratio. |
| `pnpm screenshots` | Builds the app, then retakes `docs/screenshots` in safe mode. |
| `pnpm smoke:helper` | Starts the real helper process unelevated, plays the app side of the pipe, and tests the token handshake, the allow-list and the exit on `bye`. |
| `node scripts/paste-probe.mjs` | Runs the built app in safe mode and checks Ctrl+V, Ctrl+C, Ctrl+X, Ctrl+A, Ctrl+Z, Ctrl+Y, Shift+Insert and the right-click menu in a real window. It saves the clipboard first and restores it afterwards. Takes `--shots <dir>` and `--exe <path>`. |

To run either script against the installed or unpacked build, call it directly with `--exe`. For example:

```
node scripts/helper-smoke.mjs --exe "dist\win-unpacked\Game Control Center.exe"
```

`scripts/screenshots.mjs` also takes `--out <dir>`.

**Safe mode.** Set `GCC_SAFE_MODE=1` and every system change is replaced by a log line. That covers gamma, closing, suspending, priority, the power plan, the helper, DNS, global hotkeys and notifications. Reading still works normally. `GCC_DATA_DIR=<folder>` makes the app use another data folder.

## First-run setup (one admin prompt)

The app runs as you, **without** admin rights. Four things need admin rights:

- Starting `winws` (its WinDivert driver needs admin)
- Switching the power plan
- Raising a game's priority
- Changing DNS

A small **admin helper** does those four things. You create it once:

1. Open **Settings > Admin helper > Set up admin helper**.
2. Windows shows **one UAC prompt**. Accept it.
3. Behind the scenes, the app starts PowerShell. That PowerShell runs `Start-Process powershell.exe -Verb RunAs -Wait` with an encoded command. The elevated PowerShell writes the task XML to `%SystemRoot%\Temp`, runs

   ```
   schtasks.exe /create /tn "Game Control Center Helper" /xml <that file> /f
   ```

   and then deletes the XML file.

The task is set to "run with highest privileges" for your user. It has **no trigger**, so it never starts by itself, and no time limit. Run the setup again if you change the Zapret folder or update Zapret. **Settings > Remove** deletes the task, again with one prompt.

You can check it at any time with `schtasks /query /tn "Game Control Center Helper" /v`.

The command builder is in `src/main/helper/setup.ts` and its unit tests are in `tests/helper.test.ts`. The setup is only ever run from that button. It was **not** run while this app was being built.

**Install location.** The installer is per-machine (Program Files), so it shows its own admin prompt when it installs. This matters: the elevated task points at the app exe, and that exe should sit where normal programs cannot replace it. If you set up the helper from a development checkout (`pnpm dev`), the task points at `node_modules\electron\dist\electron.exe` in this folder instead. That is fine for testing, but run the setup again from the installed app afterwards.

## How the admin helper works

The app and the helper are the same exe. Started with `--admin-helper` (only the scheduled task does that), it becomes the helper.

1. When the app needs admin rights, it first **creates** the named pipe `\.\pipe\game-control-center-<random>` itself. The app runs as you, and a pipe made by an elevated process could not be opened by it (that was the old "connect EPERM" error), so the app owns the pipe and the elevated helper is the client.
2. The app writes `helper-session.json` to the data folder. The file holds the random pipe name and a random 256-bit token. Then the app runs `schtasks /run /tn "Game Control Center Helper"`.
3. The helper reads that file once, deletes it, and refuses files older than 60 seconds. It connects to the pipe (retrying for up to 15 seconds) and sends the token as its first message.
4. The app compares the token in constant time. A wrong token, or any other first message, drops that connection and the app keeps waiting. The first connection with the right token is the helper: the app answers `auth-ok`, **stops listening on the pipe at once**, and drops anything else. Exactly one helper is ever accepted per session.
5. The two sides exchange newline-delimited JSON messages, at most 64 KB per line. The app sends requests; the helper answers and sends events.
6. When the app quits it sends `bye` and the helper stops anything it started and exits. If the app disappears without saying so (a crash), the dropped connection does the same. If the helper cannot reach the pipe within 15 seconds it logs why and exits; if no helper connects within 20 seconds the app shows what happened and where the log is.

**Helper log.** Both sides append to `%APPDATA%\game-control-center\helper.log` (64 KB, rotated once to `helper.log.1`): the helper's start and arguments, every pipe connect attempt with its error code, the command names it ran, and why it exited. It never contains the token. **Settings > Admin helper > Open helper log** opens it.

**What the helper can do.** It accepts only the commands below. Each one is a strict zod schema, so unknown commands and unknown fields are rejected:

| Command | What it does |
|---|---|
| `winws.start { args }` | Runs `<Zapret>\binaries\windows-x86_64\winws.exe`, and only if all of these hold: (a) the SHA-256 of `winws.exe` matches the hash recorded at setup; (b) every argument is on the winws option allow-list; (c) every file argument (hostlists, ipsets, fake payloads) resolves inside the Zapret folder; (d) no other `winws.exe` is running. |
| `winws.stop` | Stops **only** the winws this helper started, by its PID. |
| `winws.status` | Reports the winws it started. |
| `power.setActive { guid }` | Runs `powercfg /setactive <GUID>`. The GUID format is checked. |
| `process.setPriority { pid, level }` | Sets the priority to idle, below normal, normal, above normal or high. Realtime is not allowed, and neither are PIDs 0 to 4. |
| `dns.set { interfaceIndex, servers }` / `dns.reset { interfaceIndex }` | Runs `Set-DnsClientServerAddress`, built only from a number and validated IPv4 addresses. |
| `fps.start { pid }` / `fps.stop` | Runs PresentMon 2.x, but only from `Program Files\PresentMon` or `Program Files\Intel\PresentMon`. |
| `hello` | Reports whether it is elevated and whether PresentMon was found. |

**What it cannot do.** It cannot:

- run any other program or a shell command;
- stop processes by name, or stop any process it did not start;
- read or write files other than its session file;
- register tasks, services or drivers;
- change gamma.

**Known limits:**

- Any program running as you could read the session file in the short window before the helper deletes it, and so learn the pipe name and the token. It could connect to the app's pipe first and pose as the helper. The app would then talk to that program instead of the real helper, and the program could only feed the app fake status and results (the real helper would find the pipe closed and exit). It **cannot** drive the elevated helper: the app is the only server, the helper never listens, and the helper only ever connects to the pipe the app created before it wrote the session file. This is strictly better than the earlier design, where a same-user program that learned the token could send the elevated helper its commands.
- The helper trusts the app that owns the pipe. The pipe name is random and only exists while the app has it open, so another program cannot take that name over.
- `C:\zapret-v72.10` is a folder that normal programs can write to. That is why the helper checks the hash of `winws.exe` before every start. Your existing "Zapret Roblox Bypass" task runs files from that folder elevated **without** such a check.

## Features in detail

### Bypass

- The **Roblox** profile is your preset from `roblox.bat`. **Discord** is the known-working TCP/443 desync on Superonline. **New** creates a custom profile. **Load arguments from .bat** reads any `.bat` in the Zapret folder; it parses `^` line continuations, quotes and `%CD%`.
- If a `winws.exe` is already running and the app did not start it (for example, your scheduled task started it), the app shows "Running outside the app" with its PID. It does **not** start a second one and does **not** stop that one.
- On the Games page, a game can start a profile when its exe starts. The app checks every 2 seconds. That profile stops again when the game exits.
- The log shows winws stdout and stderr together with the app's own events.
- If you quit the app, the bypass it started stops too, because the helper exits with the app.

### Game boost

- Per game, you choose:
  - apps to **close** (asked politely first, then forced after 5 seconds)
  - apps to **suspend** (frozen with `NtSuspendProcess`)
  - **High** priority for the game
  - a **power plan** (Keep, High performance or Ultimate Performance)
  - whether closed apps start again afterwards
- Only exe names are stored. PIDs are looked up again at the moment the boost runs, and every action works by PID.
- Some processes are never touched, whatever the list says: Windows core processes, `explorer.exe`, `dwm.exe`, `winws.exe`, the app itself and the game itself.
- **The preview** shows the exact apps and PIDs, the priority change, and the power plan change from your current plan to the new one, plus warnings. For example, your current plan "Bitsum Highest Performance" already looks like a performance plan, and the preview says so.
- When a game starts, the app shows a notification and waits for you. It only skips that step if you turn on "Apply without asking", and that option only unlocks after you have seen a preview.
- When the game exits, suspended apps are resumed, the priority and power plan go back, and closed apps start again. Every step is attempted, and failures are shown, not hidden.
- What was changed is saved to `boost-session.json` after every step. If the app crashes, the next start puts it all back.

### Network

- Ping uses Windows' `ping.exe` and works in any Windows language. It runs once per second, **only** while the Network page, the dashboard or the overlay is open.
- Jitter is the mean absolute difference between consecutive samples. Loss is shown in percent, and lost samples appear as red ticks in the graph.
- DNS is read per adapter, including whether it was set by hand or comes automatically from DHCP.
- Before the app changes DNS for the first time, it saves a snapshot to `dns-snapshot.json`. **Restore original DNS** puts every adapter back exactly as it was: servers set by hand come back as they were, and automatic adapters go back to automatic.

### Overlay

- The overlay is a transparent window that is not focusable, stays always on top and lets clicks through. It **never takes focus** from the game. Toggle it with **Ctrl+Shift+O** (you can change it), or show it automatically per game.
- You can set its corner, opacity and which values it shows.
- Exclusive-fullscreen games hide every overlay window. Use borderless or windowed fullscreen.

### Gamma light

- Gamma light uses `GetDeviceGammaRamp` and `SetDeviceGammaRamp` from `gdi32` through koffi, a prebuilt FFI module. It works on the primary display and needs no admin rights, so it runs in the app instead of the helper.
- Presets: Off, Light, Strong, and Custom (gamma, brightness and contrast sliders with a live curve). The hotkey is **Ctrl+Shift+G**, and games can apply a preset automatically.
- Windows refuses ramps that stray too far from the normal curve. The app keeps every curve inside that safe band, so the screen can never go blank. The graph shows the clamped curve.
- **It is always restored.** Before the first change, the current ramp is saved to `gamma-restore.json`. It is written back:
  - on Off
  - on quit
  - from the crash handler
  - on the next start, if the app died without restoring
- If Windows or the driver rejects a ramp (HDR or some drivers do), you see the error. The app never guesses.

## Limits and honesty notes

- **FPS.** The only FPS source is [PresentMon](https://github.com/GameTechDev/PresentMon) 2.x. It reads Windows' own ETW frame events. It needs admin rights, so it runs through the helper, and it must be installed under `Program Files\PresentMon` or `Program Files\Intel\PresentMon`. Without it, the overlay shows "FPS n/a". This PC has no PresentMon installed, so the FPS path has only been tested with unit tests on recorded CSV lines, never against a live game.
- **Anti-cheat.** Nothing is injected into any game. There are no hooks and no DLLs, and the app does not read or write game memory. The overlay is a separate window on the desktop. The only things the app does to a game process are look up its PID and, when the boost is on, change its priority class.
- **Temperatures.** Windows does not give normal apps the CPU temperature. The app reads it from LibreHardwareMonitor's WMI namespace when LibreHardwareMonitor is running, and shows "n/a" otherwise. GPU load and temperature come from `nvidia-smi` (NVIDIA only). CPU load comes from systeminformation.
- **One display.** Gamma changes the primary display only.
- **Hotkeys.** If another app already uses a hotkey, the app shows that instead of failing silently.

## Data

Everything is stored in `%APPDATA%\game-control-center\`:

| File | What it holds |
|---|---|
| `data.json` | Settings, bypass profiles and games. It is validated with zod. If it cannot be read, the app asks whether to quit or to keep a copy and start fresh. It never overwrites the file silently. |
| `gamma-restore.json`, `boost-session.json`, `dns-snapshot.json` | Restore records. They exist only while something is changed. |
| `helper.log`, `helper.log.1` | What the helper and the app's helper connection did, with error codes. The helper has no window, so this is where its failures go. |
| `electron\` | Chromium caches. |

## Code map

| Path | What is there |
|---|---|
| `src/shared` | The app name, zod schemas, shared types, the IPC contract and the gamma curve math. |
| `src/main` | The app's main process: `controller.ts` (what happens when games start and exit), the managers (bypass, helper connection, ping), `ipc.ts` (allow-list, trusted-sender check, argument validation), windows, tray and hotkeys. |
| `src/helper` | The elevated helper: its argument parsing and command handlers. |
| `src/preload` | The sandboxed preload. It exposes `window.gcc.invoke/on` for the allowed channels only. |
| `src/renderer` | The React UI and the overlay page. |
| `tests` | Unit tests. `boost-real-dummies.test.ts` runs the real close, suspend, resume and priority code, but only on dummy `ping.exe`/`node` processes that the test starts and kills by PID. |

Electron security settings: `contextIsolation` on, `nodeIntegration` off, `sandbox` on. The pages have a strict CSP. Every permission request is denied. Navigation and new windows are blocked. IPC is accepted only from the app's own page, on allow-listed channels, with each argument checked against a schema.

**Why React?** It is the most widely used choice with Electron and TypeScript, and lucide has first-class React icons. The UI is plain CSS with design tokens; no CSS framework.
