# Game Control Center

A Windows 11 desktop app for one gaming PC. It brings six things together in one place, plus a library of ready-made suggestions for each game and two more pages (Audio, which is the microphone and the soundboard together, and Tools; described under [Features in detail](#features-in-detail)):

1. **Bypass control.** Start and stop Zapret `winws` profiles (your Roblox preset, Discord, or your own). It can start a profile on its own when a game launches, and it shows live status and the winws log.
2. **Game boost.** Close or freeze chosen apps, raise the game's priority and switch the power plan while you play. Everything is put back when the game exits. You always see a preview first.
3. **Network panel.** Live ping, jitter and packet loss to 1.1.1.1, 8.8.8.8, Discord, Roblox or your own targets. It shows the DNS servers per adapter, switches DNS with one click (Cloudflare, Google, Quad9, ISP default), and can restore the original DNS. A quality monitor (min/avg/max, p95, jitter, loss and a plain verdict), a DNS benchmark and a read-only network doctor sit next to it (see [Network](#network)).
4. **In-game overlay.** A small click-through window that stays on top: FPS with 1% and 0.1% lows (PresentMon is shipped with the app), ping, CPU/GPU load and temperatures, and a clock. Toggle it with a hotkey.
5. **Gamma light.** Brightens dark games with presets or your own curve, toggled by a hotkey or applied per game. Your original screen gamma always comes back.
6. **Crosshair.** Design a crosshair, keep a library of them, give each game its own, and see the in-game commands for Counter-Strike 2 or import a VALORANT code. It is a separate click-through window; nothing is injected.

On top of those, the **Library** has a ready-made entry for 245 games and launchers: what the Control Center can do for each, what players of it usually need, and where that comes from (see [Game library](#game-library)).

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

## Three apps in this repository

This repository holds three separate Windows apps side by side. Each one is built and tested on its own; they do not share code.

| App | Folder | What it is |
|---|---|---|
| **Game Control Center** | repository root (`src/`, `tests/`, `scripts/`, `resources/`) | The app this README describes. Electron + React + TypeScript. |
| **Nexus** | [`nexus/`](nexus/README.md) | Process optimizer: per-process rules, ProBalance, watchdogs, power plan automation, Game Mode, tweaks with undo and the Sentinel security module. C#/.NET 8 (`nexus/Nexus.sln`). |
| **DriveKit** | [`drivekit/`](drivekit/README.md) | Disk toolkit: data recovery, file repair, backup, partitions, cloning, rescue media, PC transfer and NAS/RAID. Electron + TypeScript. |

- Every command in the rest of this README is run at the repository root and only concerns Game Control Center.
- **Nexus:** `cd nexus`, then `dotnet build Nexus.sln -c Release` and `dotnet test Nexus.sln -c Release` (.NET 8 SDK, see `nexus/global.json`).
- **DriveKit** is its own pnpm project with its own lockfile, not a workspace package of the root: `cd drivekit`, then `pnpm install --ignore-workspace`, `pnpm typecheck` and `pnpm test`. Without `--ignore-workspace`, pnpm installs the root project instead and DriveKit gets no `node_modules`.
- Nexus and DriveKit were imported with their full history (`git subtree add`, no squash) from `0xmortuex/Nexus` and `0xmortuex/drivekit`. Their GitHub workflows (`nexus/.github/workflows`, `drivekit/.github/workflows`) do not run from a subfolder.

## Commands

| Command | What it does |
|---|---|
| `pnpm install` | Installs dependencies. If `node_modules\electron\dist\electron.exe` is missing afterwards, run `node node_modules/electron/install.js`. |
| `pnpm dev` | Starts the app with hot reload. |
| `pnpm build` | Stages `micboost-engine.exe` into `engine-bundle\` (`scripts/stage-engine.mjs`: it is read from `%USERPROFILE%\mic-boost\dist` or `MICBOOST_ENGINE`, and the build stops if the file is missing or is not the tested build), builds the bundles, then the NSIS installer into `dist\`. |
| `pnpm build:app` | Builds the bundles only (into `out\`). |
| `pnpm test` | Runs the unit tests (Vitest). |
| `pnpm lint` | Runs ESLint with zero warnings allowed. |
| `pnpm lint:floating` | A slower, type-aware ESLint pass over the main process that fails on a promise nobody waits for or catches (a failure there would be silent). `void` marks one that is deliberately not awaited. |
| `pnpm e2e` | Walks **every page and tab in Simple and in Advanced mode** in one safe-mode dev run (throwaway data folder, fake mic engine, the tools/zapret/library/netq/doctor fixtures; page events over the DevTools protocol only, no OS-level input). Per view it checks the heading, no console error or unhandled rejection, no red error toast, the sidebar highlight, that Ctrl+K reaches the page, that Tab moves focus and Escape leaves nothing open, and that nothing scrolls sideways at 980x640, 1280x720 and 1920x1080. It also opens each side-effect-free dialog (quick find, notifications, tour, Add game) and checks Escape closes it and focus comes back, and runs a leak check (live intervals and window/document listeners must not grow over repeated visits to every page). Prints a table; exits non-zero on any failure. Takes several minutes. Does not build the app; ends what it started one PID at a time. |
| `pnpm test:coverage` | No coverage provider is installed (and none is added), so this lists the modules of `src/main` and `src/shared` that no test imports, directly or through another module, and those reached only indirectly. `--strict` exits non-zero when one has no test at all. |
| `pnpm typecheck` | Runs strict TypeScript on the main, preload and renderer code. |
| `pnpm contrast` | Checks that the theme colours meet a 4.5:1 contrast ratio, including the Library's cards, badges and links. |
| `pnpm presets:index` | Validates `resources/game-presets/*.json` and rewrites `index.json`. `pnpm presets:check` only checks. |
| `node scripts/audio-probe.mjs` | Drives the Audio page in a safe-mode dev run on the fake microphone engine and fixture sound files: the strip on every tab, Test my mic, a preset per game, favourites, a folder import, category order and colour, a route, the Routing tab, a refused duplicate hotkey, and `docs/screenshots/audio-*.png`. **It plays no sound.** Ends what it started one PID at a time after reading each PID's live command line again. Does not build the app. |
| `node scripts/sounds-probe.mjs` | Drives the soundboard (Audio page) in a safe-mode dev run against fixture sound files and a **fake** Soundpad pipe, asserts the controls and saves `docs/screenshots/sounds-*.png`. It plays only digital silence, keeps the cable output off, and closes what it started by PID. Does not build the app. |
| `node scripts/sessions-probe.mjs` | Drives the Sessions page and the Dashboard's quick-action strip in a safe-mode dev run: stand-in "games" (copies of node.exe with names no real program has) start and stop, two at once, an export to a throwaway CSV, the clear confirmation, the Settings hotkey refusals, and a **crash** (the app is killed by PID while a game runs, then started again: the session must come back as "Recovered at next start"). Takes about two minutes because it waits for one heartbeat. Saves `docs/screenshots/sessions-*.png`, never opens the Audio page's microphone tab or clicks its action, and closes what it started by PID. Does not build the app. |
| `node scripts/blackbox-probe.mjs` | Drives the PC Black Box in a safe-mode dev run with a throwaway data folder **and** `PCBB_DIR` on a throwaway folder (the real `%LOCALAPPDATA%\PCBlackBox` is stat-ed before and after and must be unchanged): a stand-in game starts and stops, the lines in the folder are checked against `sessions.json` and `journal.json`, the Timeline links and filters, the switch, the retention choice, the Doctor row and the clear confirmation. Saves `docs/screenshots/blackbox-*.png`; ends what it started by PID after verifying its live path. Does not build the app. |
| `node scripts/export-pcbb.mjs [outDir]` | Emits the Black Box library for another app (Vex): `pcbb.cjs` (zod bundled, no dependencies), `pcbb.d.ts` and the library README. Reads `src/shared/pcbb` only. |
| `pnpm library:shots` | Takes `docs/screenshots/library-*.png` from a dev run in safe mode against a fixture Steam library (does not build the app). |
| `node scripts/tools-probe.mjs` | Drives the Tools page in a dev run in safe mode against a throwaway fixture tree, checks what it does (counts in the confirmation, only ticked files removed, cookies untouched, drill-down, Recycle Bin action, protected processes disabled) and takes `docs/screenshots/tools-*.png`. Does not build the app. |
| `node scripts/doctor-probe.mjs` | Drives the Doctor page in a safe-mode dev run on a throwaway data folder: checks the rows, writes a backup, previews and cancels a restore, stages one, refuses a newer and an edited backup, writes the diagnostics report and checks it has no user name, profile path or token, then starts the app a second time to prove the staged restore is applied (with `.bak`) at the next start. Takes `docs/screenshots/doctor-*.png`. The checks read this PC; nothing is changed. Does not build the app. |
| `node scripts/netq-probe.mjs` | Drives the Network page's Quality monitor, DNS benchmark and Doctor against the **built** app (`pnpm build:app` first) in safe mode, with only loopback fakes (a TCP "game server", fake DNS servers with set delays, a fake HTTP endpoint), asserts the results and the timers, and takes `docs/screenshots/netq-*.png`. Does not build the app; closes what it started by PID. |
| `node scripts/isp-probe.mjs` | Drives the Network page's **ISP report** tab against the **built** app (`pnpm build:app` first) in safe mode: a seeded evidence file, **canned tracert/pathping output from the netq fixture (no real traceroute runs)**, loopback fakes for the live monitor. Asserts the chart, the quick and long route checks, Cancel, the written report (typed fields in, user name / computer name / paths / game names out), retention and Clear, and takes `docs/screenshots/isp-*.png`. It waits about a minute and a half for the monitor to close a real minute. Does not build the app; closes what it started by PID. |
| `node scripts/a11y-audit.mjs` | Drives every page (and every tab of it) in a safe-mode dev run in both themes at five window sizes and lists controls without a name, low text contrast, targets under 24 px, text cut off without a tooltip, things sticking out of their card or the window, focus-ring and tab-order problems, and dialog focus handling. Use `--quick` for one size, `--only Games,Tools` for some pages, `--attach <port>` for an app you started yourself. Prints a summary and writes the full list as JSON (`--out`). Does not build the app. |
| `node scripts/friendly-probe.mjs` | Drives Simple/Advanced mode, More tools, the Ready check, the Set up card, the quick find (Ctrl+K) and a glossary term in a safe-mode dev run: first on a **new** throwaway data folder, then on an **existing** one (the demo data, which must stay Advanced with no Set up card). Takes `docs/screenshots/friendly-*.png` and stops only the processes below the PID it started, each re-read before it is stopped. Does not build the app. |
| `node scripts/voice-probe.mjs` | Drives Settings > Voice commands in a safe-mode dev run with the pretend recogniser (`GCC_VOICE_FAKE=1`; the microphone is never opened): off by default, the Listening mark, a confident phrase, a low-confidence refusal, a phrase while closed, wake mode, nothing heard on disk. Saves `docs/screenshots/voice-*.png`. Does not build the app; ends what it started by PID. |
| `node scripts/mic-screenshots.mjs` | Takes `docs/screenshots/microphone-*.png` in safe mode against a fake engine (no audio device is opened). |
| `pnpm bypass:shots` | Takes `docs/screenshots/bypass-*.png` and checks the Zapret-in-the-app flow in safe mode against a fixture Zapret folder. Does not build the app. |
| `pnpm screenshots` | Builds the app, then retakes `docs/screenshots` in safe mode. |
| `pnpm crosshair:shots` | Builds the bundles (`electron-vite build`, into `out\` only), then runs `scripts/crosshair-probe.mjs`: checks the crosshair window in a safe-mode run and takes `docs/screenshots/crosshair-*.png`. |
| `pnpm smoke:helper` | Starts the real helper process unelevated, plays the app side of the pipe, and tests the token handshake, the allow-list and the exit on `bye`. |
| `node scripts/paste-probe.mjs` | Runs the built app in safe mode and checks Ctrl+V, Ctrl+C, Ctrl+X, Ctrl+A, Ctrl+Z, Ctrl+Y, Shift+Insert and the right-click menu in a real window. It saves the clipboard first and restores it afterwards. Takes `--shots <dir>` and `--exe <path>`. |

To run either script against the installed or unpacked build, call it directly with `--exe`. For example:

```
node scripts/helper-smoke.mjs --exe "dist\win-unpacked\Game Control Center.exe"
```

`scripts/screenshots.mjs` also takes `--out <dir>`.

**Safe mode.** Set `GCC_SAFE_MODE=1` and every system change is replaced by a log line. That covers gamma, closing, suspending, priority, the power plan, the helper, DNS, global hotkeys and notifications. Reading still works normally. `GCC_DATA_DIR=<folder>` makes the app use another data folder. `GCC_LIBRARY_FIXTURE=<folder>` (only with safe mode) makes installed-game detection read a fixture folder instead of this PC.

## First-run setup (one admin prompt)

The app runs as you, **without** admin rights. These need admin rights:

- The bypass: starting `winws` (its WinDivert driver needs admin)
- FPS capture (PresentMon)
- Switching the power plan and raising a game's priority
- Changing DNS
- Power throttling (EcoQoS) and CPU sets for a game
- The disk scan (reading a drive's NTFS file table)

A small **admin helper** does those things. It does **not** need Zapret: without it the helper does everything except the bypass. You create it once:

1. Open **Settings > Admin helper > Set up admin helper**.
2. Windows shows **one UAC prompt**. Accept it.
3. Behind the scenes, the app starts PowerShell. That PowerShell runs `Start-Process powershell.exe -Verb RunAs -Wait` with an encoded command. The elevated PowerShell writes the task XML to `%SystemRoot%\Temp`, runs

   ```
   schtasks.exe /create /tn "Game Control Center Helper" /xml <that file> /f
   ```

   and then deletes the XML file.

The task is set to "run with highest privileges" for your user. It has **no trigger**, so it never starts by itself, and no time limit. If a `winws.exe` is in the Zapret folder, its SHA-256 is pinned in the task's arguments (only an elevated process can change a task, so a program running as you cannot swap the pin); with no Zapret the task carries no pin and the helper refuses to start winws. A Zapret import (Bypass page) re-registers the task with the new pin by itself, with one admin prompt. If you point Settings at your own Zapret folder instead, run the setup again after changing or updating it. **Settings > Remove** deletes the task, again with one prompt.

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
| `fps.start { pid }` / `fps.stop` | Runs the PresentMon 2.6.0 shipped with the app, never in place: the helper copies it into `Program Files\GameControlCenter-helper\presentmon` (owner Administrators, only SYSTEM and Administrators may write, nothing inherited), checks the copy's SHA-256 against the value pinned in the code and its Authenticode signature (Valid, signed by Intel Corporation), and runs only that copy. The program name it watches is read from the process list by the helper, not sent by the app. |
| `fps.test { pid }` | A bounded 5-second capture of one running program, for the **Test FPS capture** button. It uses its own trace session name (`GameControlCenterTest`), so the live capture keeps running, takes only a PID (the program name is read by the helper), and answers with counts: whether PresentMon started, its exit code, rows, bytes, the programs it saw presenting, frames for the game and the average. Same verified copy of PresentMon as `fps.start`. |
| `hello` | Reports whether it is elevated and where the shipped PresentMon.exe is. |
| `fps.start { pid }` / `fps.stop` | Runs PresentMon 2.x, but only from `Program Files\PresentMon` or `Program Files\Intel\PresentMon`. |
| `process.setThrottling { pid, controlMask, stateMask }` | Sets a process's power-throttling (EcoQoS) masks. PIDs 0 to 4 are refused; the masks are 0 to 7 and the state may only use bits the control mask sets. Used by the [advanced boost](#advanced-game-boost). |
| `process.setCpuSets { pid, ids }` | Sets a process's default CPU set (a soft preference, `SetProcessDefaultCpuSets`); an empty list clears it. |
| `power.setSetting { scheme, setting, value }` | Runs `powercfg /setacvalueindex` and then `/setactive` for one of three NAMED settings (`minProcessorState`, `usbSelectiveSuspend`, `pcieLinkState`). The setting is a name the helper maps to a fixed GUID, never a GUID from the app, and the value must be one that setting allows. |
| `hello` | Reports whether it is elevated and whether PresentMon was found. |
| `bypass.autostart.enable { profileId }` | Registers the one task "Game Control Center Bypass" (see [Zapret inside the app](#zapret-inside-the-app)). Only a stored profile id is accepted, and that profile's arguments must pass the same allow-list. |
| `bypass.autostart.disable` | Removes that one task by its fixed name. |

**What it cannot do.** It cannot:

- run any other program or a shell command;
- stop processes by name, or stop any process it did not start;
- read or write files other than its session file, `data.json` (read-only, for the stored bypass profiles) and one temporary task file (see below);
- register or delete any task, service or driver other than the one fixed "Game Control Center Bypass" task;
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

### Getting what a feature needs

When something a feature needs is missing, the page shows a card that offers to get it. Nothing is downloaded, opened or installed until you click, and all of it is off in safe mode.

| Missing | Where the card shows | What the button does |
| --- | --- | --- |
| Zapret (Bypass) | top of the Bypass page while nothing is imported; Doctor row "Zapret files" | Downloads `zapret-v72.13.zip` (7.96 MB) from the bol-van/zapret GitHub release, checks its SHA-256 (`c493e33a...e2e0c`, the digest GitHub publishes), unpacks only `binaries/windows-x86_64` with Windows' `tar.exe`, checks `winws.exe`, `WinDivert.dll`, `WinDivert64.sys` and `cygwin1.dll` against the release's `sha256sum.txt`, adds a starter `list.txt` (Discord domains, as the release has no hostlist) and hands the folder to the normal import below, where you see every file and hash and confirm. |
| VB-Audio Virtual Cable (Microphone, Audio routing, soundboard) | Microphone and Audio routing tabs; Doctor row "Virtual audio cable" | Downloads `VBCABLE_Driver_Pack46.zip` (1.29 MB) from VB-Audio's server, checks the SHA-256 pinned in the app (`bc44e897...6eb90`; VB-Audio publishes none), unpacks it, checks `VBCABLE_Setup_x64.exe` again right before it starts it with one admin prompt. You click **Install Driver** in VB-Audio's window, then restart Windows and press **Check again**. VB-CABLE is donationware by VB-Audio (Vincent Burel), vb-cable.com; the card links to its page and its donation page. |
| Ollama (AI explanations, storage chat) | where those features say Ollama is not running | Opens ollama.com/download/windows (the installer is about 1.95 GB). Not downloaded by the app. |
| English speech recogniser (voice commands) | the voice panel when Windows has none | Opens Windows Settings > Speech (`ms-settings:speech`). |

Every download is one fixed URL, size and SHA-256 written into the app (`src/shared/deps.ts`); it never follows a "latest" link, so a new upstream release needs an app update. Each attempt goes into a fresh folder under `%APPDATA%\game-control-center\downloads`; a wrong size or hash, a cancel or a failed unpack deletes it and says why (offline, proxy, HTTP error, size, hash). Antivirus programs often flag WinDivert and `winws.exe` as "HackTool" or "RiskWare"; when files vanish after unpacking the card says they were probably quarantined and how to restore them in Windows Security.

### Zapret inside the app

The **Zapret in the app** section at the bottom of the Bypass page makes the app self-contained, so a separate Zapret folder and your own scheduled tasks are no longer needed. It has four parts. The app downloads nothing on its own (see *Getting what a feature needs* below: only on your click, one pinned and verified release), and it never changes your original Zapret folder.

**1. Zapret files (own copy).** *Import Zapret from a folder* (type the folder, or Browse) first only **reads** the folder and shows every file that would be copied with its size, file version (when the file has one) and full SHA-256. You tick a confirmation and the app copies exactly those files into `%APPDATA%\game-control-center\zapret\binaries\windows-x86_64`:

- `winws.exe`, `WinDivert.dll`, `WinDivert64.sys` and `cygwin1.dll` are required; the import refuses when one is missing. Any other `.dll` or `.sys` beside them is taken only when a copied program or library names it (an import table is plain text inside the file). The tools winws does not need (`ip2net.exe`, `mdig.exe`, `killall.exe`, `.cmd` files) are listed as left out.
- The `*.txt` hostlists (such as `list.txt`) are copied next to winws, because a relative `--hostlist=list.txt` is read from that folder. This keeps every profile's arguments and the allow-list unchanged.
- The copy goes into a staging folder, is hashed again there, and is swapped in with one folder rename. If anything fails (a hash differs from what you confirmed, a copy fails, the disk is full) the staging folder is removed and the previous copy stays exactly as it was. Importing the same files again changes nothing. Updating means importing again from a newer folder; a hostlist you edited is kept, an unedited one is replaced by the new release's.
- After an import the app sets the **Zapret folder** setting to its own copy and records where the files came from, their hashes and the versions it could read (the Zapret version comes from the folder name, such as `zapret-v72.10`; WinDivert's from the DLL's file version) in its own file `bypass-extra.json`. **Verify files now** re-hashes the copy against that record.
- The admin helper only runs the `winws.exe` whose SHA-256 is pinned in its scheduled task. When the helper is set up, an import that changes the files ends with **one admin prompt** that re-registers the task with the hash you confirmed, so there is nothing to do afterwards. If you cancel that prompt the files stay copied and the import says the helper still pins the old file; **Set up admin helper** in Settings pins it later. Without the helper the import asks nothing; setting it up later pins the imported file (and refuses if `winws.exe` no longer matches the import record).
- `NOTICE.txt` is written next to the copy and shown under **Licences and notices**. Zapret is MIT. WinDivert is dual-licensed LGPL-3.0 or GPL-2.0 by its author; it is shipped as its own separate DLL and driver, unmodified, and the app does not link it. `cygwin1.dll` is the Cygwin runtime (LGPL). The notice is a summary of the projects' public statements, not legal advice.

![Import plan](docs/screenshots/bypass-import-plan.png)

![Imported](docs/screenshots/bypass-imported.png)

**2. Hostlists.** Pick a profile and one of the list files it uses (`list.txt`), then add or remove domains. Domains are lower-cased, validated (a real host name with a top-level domain; IP addresses are refused because they belong in an ipset), de-duplicated and written back with the comments, blank lines, line endings and any line the app does not understand left exactly as they were. *Add a site* takes a host or a full address you type or paste; *Paste from clipboard* adds many at once. The last 10 edits are kept in `bypass-extra.json` and **Undo last edit** restores the file as it was (it refuses if the file was changed outside the app since). winws reads its hostlist when it starts, so a change applies the next time the profile starts; **Restart bypass** does that for the profile the app is running. For the Roblox preset the page shows whether `roblox.com` and `rbxcdn.com` are in the list (directly or through a parent domain); it never adds hosts on its own. The editor only changes the app's own copy.

![Hostlist editor](docs/screenshots/bypass-hostlist.png)

**3. Start at sign-in.** Turning it on sends the admin helper `bypass.autostart.enable { profileId }`. The helper checks that id against the stored profiles, checks that profile's arguments against the allow-list, and registers one task, "Game Control Center Bypass": trigger at logon of the current user, highest run level, no time limit, action = this app's own exe with `--admin-helper --data-dir=... --zapret-dir=... --winws-sha256=... --start-bypass=<profile id>`. At sign-in that helper reads the stored profile, re-validates it, does **not** start a second winws if one is already running, starts winws (the same SHA-256 pin check applies), writes everything to `helper.log`, and stays alive as winws's owner. Turning it off sends `bypass.autostart.disable`, which removes that one task by its fixed name. The helper writes the task XML to `%SystemRoot%\Temp` for `schtasks /create /xml` and deletes it again.

Because the helper at sign-in owns that winws, the app shows it as "running outside the app" and its Stop button cannot stop it. Turn autostart off and sign out, or end the task in Task Scheduler.

![Start at sign-in](docs/screenshots/bypass-autostart.png)

**4. Other starters (read-only).** *Scan now* looks for scheduled tasks whose action runs `winws.exe` or a `.bat` in a folder named like zapret (or a `.bat` that itself starts winws), Startup-folder items and Run keys that mention zapret or winws, and running `winws.exe` processes with their parent and command line. It lists what it found with advice, and for scheduled tasks builds the exact `schtasks /delete /tn "<name>" /f` command; **Copy the removal commands** puts those on the clipboard for you to run in an administrator Command Prompt. The app **never** deletes or edits any of them. Names with characters a shell could act on get no command. GoodbyeDPI running at the same time is flagged, since it uses the same WinDivert driver.

![Other starters](docs/screenshots/bypass-other-starters.png)

The screenshots come from `node scripts/bypass-screenshots.mjs`: safe mode, a throwaway data folder, a fixture Zapret folder with made-up file contents, and fixture "tasks" in the shape of the real Zapret-Roblox task. They do not show this PC's tasks or files.

### Game library

The **Library** page has a ready-made entry for each of 245 games and launchers, plus 8 general "any game of this kind" entries (shooter, MMO, RPG, sandbox, MOBA, sports and racing, strategy, any game). An entry says what the Control Center can do for that game, what players of it usually need, and where that comes from. It does not apply anything by itself.

![Library](docs/screenshots/library-list-253.png)

Search matches the name, the genre, a program name or a Steam app id (a whole number, so `570` does not match every id that contains it). The genre chips cover every genre that occurs in the data, and games installed on this PC come first.

| | |
|---|---|
| ![Roblox](docs/screenshots/library-roblox-detail.png) | ![A game with an unverified program name](docs/screenshots/library-unverified-detail.png) |
| ![Turkey evidence](docs/screenshots/library-turkey-evidence.png) | ![Light theme](docs/screenshots/library-light-detail.png) |
| ![ARC Raiders](docs/screenshots/library-arc-raiders.png) | ![A shared program name](docs/screenshots/library-weak-name.png) |
| ![Installed, no preset yet](docs/screenshots/library-no-preset.png) | ![Basic profile](docs/screenshots/library-basic-profile.png) |

**What an entry holds.** The anti-cheat and which Control Center features its sources flag; whether the game is reported blocked or throttled in Turkey, with the evidence and its quality; a bypass profile when one is recommended; suggested apps to close or suspend with the reason for each; priority and power plan advice; a gamma suggestion; whether an overlay is fine; ping hosts; Windows settings advice with a button that opens the matching Windows Settings page; in-game tips with impact and risk; known issues; what players of the game usually need; and the sources with the date each was read.

**What it never does.** It never applies a boost, a bypass, gamma or a power plan without your click. In a game's detail view you tick what you want (nothing is ticked except, when the data recommends it and a built-in profile exists, the bypass profile) and press **Create profile**. That makes an ordinary profile on the Games page with the same powers any profile has; **Apply without asking** stays off for new profiles. The usual preview before a boost stays. The profile remembers its preset, and **Reset to preset** puts the preset's starting choices back.

**Confidence and data quality.** Every entry is rated *Medium* (121 entries) or *Low* (132); none is rated *High*. The research could not reach several official pages, so much of it rests on Steam's own data, community guides and general knowledge, and the entry says so. In the shipped data 197 of the 336 program names and 100 of the 156 ping hosts are verified from a source, and 102 of the 245 games have no verified program name for the game itself. Anti-cheat compatibility is written as "not documented", never "safe". Only Roblox is documented as blocked in Turkey; every other entry says "no evidence found", which is not the same as "works". Each detail view carries one line with the numbers for that entry ("Program names: 1 of 2 verified. Confidence: Medium."). The word "verified" is only used for a program name or host whose data flag says so; the date on an entry is shown as "Researched".

**Sources are labelled honestly.** A source whose address is only a site's front page (empty path or `/`) is shown as "Publisher site (home page, not read)"; a source from `api.steampowered.com`, `api.steamcmd.net` or `store.steampowered.com` is shown as "Steam data"; any other source shows its own title. The original title stays beside the label.

**Unverified program names.** A game whose program name is not verified shows **Unconfirmed program name**. The app never watches for a name it has not verified or you have not confirmed. To confirm it, open the game, then pick its program from the install folder (when the game was found on this PC) or from the running programs, and press Confirm. The confirmation is stored in `data.json` per preset. The same goes for a game the library does not know: attach a general entry and pick the game's program from the running programs. A program that is already used by another profile is refused.

**Shared or generic program names are never trusted on their own.** A program name is *weak* when it is on a short deny-list of generic launcher, anti-cheat and utility names (`game.exe`, `game_ra.exe`, `launcher.exe`, `start_protected_game.exe`, `EAAntiCheat.GameServiceLauncher.exe`, `HYP.exe`, `crashpad_handler.exe`, `UnityCrashHandler64.exe`, `CrashReportClient.exe`, `steam.exe`, `javaw.exe`) or is just a generic word plus `.exe` (`game`, `launcher`, `start`, `setup`, `install`, `bootstrap`, `client`, `updater`, `unins000`), or when the same name is listed for more than one game in the data (computed when the presets load; `cod.exe`, `League of Legends.exe`, `hl2.exe`, `ShooterGame.exe` ...). In the shipped data that is 38 names: 8 on the deny-list or the pattern and 30 shared. For a profile made from a game's own entry, a weak name only counts as the game when the running program's file lives inside that game's detected or confirmed install folder. Even then nothing starts by itself: no bypass, gamma, overlay or boost. You get a notification and the dashboard marks the game "shared program name"; you start things by hand. If the game's folder is not known, the profile does not react at all, and the detail view says so ("Shared or generic program name: matched only inside the game's own folder."). Confirming a program from the running list stores the folder it runs from for this purpose. Profiles made by hand, or from a "general" entry, watch exactly the program you picked.

**Installed games without an entry.** The Steam scan also keeps every installed app that no entry matches and lists it under **Installed, no preset yet**, labelled "No game-specific advice yet: only the general options." Tools, runtimes and extras are left out by name (Steamworks Common Redistributables, Proton, Steam Linux Runtime, SteamVR, Steam Controller Configs, Wallpaper Engine, Soundpad, and names containing the whole words redistributable, runtime, SDK, dedicated server, benchmark, demo, playtest, soundtrack, OST or tool; whole words, so Frostpunk or Demon Slayer stay in). **Create a basic profile** lists the programs found in the app's folder (three levels deep, the same scan as for entries); you pick the game's program and confirm the name, and the app creates an ordinary profile from the general entry with everything unticked and "Apply without asking" off. A program that was not seen in the app's folder is refused.

**How installed games are found.** Read-only, offline, and only manifests and folder names:

- Steam: `HKCU\Software\Valve\Steam` `SteamPath` (or `C:\Program Files (x86)\Steam`), then `steamapps\libraryfolders.vdf` and every `appmanifest_*.acf` in each library folder it lists. A game matches by Steam app id, or else when its install folder name equals the game's name exactly.
- Epic Games: `C:\ProgramData\Epic\EpicGamesLauncher\Data\Manifests\*.item` (display name and install folder only).
- Riot (`C:\Riot Games`), Battle.net, the EA app and Ubisoft Connect: folder names in their standard install roots, matched exactly against the game's name and checked against the platforms the entry lists.
- Roblox: `%LOCALAPPDATA%\Roblox\Versions\*\RobloxPlayerBeta.exe`. Minecraft: the launcher folder or `%APPDATA%\.minecraft` (existence only).

It never opens saved logins, tokens, account files or launcher caches. A game installed in a non-standard place is not found; it is still in the list and you can confirm its program yourself. The program candidates listed for an installed game come from the top levels of its install folder (the folder, its sub-folders and their sub-folders); many games keep their real program deeper (Unreal "-Shipping.exe", Counter-Strike 2 three folders down), so pick it from the running programs instead.

**Where the data lives and how to regenerate it.** One JSON file per game in `resources/game-presets/`, plus `index.json`. After you add or edit a file, run:

```
node scripts/build-presets-index.mjs          validates every file and rewrites index.json
node scripts/build-presets-index.mjs --check  validates and fails if index.json is out of date
```

The script uses the same schema the app loads with (`src/shared/preset-schema.ts`). At startup the app validates every file the same way. A file that is not valid JSON, does not match the schema, has an id that differs from its file name or repeats an id is skipped, listed on the Library page and written to `helper.log`; the other entries keep working. A host that is a publisher web host rather than a game server is labelled "publisher web host / unverified" in the ping target list; add the ones you want to the Network panel (it holds at most 8).

**Loading a new research set.** The research folder holds one JSON file per game in `merged/` plus a `MERGE-REPORT.txt`. To load a new set: replace the files in `resources/game-presets/` (keep every existing id, because profiles refer to presets by id), run `node scripts/build-presets-index.mjs` (it names every file that is not valid and exits 1), fix those files, run it again, then `node scripts/build-presets-index.mjs --check` and `pnpm test`. The 253 entries here came from the research folder's `merged` output; two of its files needed a correction in this copy (`once-human`: a sentence in the anti-cheat concern list; `world-of-tanks`: a launcher display name that is not an `.exe`), so patch those two in the research folder before importing again.

**Taking the screenshots.** `node scripts/library-screenshots.mjs` starts the app like `pnpm dev` in safe mode with a throwaway data folder, writes a small fixture Steam library into it and points detection at it with `GCC_LIBRARY_FIXTURE` (honoured only in safe mode, so the real Steam library is never read), drives the page over the DevTools protocol (no OS input) and closes what it started by its PID. It checks that 253 entries are listed and that searching "arc raiders", "helldivers", "elden" and a Steam app id return the right entries. It does not build the app.

### How to use the Game boost page

The top of the **Game boost** page is a short checklist, so you never have to guess where to start. It is open until you press **Hide steps** (the app remembers that in `guide.json`).

![How to use this page](docs/screenshots/guide-boost-top.png)

| Step | What it means | When it is blocked, it says why |
|---|---|---|
| 1. Pick the game | Shows the selected game and whether its boost is switched on. One button switches it on. | |
| 2. Choose a preset | Safe (your power setting and the game only), Competitive (adds background apps) or Everything situational. One button uses Safe. | |
| 3. Preview what will change | Lists every change before it happens. Nothing changes yet. | "Choose a preset first." |
| 4. Start the game, then apply | **Apply now** once the game runs, or switch on "Apply when the game starts". | "Demo Racer is not running", "the admin helper is not connected" (when every tweak you chose needs it), "applied to another game right now" |
| 5. Check it helped | Compare measures once with the boost off and once with it on. | "The overlay is off, and Compare needs its readings" (with a button that turns it on) |

Each step shows **Done**, **Not yet** or **Blocked**, in words as well as by icon, and has a button that does the step or scrolls to it.

- **Recommended setup.** One button for the selected game: it uses the Safe preset and switches the game's boost on. It goes through the same two saves the page makes by hand (the game's profile and the advanced choices). **Apply when the game starts** stays OFF unless you tick it in the small dialog that opens first, and the page lists what it set. Nothing is applied to the game until you press Apply now.
- **The status banner** names both games. For example: *Applied now to Roblox (running). You are editing Arc Raiders (not running).* When nothing is applied it says whether the selected game is running and what to do next.
- **"Why do most rows say already on?"** When the preview's "Left alone" list is long, the page explains that Windows already has those values set the good way.
- **Details.** Each tweak in the table shows its name, one line of what it does, the evidence label, the value now or before, and the switch. The long explanation, the evidence note and how it is undone are behind **Details** (collapsed by default).

### Getting-started tour

A short, skippable tour of the sidebar (Dashboard, Games, Library, Bypass, Game boost, Overlay, Network, Doctor, Audio and Tools), with the sidebar item it talks about highlighted. It opens by itself the first time the app starts after this feature arrived, and again only when a newer tour exists. You can open it any time from the **?** button in the title bar or **Settings > Getting started > Show the tour again**. Esc closes it and puts focus back where it was; skipping counts as seen. In safe mode (the demo and diagnostics mode) it does not open by itself, but it is still one click away.

![The tour](docs/screenshots/guide-tour-welcome.png)

### Friendly mode: Simple and Advanced, Ready check, quick find

- **Simple / Advanced.** **Settings > Appearance and startup > Interface** switches the sidebar. Simple shows Dashboard, Games, Game boost, Overlay, Audio, Doctor and Settings, and keeps Library, Bypass, Network, Crosshair, Gamma light, Tools and Sessions under a collapsed **More tools** group (it opens by itself when you are on one of those pages). Advanced shows every page in one list, as before. Nothing is removed in either mode. A **new install starts in Simple**; a `data.json` written before the mode existed has no `uiMode` and stays **Advanced**, so an existing install never changes by itself. The rule is `effectiveUiMode` and `splitNav` in `src/shared/friendly.ts`; a page that is in neither list stays in the main list.
- **Ready check.** The top of the Dashboard says **Ready to play**, **Almost ready** or **Needs attention**, lists up to three reasons in plain words, and has one button for the most useful next step (set up the admin helper, add a game, open the Doctor, open the microphone page...). It is built from signals the app already has: the helper state, the number of games, whether the overlay can read FPS, hotkey clashes, the background error, and the Doctor's counts (read at most once a minute). Safe mode counts the switched-off helper and hotkeys as fine.
- **Set up card.** For a new install, after the tour, a three-step card on the Dashboard: connect the admin helper, add your first game, turn on the overlay. Each step is skippable and the card goes away when every step is done or skipped, or when you press **Hide this card**. The Roblox game that older versions seeded does not count as your first game until you change it (new installs start with no games; the Bypass page has an **Add Roblox preset** button for the Roblox bypass profile). What you skipped is remembered in `guide.json`.
- **Quick find.** **Ctrl+K** (or the magnifier in the title bar) opens a search over every page, in both modes, and a few everyday actions: show or hide the overlay, restore after a boost, the three gamma levels, the tour, and the Simple/Advanced switch. Words like "dns", "mic" or "fps" find the right page.
- **Plain words.** Technical terms (admin helper, bypass, hostlist, WinDivert, PresentMon, ETW, FPS, 1% low, jitter, packet loss and more) are dotted-underlined where they appear; hover, focus or press one for a one-sentence explanation (`<Term>`; the glossary is in `src/shared/friendly.ts`). When an action fails with text written for programmers (error codes, paths, HRESULTs) the message is shown as **what happened / what to do**, with the original text behind **Details**. Messages that are already plain are shown as they were. Pages that can be empty (Games, Sessions, the Dashboard's running games and recent sessions) say what the page does and offer the one button to start.
- `node scripts/friendly-probe.mjs` drives all of it in a safe-mode dev run (a new install and an existing one) and takes `docs/screenshots/friendly-*.png`.

![Simple mode](docs/screenshots/friendly-dashboard-simple.png)
- **Sentences in Quick find.** Type or paste a plain sentence (two words or more) in Quick find, such as "get my PC ready for Valorant", "turn off startup apps that waste memory", "set my display to 144 Hz for Apex" or "gamma light and show the overlay", and choose "Do this". The app turns it into a checklist of steps it already has (quick actions, game boost, Advanced boost, refresh rate, start-up list, Doctor check), each with its effect, risk and how it is undone. Nothing runs until you press Run; only ticked steps run, each through the action's own checks and the change history (History tab). Type "undo that" to see and put back the last sentence run. A sentence that fits more than one game or level gets a question, not a guess. The anti-cheat gate still applies: for a game set to "block", the risky steps are refused at preview and again at run time; in "warn" mode they start unticked. Sentences are read by built-in rules (English only for now, as the app has no other language); no network and no AI is needed. Optionally, with a local Ollama model chosen (off by default; the model list and choice are stored in nlcontrol.json), a sentence the rules do not understand is sent, masked, to Ollama on 127.0.0.1 only, and its answer is accepted only if it names actions from the same closed list with valid game and start-up ids. nlcontrol.json (version 1) holds the chosen model and the last 20 runs for "undo that"; data.json and sessions.json are untouched.

![Quick find](docs/screenshots/friendly-quick-find.png)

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

### Advanced game boost

Below the basic boost on the **Game boost** page. It adds the tweaks tools like Hone offer that are safe and reversible, and says honestly how good the evidence for each one is. It does **not** repeat what the basic boost already does (priority High, power plan switch, closing and suspending apps).

![Advanced boost](docs/screenshots/boost2-advanced.png)

| Tweak | What it changes | Evidence label | Put back by |
|---|---|---|---|
| Processor minimum state 100% | The active plan's "minimum processor state" (plugged in) while the game runs | Proven for most systems | The value read first is written back at game exit, and at the next start after a crash |
| Keep the game out of efficiency mode | EcoQoS / power throttling of the game process | Situational | The previous throttling state is read first and put back |
| Game Bar background capture off | `GameDVR_Enabled` and `AppCaptureEnabled` (current user) | Situational | Previous values, or their absence, written back |
| Game Mode on | `AutoGameModeEnabled` (current user); nothing when already on | Situational | Previous value or absence |
| Background apps to efficiency mode | EcoQoS and below-normal priority for apps you tick from a fixed list (browsers, launchers, chat, cloud sync) instead of closing them | Situational | Each app's previous priority and throttling state; skipped when the PID is gone or reused |
| USB selective suspend off | Active plan, plugged in | Situational | Previous value |
| PCIe link state power management off | Active plan, plugged in | Situational | Previous value |
| Fullscreen optimizations off for this game | `~ DISABLEDXMAXIMIZEDWINDOWEDMODE` added to the game's compatibility flags (current user). Applies the next time the game starts, so it **stays** after the game exits until you press Restore everything now | Situational | Previous flags, or the entry removed |
| Prefer performance cores | The game's default CPU set (soft preference) to one thread per performance core; only on a hybrid CPU whose core types were read completely | Situational | Previous CPU set |
| Trim background working sets | One-off `EmptyWorkingSet` on the ticked apps | Unproven, mostly placebo | Nothing to restore |
| Timer resolution 0.5 ms | This app asks for a 0.5 ms timer while the game runs | Unproven, mostly placebo | Released at exit; ends by itself if the app dies |

- **Presets.** Safe (power minimum state, game efficiency mode, Game Bar capture, Game Mode), Competitive (Safe plus background apps and the two peripheral power settings) and Everything situational (every tweak that is not labelled placebo). The two placebo-labelled tweaks are in no preset, only a switch each.
- **Restore.** Before each change the current value is read and written to `boost2-session.json`; only then is it changed. The record is undone when the game exits, by **Restore everything now**, and at the next start after a crash. If one step fails to put back, the others still are, the failed one stays on record for the next start, and a second failure is reported and dropped (no endless retries).
- **What it will never touch.** Background apps must be on a fixed allow-list; Windows core processes, security software (Defender, Windows Security, SmartScreen), anti-cheat services, the game's own process tree and launcher chain, and this app are refused even if a hand-edited file lists them. Nothing is closed, no service is stopped, and nothing in the registry outside the few fixed values above is written.
- **Read-only rows.** Hardware-accelerated GPU scheduling, Memory integrity (core isolation), Windows power mode, the CPU's core layout and the Windows version are shown with a plain trade-off note and are never changed.
- **Compare.** Press **Start measuring** while the game runs (1, 2 or 5 minutes; the stats overlay must be on, because readings come from it). A run is stored in `boost-compare.json` with whether the advanced boost was really applied, the average FPS, 1% low and 0.1% low (when the FPS source provides them), CPU and GPU load. Boost-off and boost-on runs are compared with a 95% interval on 10-second block means. "Higher with boost" needs the interval to exclude zero, a difference of at least 2% and at least 1 fps, and at least 60 s of readings on each side; otherwise the page says "no clear difference" or "not enough data". The page never says a boost worked without those numbers. The screenshot of the Compare panel shows synthetic fixture runs, not measurements from this PC.
- **Doctor.** `describeAdvancedState()` in `src/shared/boost2.ts` turns the restore record into one sentence and a list of unfinished restores; the Doctor page is not wired to it yet.

![Compare](docs/screenshots/boost2-compare.png)

### Auto-tune (self-tuning boost)

Instead of guessing which tweaks help a game, GCC can measure it. **Per game, off by default**: the **Auto-tune** card on the Boost page. When it is on, each normal play session of that game is one arm of an A/B trial of ONE tweak (or, in "Fast" mode, the whole Safe preset against nothing); the tweak is on in one session and off in the next, in a seeded order that is balanced (after every pair there are as many on as off) and shuffled inside each pair, so time of day and map effects average out. Only tweaks labelled "proven" or "situational" that are undone at game exit are tested: never the "placebo" ones, never the fullscreen flag (it only applies at the next start), never one the game's protection refused.

![Auto-tune card](docs/screenshots/tune-card.png)

- **What is measured.** Only the steady part of a session, in the compare engine's 10-second blocks of average FPS and 1% low. The first 90 s, blocks with an idle GPU or under 10 fps (menus, loading), blocks that hold a stall of 250 ms or more (alt-tab, disk, shader build) and blocks whose frame rate does not move at all (a limiter, a menu, vsync) are thrown away and counted; a session needs at least 3 usable blocks. The log says how many of each were thrown away.
- **Decision** (after each complete on/off pair, never before 3 sessions and 12 blocks per side). **Kept**: the 95% interval of on minus off is above zero (and so is the stricter 99% interval, because the trial is looked at repeatedly), the gain is at least 2% and 1 fps on the 1% low (primary) or the average FPS, and the other number is not lower by more than 3%. **Dropped**: a gain worth having is ruled out (the whole interval is under the 2% / 1 fps floor), or the tweak raises one number and lowers the other. **Not enough data**: it continues in later sessions. **Inconclusive: leave off**: 10 sessions per side (configurable, 4 to 20) without an answer. The unit of the interval is a session (the mean of its steady blocks), not a block, because blocks of one session share the map and the background load and are not independent.
- **Safety.** Everything is applied through the advanced boost (snapshot first, restored at exit and at the next start after a crash), so a crash in the middle of a trial leaves nothing behind and the half session is not counted. A tweak that fails is not retried in that session and is dropped after two failed sessions; one the game's protection refuses is dropped at once. Nothing is applied while the game is not running, security features are never touched, and a hand change to the boost during a session makes that session unfair, so it is not counted.
- **You stay in charge.** Every row has **Keep** and **Off** to override the learned decision, there is a global **Pause auto-tuning**, **Reset learned settings for this game** (new seed, new order) and **Apply what it learned now** (saves the kept tweaks as the game's advanced boost choices and applies them to a running game). A percentage is never shown without the sessions and blocks behind it.
- **What it can not do.** Fewer than 3 sessions per side can prove nothing, whatever the gap, because the session-to-session spread (typically 2 to 5%) is as large as the effects being looked for. A game held at a frame-rate cap for the whole session gives no usable blocks at all (the card says so). Tweaks that do nothing on this PC (already at that value, no hybrid CPU) are shown as "can't be tested". With the overlay off there is no FPS source and no trial is run.
- **Simulated error rates** (300 seeded trials each, sessions of 10 minutes with a 3% spread between sessions and 4% between blocks): a real +5% gain is kept in 81% of trials and never dropped as useless (the rest stay "inconclusive" after 10 sessions per side, 14 sessions in all on average); a tweak that does nothing is kept in 1% (about 1 in 100) and dropped or left off otherwise; a real -5% tweak is dropped in 100% and never kept. The tests that check these bounds are in `tests/tune-decision.test.ts` and `tests/tune-frames.test.ts`; the screenshots use a synthetic autotune.json (printed as "fixture" by `scripts/tune-probe.mjs`), because safe mode has no FPS source.

**Limits.**

- Nothing here was applied to a live game: the system calls were driven only on dummy `ping.exe` processes (EcoQoS, CPU set, priority), read-only on this PC (power plan, registry, timer, core layout), and with fakes everywhere else. The helper commands were never run elevated, and no power or registry value was written during development.
- The FPS lows depend on the FPS capture work: the compare reads `fpsAvg`, `fps1Low` and `fps01Low` from the overlay metrics when they exist and falls back to the plain FPS value; without any FPS source the page says "No FPS source yet" and records CPU and GPU load only.
- Since Windows 10 version 2004 and in Windows 11, a timer-resolution request counts only for the process that makes it, so the timer tweak cannot change the game's timers; it is kept only because other tools offer it.
- Power settings are changed for the plugged-in (AC) side only; on battery nothing changes. A power setting a PC does not have is reported as "not available" instead of being guessed.
- Frame rates vary run to run, and neighbouring seconds are not independent. Block means reduce that, not remove it. Compare like with like (same place, same time of day, a cool PC) and repeat each side.
- An elevated game cannot be read by the app as a normal user; its steps fail with the reason and nothing is changed.

### Network

- Ping uses Windows' `ping.exe` and works in any Windows language. It runs once per second, **only** while the Network page, the dashboard or the overlay is open.
- Jitter is the mean absolute difference between consecutive samples. Loss is shown in percent, and lost samples appear as red ticks in the graph.
- DNS is read per adapter, including whether it was set by hand or comes automatically from DHCP.
- Before the app changes DNS for the first time, it saves a snapshot to `dns-snapshot.json`. **Restore original DNS** puts every adapter back exactly as it was: servers set by hand come back as they were, and automatic adapters go back to automatic.
- The page has five tabs: **Live ping** (the cards above), **Quality monitor**, **DNS** (the adapters, the switch and the benchmark), **Doctor** and **ISP report**. The overlay and the dashboard keep using the live-ping targets.

#### Quality monitor

![Quality monitor](docs/screenshots/netq-quality-game.png)

- **What it measures.** For each target it takes one sample per second while the Network page's Quality tab is open. A *TCP* target times how long the connection set-up takes (connect to the SYN-ACK), which is one network round trip. That starts no program, and it works where ICMP is filtered, which is common for game servers. A *Ping* target runs Windows' `ping.exe -n 1` (no shell). The three default targets (Cloudflare 1.1.1.1, Google 8.8.8.8, Quad9 9.9.9.9, port 443) are TCP; you can add up to 12 targets of either kind.
- **What the numbers mean.** A sample with no answer within 1 second is *lost*. Loss is the share of lost samples in the window, so for TCP it is lost set-up packets, not loss of your game's traffic. Latency is min / avg / max and the 95th percentile (nearest rank, no interpolation) of the answered samples. Jitter is the mean absolute difference between consecutive answered samples. Only the last 120 samples per target are kept, in memory; nothing about the samples is written to disk.
- **The verdict.** With at least 10 samples: *Losing packets* at 2% loss or more; *Spiky* when jitter is 15 ms or more, or the 95th percentile is far above the average (2.5x, and 40 ms more); *Slow* when the average is 100 ms or more; *Good for games* with a 95th percentile under 100 ms and loss under 1%; otherwise *Playable*. The limits are in `src/main/netq/stats.ts`.
- **This game's server.** Pick a game, type the address of the server you play on (a port to time a TCP connection, or no port to ping it), up to four per game. They are measured while the page is open and while that game runs. They are stored in `netq.json`, not in `data.json`.
- **When it runs.** Only while the Quality tab is open (every 1 s), or, if you turn on **Monitor while a game runs** (here and in Settings, off by default), every 2 s in the background while one of your games runs. Never at startup. Leaving the tab stops the timer.

#### DNS benchmark

![DNS benchmark](docs/screenshots/netq-dns.png)

- It asks each DNS server (Cloudflare, Google, Quad9, the servers the ISP hands out to automatic adapters, and the DNS this PC uses now) for ten popular names, three times, with a private resolver that is pointed at that server. It changes nothing on the PC. Results are medians, averages and 95th percentiles, ranked; a server that fails five lookups in a row is given up on and shown as such.
- The results are from this PC, over this connection, at this moment, and the page says so. Public servers answer popular names from cache, so these are everyday-lookup times, not the cost of a first-ever lookup.
- **Use this preset** goes through the same DNS switch as the buttons above (admin helper, snapshot first, **Restore original DNS**). It is disabled in safe mode and when the helper is not set up. If no adapter is on automatic DNS, the ISP row says it could not be measured instead of guessing.

#### Doctor

![Doctor](docs/screenshots/netq-doctor.png)

- On a click it reads only: the default gateway (Windows' own network configuration, read-only), five pings to it, five TCP connections to 1.1.1.1:443, five DNS lookups with the servers this PC uses, and one HTTPS `HEAD` to Google's connectivity-check page. Together with the live monitor and the last DNS benchmark it gives ranked advice (problem, warning, information), for example "your router is fine but DNS is slow: try Cloudflare". It never applies anything.
- A router that ignores ping is reported as information, not a fault. The HTTPS check does not use the Windows proxy setting.

(The three screenshots above were taken against loopback fakes with set delays, so their numbers are the fakes' numbers, not this PC's line.)

#### Wi-Fi shield (Network > Wi-Fi tab)

For players on Wi-Fi. It reads the link with `netsh wlan show interfaces` and `netsh wlan show networks mode=bssid` and the power plan's Wi-Fi power saving mode with `powercfg /query` (all read-only), at most once per 5 seconds, and only while the Quality monitor runs (Network page open, or a game running with "monitor while a game runs" on). It adds no second poller and writes no file; readings stay in memory (30 minutes). It shows band, channel, signal (with an approximate dBm), link speed, access point switches, a channel crowding score, and says "your spikes line up with ..." only when at least half of the lag spikes fall on a signal drop, an access point switch or a link speed collapse, and are at least twice as common there; otherwise "not enough data" or "no link". Recommendations are text only; the app changes nothing. Windows does not report channel width, so none is shown. On a wired connection it says "You are on a wired connection" and re-checks once a minute. Output is parsed by structure (en and tr fixtures); if it cannot be understood it says "Could not read this on your Windows language". Network names and access point addresses are replaced by random per-run masks as soon as they are read and never appear in the page, summaries or exports.

#### ISP report (evidence pack and route check)

![ISP report overview](docs/screenshots/isp-overview.png)

![Route check](docs/screenshots/isp-route.png)

![Report form](docs/screenshots/isp-report.png)

- **Evidence log.** It adds no second ping loop: while the Quality monitor measures (the tab is open, or "monitor while a game runs" is on and a game runs) the app looks at each finished minute of that monitor's samples, per target. A minute with at least 10 samples is *measured*; if the Quality page's own verdict for it is *losing*, *spiky* or *slow*, the minute is kept as a problem window (time, target, loss %, 95th percentile, jitter, average, sample counts). Good minutes are only counted per UTC day. The log keeps 7, 14 (default), 30, 60 or 90 days, never more than 5000 problem windows, and has a **Clear** button. A game server is stored by address; the game's name is kept apart and printed only when you tick "include which games".
- **Route check** (read-only, on a click). *Quick* runs one `tracert.exe -d -h 20 -w 1000` (3 probes per hop, under a minute). *Longer test* runs one `pathping.exe -n -q 25 -h 15` (25 probes per hop; it computes statistics for hops x 25 seconds, so **about 5 to 6 minutes**) and has a **Cancel** button that ends that one process. The tables are read by digits, `ms` (or any unit word), `*`, `/ = %` and IP addresses, so other Windows languages parse; if a table cannot be read the check raises a plain error and invents nothing. The target is one of the Quality monitor's targets.
- **The honest rule.** Routers in the middle of a route often rate-limit or deprioritise these ICMP probes, so loss or delay on a middle hop proves nothing. Only loss (2% or more with pathping, one of three probes with tracert, which is only a *suspicion*) or a delay step that **continues to the destination** is called real, and the start hop is the first hop of that unbroken tail. Hops that never answer while later hops do are ignored. Verdicts: *Problem starts at hop N, which is ...*, *Loss shows only on a middle hop and not at the destination: not a real problem*, *Your line looks fine on this route*, or *inconclusive* (the destination never answered, which many servers do on purpose).
- **Where a hop is** is a guess from the address: before the first non-private address = your home network (the router first; a modem or mesh node counts too), 100.64.0.0/10 (carrier-grade NAT) and the first two public hops = your provider, later hops = the internet, the destination itself = the far end. A modem or ONT that your provider owns but that sits in your home shows as "home".
- **Make a report for my ISP** writes Markdown, plain text or an HTML file to a place you choose (the usual Save dialog; it is never uploaded). Contents: summary with dates, a table per day, the problem episodes (consecutive minutes merged) with time windows, per-target numbers with sample counts, the last route checks with every hop, a fresh run of the Network doctor's router / internet / DNS / HTTPS checks, and a methodology and disclaimer section. Name, account number and notes are your own typed text and are blank by default. It lists no processes, no file paths, no computer or user name, and no game names unless you tick the box. The Doctor's masking helper runs over everything, then a last pass **refuses to write** the file (it raises) if anything that looks like a Windows path or e-mail address survived.
- Data lives in `isp-evidence.json` (own version, see Data), not in `netq.json`.

### Overlay

- The overlay is a transparent window that is not focusable, stays always on top and lets clicks through. It **never takes focus** from the game. Toggle it with **Ctrl+Shift+O** (you can change it), or show it automatically per game.
- You can set its corner, opacity and which values it shows.
- Exclusive-fullscreen games hide every overlay window. Use borderless or windowed fullscreen.
- **FPS** works out of the box: PresentMon is shipped in `resources\presentmon`. The capture starts by itself when a game from your list runs and the overlay is shown (it needs the admin helper, set up once in Settings), follows the game if it restarts, and stops when the game closes or the overlay is hidden. The overlay shows average FPS (last second) and the 1% and 0.1% lows (last minute; they appear after 100 and 1000 frames).
- **When FPS shows no number, it says which step failed.** The capture is not limited to your game's program: PresentMon reports every program that presents, the helper counts those rows per program and keeps only the game's (matched by program name, case and `.exe` ignored, or by the PID the capture was started for). So the overlay and the **FPS capture** card (Doctor and Overlay pages) can tell apart: the helper is not set up or not connected; PresentMon did not start or ended by itself (with its exit code and last message); it is running but has reported 0 frames from any program (seconds since it started, bytes written, whether the CSV header arrived); frames arrive but none from the game (the programs it saw are listed, e.g. a launcher or a `-Win64-Shipping.exe`); the game's rows have no usable frame time; frames arrived and stopped. "No frames" is only said after PresentMon has run for 8 seconds, counted from the moment it was started, not from the request.
- **Test FPS capture** (Doctor and Overlay pages) runs a 5-second capture of the running game through the helper and shows: PresentMon started or not, exit code, rows received, programs seen, frames counted for the game, average FPS, and a verdict with what to try. It is disabled, with the reason beside it, when no game from your list runs or the helper is not connected. A capture log of the last 200 lines (the PresentMon start line, its stderr lines, state changes) is kept in memory, shown on that card and included, masked like the rest, in the diagnostics report.
- **CPU load** is Windows' "% Processor Utility" counter, the number Task Manager shows (capped at 100), read by one long-lived `typeperf` process; counter names are resolved for the language of your Windows. If that fails, the overlay says why and shows the older estimate. When the counter reads above 100 (the CPU running faster than its base clock), the overlay shows 100, as Task Manager does, and the Overlay page lists the uncapped reading in its notes.
- **GPU load** comes from nvidia-smi on NVIDIA cards and from the "GPU Engine" counters (busiest 3D or compute engine, like Task Manager) on any other card.
- **Temperatures**: Windows does not give CPU temperature to normal apps. It is read from LibreHardwareMonitor when that runs as administrator (GPU temperature too on AMD and Intel). The app installs no driver.
- Every value that is missing says why, on the overlay line (a few words) and on the Overlay page (a full sentence).

### Crosshair

A crosshair of your own design, drawn over the game by a separate window. **Nothing is injected into any game**: it is the same kind of window as the stats overlay (transparent, frameless, always on top at the screen-saver level, click-through with mouse events not even forwarded, not focusable, not in the taskbar), and it is a different window from the stats overlay.

![Designer](docs/screenshots/crosshair-designer.png)

| | |
|---|---|
| ![Library of crosshairs](docs/screenshots/crosshair-library.png) | ![Per-game choice and the honest note](docs/screenshots/crosshair-per-game.png) |
| ![Counter-Strike 2 commands](docs/screenshots/crosshair-native-cs2.png) | ![VALORANT import](docs/screenshots/crosshair-native-valorant.png) |

- **Where it is.** At the exact centre of the chosen display, plus an optional pixel offset. Lengths are physical pixels, so a 2 px line is two real pixels at any Windows scaling; at whole-number scale factors the lines are pixel-crisp. Automatic display choice uses the display of the game window that is in front when the crosshair is shown (a read-only look at the foreground window, through `GetForegroundWindow` and `GetWindowRect`), otherwise the main display. A display you choose by hand that is not connected is an error, never a quiet other display.
- **Show or hide.** **Ctrl+Shift+X** (changeable; the conflict check covers all three hotkeys), the tray, the page's button, or automatically with a game profile.
- **The designer.** Style (cross, cross with a gap, dot, circle/ring, T-shape, chevron, square, custom pixel grid up to 15 x 15), arm length, thickness, gap, outline (on/off, colour, thickness), centre dot, opacity, colour (palette and hex), size scale, rotation for the chevron and a drop shadow, with a live preview on dark, light and game-like backdrops and zoom. Everything works from the keyboard (the pixel grid has one tab stop; arrow keys move, Space switches a pixel).
- **The library.** 30 stock crosshairs with plain names ("Small dot, green", "Open cross, white", "Ring, small, cyan" ...; none is presented as anyone's settings), and your own: save, rename, duplicate, delete with Undo. **Share code:** `GCC-XH1-...`, a compact base64 string with a version and a checksum (a mistyped or cut-off code is refused with a sentence that says what is wrong). Designs can also be exported to and imported from a JSON file.
- **Per game.** Each game profile can have a crosshair and "Show it when this game runs" (off unless you turn it on; never switched on by itself). It shows when the game starts and hides when it exits; quitting the app removes the window. A game whose program name is shared or generic (the weak-name guard) never gets anything applied automatically, including the crosshair. The Games page and a game's Library page show the choice together with the anti-cheat name and overlay concerns from the research data ("Overlay concerns: not documented." when that is what the data says) and the rules sentence: *A crosshair overlay is a separate window, nothing is injected. Some games, anti-cheats and tournaments forbid crosshair overlays: check the game's rules; you use it at your own risk.*
- **In the game itself (no overlay at all).** *Counter-Strike 2:* a block of `cl_crosshair...` commands for the current design, one per line or on one line, marked as approximate (the sizes use an assumed 1 unit = 1 pixel at 1080p; styles CS2 does not have are approximated and said so). *VALORANT:* import of a profile code (`0;P;c;5;h;0;0l;4;0o;2;...`: colour presets and custom hex, outlines, inner and outer lines, centre dot) as an approximation; fade and error settings, the ADS and sniper sections and unknown fields are listed as ignored. It is import only: Riot does not publish the format and a code made here cannot be checked without the game, so none is offered. *Other games* the owner named (Overwatch 2, Apex Legends, Marvel Rivals, The Finals, Deadlock, Destiny 2, Halo Infinite): the numbers to copy by eye, labelled **unverified** because the bundled research data says nothing about their crosshair settings.
- **Limits.** Exclusive fullscreen may hide the crosshair (use borderless or windowed fullscreen). It cannot choose its colour from what is behind it: that would need screen reading, which this app does not do. Offsets move in whole Windows units (at 125% and 150% one unit is more than a pixel). `cl_crosshair_t` and the CS2 unit scale are from general knowledge, not checked against a running game; the VALORANT field meanings are the commonly documented ones, also not checked against the game here.

**Testing it.** `pnpm crosshair:shots` runs the real built app in safe mode with a throwaway data folder and checks, through Electron's own APIs and the window's style bits, that the window is centred on the display, always on top, click-through (`WS_EX_TRANSPARENT`) and not activatable (`WS_EX_NOACTIVATE`), that the painted pixels are centred in it, and that a stand-in game process (a copy of node.exe named `cs2.exe`, stopped by its PID) shows and hides the crosshair while a shared program name never does. The unit tests cover the schema and migration, share codes, the VALORANT parser fixtures, CS2 commands, bounds maths for several display sizes, scale factors and offsets, the per-game logic with fakes (weak-name guard included) and hotkey conflicts. What no test can show here: the overlay over a real borderless game, the foreground-window detection with a real game in front, and a second monitor.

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

### Audio

Your microphone and your soundboard in one page (sidebar: **Audio**). The microphone engine cleans up and levels your voice and sends it to the VB-Audio Virtual Cable; the soundboard plays your own sound files into the same cable (so Discord and games hear them with your voice) and into your headphones (so you hear them too). The page has four tabs and a strip that is on every tab.

![Audio page, Microphone tab](docs/screenshots/audio-microphone-running.png)

| | |
|---|---|
| ![Test my mic](docs/screenshots/audio-test-mic.png) | ![Soundboard](docs/screenshots/audio-soundboard.png) |
| ![Routing and devices](docs/screenshots/audio-routing.png) | ![Hotkeys](docs/screenshots/audio-hotkeys.png) |

- **The strip (every tab).** The microphone engine's state with **Start/Stop**, a live level meter of your voice, what the soundboard is playing, a "Mic lowered" badge while ducking is active, and **Stop all sounds**.
- **Tabs.** *Microphone* (presets, sliders, live meters, devices, startup, import, plus **Test my mic** and **a preset per game**), *Soundboard* (the board and the Soundpad bridge), *App volumes* (the mixer), *Routing and devices* (where your voice and your sounds go, the cable detected state, both features' devices, master volume, ducking) and *Hotkeys* (the sound hotkeys, the microphone start/stop key, category keys and a key per sound).
- **Old links still work.** The page ids `microphone` and `sounds` (deep links, the tray, quick actions, tests) open the Audio page on the Microphone and Soundboard tabs; `audio:<tab>` names a tab (`src/shared/audio-hub.ts`, `resolveAudioPage`).
- **How voice and sounds are mixed.** They are **two writers into the same cable**: the microphone engine sends your voice to `CABLE Input`, and the soundboard's hidden player window plays the sounds to the same `CABLE Input`. Windows mixes them there; the engine does not mix sounds. The Routing tab says this in plain words and warns when the engine's output and the soundboard's cable are two different devices (the call can only listen to one). Each sound can go to **both** (default), **headphones only** (you hear it, the call does not) or **the microphone cable only** (the call hears it, you do not); the route narrows the two outputs of the settings and never switches an output on that the settings have off, and a route that needs an output that is off says so when you press play.
- **Duck the mic while a sound plays.** Off by default (the old "Lower my voice while a sound plays" switch). While a sound plays, one number of the microphone engine goes down by the chosen dB (default 12, 0 to 30) over the attack time (default 80 ms) and comes back over the release time (default 500 ms): the loudness target while *Steady volume* is on, the fixed gain while it is off. It uses the engine's normal `set` command, so it needs the engine running (it never starts it). **What is saved is always the real number:** the ducked value is never written to `mic.json`, the way back sends the exact number that was there (and the preset name again, so it is not left as "Custom"), a sound that ends mid-duck turns the ramp around from where it is, a slider moved while lowered becomes the number that comes back, stopping the microphone puts the real number back at once, and after an engine crash the engine starts again from the app's file (the real number) and is lowered again if a sound is still playing. The engine's range floor can stop it short of the asked amount (a loudness target cannot go below -30 dB).
- **Test my mic.** About five seconds of the engine's own level meters (no recording, nothing stored), then a verdict: *Good*, *Too quiet*, *Noisy room*, *Too loud* or *Nothing heard*, with the numbers it read and a preset to try (Natural for a loud voice, Clear for a noisy room, Loud or Max for a quiet one). The rules are in `src/shared/audio-test.ts` (`MIC_TEST_THRESHOLDS`). If the microphone is off it is switched on for the test and off again.
- **A preset per game.** On the Microphone tab, pick a preset for each game on your Games list. It is applied when the game starts and your **whole earlier microphone settings** (not just the preset name) come back when it exits. With two games running, the last started decides. The earlier settings are also kept in `mic.json` (`app.gameRestore`) so an app crash during a game is repaired at the next start.
- **App volumes (the mixer).** The *App volumes* tab lists every app that has an open audio stream (Discord, the browser, a music app, a game) with its own volume slider and a Mute button, plus one rule per game: "when this game runs: Discord 60%, browser muted, music 30%". **Nothing happens by itself**: a game changes volumes only if you made a rule for it, and only for the programs the rule names. Before a volume or mute is changed, what the app had (the exact value Windows reported) is written to `mixer.json` (`held`); it goes back when the game exits, when GCC quits, with the one **Restore my volumes** button, or at the next start if GCC crashed during the game. An app that opens after the game started gets the rule too (checked every few seconds while a rule is on); an app that closes is simply dropped (not an error). With two games running, the one started last decides and the earlier values come back when the last exits. A slider you moved by hand is your own choice: it stays when a game ends and only **Restore my volumes** (or its History line) puts it back, and "Restore my volumes" keeps a running game's rule off until that game exits. **How it talks to Windows:** plain PowerShell with a small inline C# (`Add-Type`) that calls the documented Core Audio interfaces (`IMMDeviceEnumerator`, `IAudioSessionManager2`, `IAudioSessionControl2`, `ISimpleAudioVolume`); nothing is downloaded or bundled. It only reads and sets ONE session's own volume and mute (the sliders Windows' Volume Mixer has); it never touches the main volume, never a device or its default, never Windows system sounds, `audiodg.exe`/`svchost.exe`/other system processes, or GCC itself. Every change is a line in History (source *App volumes*, undo works). If Windows will not list sessions the tab says "not available on this PC" and nothing is changed. In safe mode the list is read but nothing is changed (`GCC_MIXER_FAKE=<json file>` stands in for Windows in probes). Limits: a program with several streams (a browser) is one row and all its streams move together; a game with the anti-cheat gate set to skip the microphone preset also skips its volume rule; a value you changed in Windows' own mixer while a game ran is overwritten by the exact earlier value when the game ends.
- **First-visit card and "Check my setup".** "Your voice goes through GCC, then into the virtual cable; set the microphone in Discord or your game to `CABLE Output (VB-Audio Virtual Cable)`" with a copy button. **Check my setup** runs the Doctor's cable and microphone-engine checks (read only) and shows them there with what to do next. The card can be hidden; **How this works** brings it back.
- **Soundboard.** Add files or a whole folder (user files only, sub-folders three levels deep, at most 500 files; nothing is downloaded), a **favourites** row, per-category **colours**, categories reordered by drag or with Move earlier / Move later, **Match volumes** (sets each sound's volume from its peak so the loudest moment is about -3 dB; your files are not changed) and a button per playing pad to stop just that sound.

#### Microphone engine

![Microphone tab](docs/screenshots/microphone-running.png)

Controls the micboost sound engine (`micboost-engine.exe`, the window-less build of the owner's micboost) and sends the processed voice to the VB-Audio Virtual Cable.

- **Engine.** One child process, started with `shell: false` and a hidden window, speaking newline-delimited JSON on stdin/stdout (micboost's `docs/ENGINE_PROTOCOL.md`, protocol 1). The program is the path you choose on the page, else `resources\engine\micboost-engine.exe`, else `%USERPROFILE%\mic-boost\dist\micboost-engine.exe`. If its SHA-256 is not the build this page was tested with you get a warning, never a block.
- **Its own file.** The engine is always started with `--settings <data folder>\mic-engine.json`. The app's own record is `mic.json` (version, start-up options, last known settings, per-game presets, unknown keys from an import). micboost's `settings.json` is only ever read, by **Import from micboost**.
- **Safety.** A bad line from the engine is logged, never a crash. A crashed engine is restarted three times with a growing delay, then the page says so; a fatal error is not retried. A stream that dies on its own shows the error and waits for you to press Start. On quit the engine gets `quit`, is waited for, and only the process this app started is ended (`taskkill /T /F /PID` of that PID). Its stderr goes to `helper.log` with token-like strings masked.
- **One at a time.** If `micboost.exe` (or another engine) is already running, two programs would fight over the cable, so the engine is not started and the page names the process. In safe mode the engine runs on its synthetic microphone, so this is shown but does not block.
- **Page.** Presets (Natural, Clear, Loud, Broadcast, Max), the main sliders with plain names, Steady volume, Noise gate, Call safe, an Advanced section, device pickers with a clear "VB-Audio Virtual Cable not found" state, Hear yourself (headphones only, off during calls), live meters, a waveform and a clipping counter. Moving a slider switches the preset to Custom, as micboost does. The tray menu has Start/Stop, a preset submenu and **Audio: microphone and sounds**, which opens this page.
- **Screenshots** come from `node scripts/mic-screenshots.mjs` (safe mode, a fake engine, no audio device).

#### Soundboard

![Soundboard](docs/screenshots/sounds-board.png)

| | |
|---|---|
| ![Editor](docs/screenshots/sounds-editor.png) | ![Routing and devices](docs/screenshots/sounds-outputs.png) |
| ![Soundpad bridge](docs/screenshots/sounds-soundpad.png) | ![Soundpad not reachable](docs/screenshots/sounds-soundpad-missing.png) |

- **Adding sounds.** Drag files onto the page, press **Add sounds**, or **Add a folder**. mp3, wav, ogg, flac, m4a, aac and opus work. By default a sound is kept **by reference** (the file stays where it is); tick "Copy files into the app's data folder" to make the app keep its own copy in `sounds\files`. A file that is missing is shown as missing (and cannot be played) instead of breaking the page. Removing a sound deletes only the app's own copy, never your original.
- **Each sound** has a name, a category (a tab), a volume (0 to 200%), an optional hotkey, optional loop, an optional **trim** (start and end, set on a waveform or in seconds), a colour, a **route** (both, headphones only, microphone cable only) and a **favourite** flag. Drag a pad onto another to reorder, or use Move earlier / Move later in the editor. Search and categories narrow the list. Each category can have a **play next** and a **play random** hotkey, and buttons on the page.
- **Two outputs at once.** The hidden player window opens one audio output per device (Web Audio with a separate output device for each). Output 1 is the virtual cable: by default the app picks the device whose name contains "CABLE Input" or "VB-Audio Virtual Cable"; you can choose another. Output 2 is your headphones (default: the Windows default device). Each output has an on/off switch and its own volume, and there is a master volume. If an output cannot be used the page says why, and the other still plays. The headphones output refuses the virtual cable itself (you would hear nothing), and one device is never played twice.
- **Overlap.** "Stop the previous" (default) or "Play on top". **Stop all** is a button, an optional hotkey and a tray item.
- **Hotkeys** use the same Windows global-shortcut mechanism as the overlay and gamma hotkeys. The app refuses a key another sound or the overlay/gamma hotkey already uses, refuses combinations Windows or every program owns (Alt+F4, Ctrl+C/V/X/A/Z/Y, anything with the Windows key), and says "already taken by another app" when Windows refuses a key. Hotkeys are saved. A master **Sound hotkeys** switch (page and tray menu) unregisters all of them. "Always" (default on) can be turned off so they only work while a game from the Games page is running.
- **No push-to-play.** Windows reports that a global shortcut was pressed, not that it was released, so "play while the key is held" is not possible this way. It is not faked: a hotkey starts a sound and Stop all stops it. The microphone's key is a start/stop switch for the same reason.
- **Ducking.** See above: the "a sound is playing" event (`src/main/sounds/ducking.ts`) is connected to the microphone engine by `src/main/audio/hub.ts`.
- **Soundpad bridge.** See below.

**Soundpad bridge.** Soundpad (leppsoft.com) has a documented remote-control interface: a named pipe, `\\.\pipe\sp_remote_control`, with text commands such as `DoPlaySound(3)`, `DoStopSound()`, `DoTogglePause()`, `GetSoundlist()`, `GetCategories(true, false)`, `GetVolume()` and `SetVolume(70)`, and replies that start with `R-200` for success (source: Leppsoft's official Java client, `https://www.leppsoft.com/soundpad/files/rc/SoundpadRemoteControl.java`, remote control 1.1.2, and `https://www.leppsoft.com/soundpad/rc`). The Soundpad bridge view connects to it for each action and closes the connection again, lists Soundpad's sounds and categories, plays by number, plays a random sound of a category, stops, pauses, mutes, sets Soundpad's volume, and shows its state. If the pipe is missing it says "Soundpad is not running" (with steps) or that the remote-control pipe cannot be reached. **Open Soundpad** starts exactly the detected `Soundpad.exe` (`C:\Program Files\Soundpad\Soundpad.exe` or the Steam copy), with no shell and no arguments. Soundpad's documentation describes no setting that switches the remote-control interface on or off, so the app does not tell you to look for one.

**Limits.**

- The sounds are **your own files**. The app does not ship, download or search for sound clips.
- The virtual cable device (for example VB-Audio Virtual Cable) must be installed. When it is missing, the Microphone and Audio routing tabs offer VB-Audio's own installer (see *Getting what a feature needs*); the app never installs it without your click. In Discord or a game, choose "CABLE Output (VB-Audio Virtual Cable)" as the microphone to let the cable carry your voice and the sounds.
- A file is decoded to raw samples in memory when it first plays: files over 150 MB are refused, and the player keeps about 600 MB of decoded audio at most.
- Playback, device routing and ducking were covered by tests against a fake audio backend and the fake microphone engine (real pipes, no audio) and by safe-mode runs that play nothing; how it sounds on your real cable and headphones, and whether your real engine lowers smoothly, is for you to hear. Real audio devices were not exercised by the build that added the Audio page.
- Ducking changes the engine's loudness number in steps of about 40 ms; it is a level change, not a mixer: it cannot make your voice duck by the sound's own level (no side-chain).
- Safe mode: hotkeys are not registered, Soundpad is not contacted and **Open Soundpad** is refused.

### Tools

The **Tools** page (wrench icon) has four built-in tools (disk cleaner, space viewer, memory, startup) and three launcher cards. It runs in the normal app, without admin rights, and has its own data file (`tools.json`, version 1, holding only the clean-up log), so it does not touch `data.json`.

![Disk cleaner](docs/screenshots/tools-cleaner.png)

| | |
|---|---|
| ![Space viewer](docs/screenshots/tools-space-treemap.png) | ![Memory](docs/screenshots/tools-memory.png) |
| ![Confirm dialog](docs/screenshots/tools-cleaner-confirm.png) | ![Installed tools](docs/screenshots/tools-launchers.png) |

**Disk cleaner.** It looks at a fixed list of junk locations and nothing else:

| Place | Notes |
|---|---|
| Your Temp folder | Split into "older than 7 days" (the only thing ticked by default) and "last 7 days". |
| `C:\Windows\Temp`, Windows Update download cache, system error reports | Listed for size only. Cleaning them needs administrator rights, so the page says "Needs admin" and does not offer them. |
| Windows internet cache, Explorer thumbnail cache (`thumbcache_*.db`), your error reports, `%LOCALAPPDATA%\CrashDumps` | Per-user, cleanable. |
| DirectX, NVIDIA and AMD shader caches | Labelled "rebuilt when games start". |
| Chrome, Edge and Firefox | Only the `Cache`, `Code Cache`, `GPUCache` (Chrome/Edge) and `cache2` (Firefox) folders of each profile. Cookies, history and logins are never read. |
| Recycle Bin | Size is read with `SHQueryRecycleBin`; it is emptied only by its own button and its own confirmation. |

- Nothing is deleted until you tick it, click **Clean ticked** and confirm a dialog that states the exact file count and size. The main process re-checks that the count and size still match the scan and refuses otherwise.
- **Delete for good or Recycle Bin, chosen per run in the confirmation.** Temp files, caches, crash dumps and shader caches are rebuilt by the apps that use them, so sending tens of thousands of them to the Recycle Bin one by one is slow and fills it with junk. The dialog therefore preselects **Delete for good (fast, recommended for temp files and caches)** for those, and offers **Move to the Recycle Bin (slower, can be undone)**. A category that is not clearly regenerable junk (your error reports) preselects the Recycle Bin, and the dialog says so. The dialog states which of the two will happen with the exact count and size. Deleting for good removes up to 16 files at the same time; the Recycle Bin path moves up to 4 at a time (`shell.trashItem`). In the Recycle Bin mode a file of 2 GB or more is too big for it and is deleted for good, and if Windows refuses to move a smaller file that file is deleted for good instead (your choice, 2026-10-12); the confirmation and the result both say so. A file that is in use fails both ways and is skipped and reported.
- **Progress and Cancel.** While a clean-up runs the page shows a progress card: files done of the total, bytes freed, a percent bar, the folder being worked on, elapsed time and, once there are enough samples (50 files and 2 seconds), a rough time left. **Clean ticked** and **Scan again** are disabled with the reason. **Cancel** stops between files (a file is either removed completely or not touched) and the result says "Removed N files (X). Stopped early; M files left." Leaving the tab and coming back shows the running state again (the main process keeps it and the page asks for it), and a clean-up that ended while you were away shows its result. A second click while one runs is never an error: the page just shows the running clean-up. Every safety check (allow-list, real-path check, plain-file check, in-use skip, the count and size re-check) applies in both modes.

| | |
|---|---|
| ![Progress](docs/screenshots/tools-clean-progress.png) | ![Confirmation with the choice](docs/screenshots/tools-clean-progress-confirm.png) |
| ![Stopped early](docs/screenshots/tools-clean-progress-stopped.png) | |
- Files in use are skipped and listed with the reason. Every deletion is logged to `tools.json`, and **What was removed** shows it.
- The allow-list (`src/main/tools/allowlist.ts`) accepts a path only when it is strictly inside one of the folders above. It refuses `..`, UNC and device paths, alternate data streams, trailing dots and spaces, reserved device names and look-alike sibling folders, folds case for ASCII only, and asks Windows for the real path of each file right before touching it: a short name, junction or symbolic link that leads outside the folder is refused. The scan never enters a link, and this app's own data folder is never listed.
- Never touched: the registry, Program Files, documents, downloads, desktop, system folders outside the list.

**Space viewer.** Pick a drive or folder and scan. It reads folders with an asynchronous pool, skips junctions and links, counts folders Windows will not open instead of failing, and keeps memory bounded: one record per folder, individual records only for files of 1 MB or more (the rest of a folder is aggregated into one "smaller files" entry that keeps its count and size). A scan of 1.2 million files retains about 5 MB in the unit test. You get a squarified treemap, a sortable table (name, size, % of the folder, file count), breadcrumbs and Back, a file-type legend, the largest files, **Open in Explorer** and **Move to Recycle Bin** (confirmed). Sizes are file sizes, not allocated space, and a hard-linked file is counted at each name. A raw NTFS master-file-table scan (what WizTree does) needs administrator rights and is not done here; the page says so.

**Memory.** A live (every 3 seconds, only while the tab is open) list of programs with working set and private bytes, plus total, available and committed memory and the system cache, read with `GetPerformanceInfo`, `GetProcessMemoryInfo` and a process snapshot through koffi (already a dependency, no new native code). **Trim selected apps** calls `EmptyWorkingSet` for the programs you ticked, on that click only. Windows already manages memory: trimming frees RAM now, but the apps may be slower for a moment while they reload; it does not raise FPS. There is no schedule, no automatic trimming and no standby-list purge, and no "boost" percentage. Never offered for trimming: Windows components and anything under the Windows folder, security and driver services, anti-cheat services (EasyAntiCheat*, BEService*, vgc, FACEIT*, ...), this app, `winws`, any game in your profiles, and any process Windows will not let a normal user inspect. The request is checked again in the main process against the live process (same PID and name) before anything is trimmed.

**Startup.** What Windows starts when you sign in, with an on/off switch for each entry, the publisher (the file's version info), the path and a plain-English impact hint.

![Startup tab](docs/screenshots/extras-startup.png)

- **Where it looks (read only):** the current user's `Run` key, the all-users `Run` keys (64-bit and 32-bit), your Startup folder and the all-users Startup folder, plus the matching `StartupApproved` keys that hold each entry's on/off state.
- **How a switch works.** It does exactly what Task Manager's *Startup apps* switch does: it writes the 12 `StartupApproved` bytes (first byte `02` = on; `03` plus the time = off). **Nothing is deleted**: the Run value, the shortcut and the program stay where they are, so the entry can always be switched back, here or in Task Manager. Only the current user's keys are written (`HKCU`).
- **All-users entries are read-only.** Changing them needs administrator rights; the page shows them with the switch disabled and says so. The admin helper is not used for this (it has no command for it); use Task Manager for those.
- **Undo.** Every change is recorded (before the registry is written) with the bytes that were there before, in `startup.json` (version 1, last 100 changes), and **Recent changes** has an *Undo* button for each. A value that did not exist is put back as "on" (which is what Windows treats a missing value as).
- **The impact hint** comes from a small built-in list of well-known programs (launchers, chat apps, cloud sync, peripheral software, wallpaper tools ...) and is a rough guide: it says "Usually high / medium / low" and that nothing was measured. A program that is not in the list says "No hint". The page never claims a start-up time.
- **The app's own entry** is marked "This app" and is never changed by itself; switching it off asks first.
- **Safe mode** shows a made-up list and keeps changes in memory; it does not read or write this PC's registry.

**Installed tools.** Cards for Wise Disk Cleaner, WizTree and Wise Memory Optimizer. Each is found through its usual folder, the Windows installed-programs registry keys, or a Start menu shortcut. Only a file whose name is exactly one of `WiseDiskCleaner.exe`, `WizTree64.exe`, `WizTree.exe`, `WiseMemoryOptimzer.exe` or `WiseMemoryOptimizer.exe`, with an absolute path that exists, is ever started, with `shell: false`, detached and without arguments. The page only sends a tool id; the path is looked up again in the main process. A tool that is not installed shows "Not installed" with its vendor.

**Safe mode.** Scanning, the space viewer, the memory list and the launcher detection read this PC; cleaning, trimming, the Recycle Bin, Explorer and launching all refuse. `GCC_TOOLS_FIXTURE=<folder>` (safe mode only) points the cleaner and the space viewer at a throwaway tree (`Local\Temp`, `Local\CrashDumps`, `Space\...` and so on) and lets them delete there directly, which is how `node scripts/tools-probe.mjs` drives the page and takes `docs/screenshots/tools-*.png`.
### Doctor, backup and diagnostics

![Doctor](docs/screenshots/doctor-checks.png)

**Doctor.** One page that reads and reports; it never fixes, installs, starts or stops anything. Every row is **PASS**, **WARN** or **FAIL** (as words, not only colour) with what was read and, when it is not a pass, **what to do**. A reader that fails (PowerShell timed out, a file is locked) is shown as a row that says so; it is never counted as a pass. The checks are pure functions of facts read by injected readers (`src/main/doctor/checks.ts`), so each rule is unit-tested.

| Row | What it actually reads |
|---|---|
| Admin helper | The helper state the app already tracks (`not-installed`, `installed`, `connected`, `error`, safe mode) and, once connected, whether it answered as elevated. The Doctor does not start the helper (starting it is a real action, not a read), so "elevated" is only known after the first use or **Settings > Admin helper > Test connection**. |
| Virtual audio cable | `Get-PnpDevice -Class AudioEndpoint -PresentOnly` names: both "CABLE Input" and "CABLE Output" must be present. |
| Microphone engine | The engine location the Audio page uses (setting, `resources\engine`, `mic-boost\dist`) and the SHA-256 of that file against the build the page was tested with. A different build is a WARN, as on the Audio page. |
| Zapret files | `winws.exe`, `WinDivert.dll`, `WinDivert64.sys`, `cygwin1.dll` in `<Settings > Zapret folder>\binaries\windows-x86_64`. |
| Zapret copy inside the app | The existing "Verify" (hashes of the app's copy against the import record). |
| Other WinDivert programs | The existing GoodbyeDPI process scan. |
| Other things that start the bypass | The existing read-only legacy scan (scheduled tasks, Startup items, Run keys, running winws). Nothing is removed. |
| FPS capture (PresentMon) | The shipped PresentMon.exe exists, its SHA-256 matches the pinned value, its signature is Valid and by Intel Corporation, and whether the admin helper is connected. |
| FPS capture card (Doctor page) | Not a check: the live state of the capture with its reason, the capture log and the **Test FPS capture** button (see [the overlay section](#overlay)). |
| Hotkeys | The status `registerHotkeys` already computes (taken by another app, or two features on one key). |
| Data files | Each of `data.json`, `mic.json`, `sounds.json`, `tools.json`, `bypass-extra.json`: read, parsed and checked against its schema; the version is shown, and a file written by a newer app is a FAIL. A page's file that does not exist yet is a PASS ("not created yet"); `data.json` missing is a FAIL. |
| Windows power plan | `powercfg /getactivescheme` (read only). Power saver is a WARN. |
| Windows Game Mode | `reg query HKCU\Software\Microsoft\GameBar /v AutoGameModeEnabled` (read only). Off is a WARN; not set means Windows' default (on). |
| Free space | `statfs` of the system drive: under 20 GB is a WARN, under 5 GB a FAIL. |

**Backup and restore.** **Back up now** asks where to save one `.gcc-backup.json` with the app's own data files (those listed above, as they are on disk). It holds no password and none of micboost's files, the helper session file (that holds a token), restore records or sound files. The file has a format name, a version, the app version, the time, every file's SHA-256 and a hash over all of it; a hand edit or damage is refused. The hash is an integrity check, not a signature.

**Restore from a backup** reads the file, refuses a newer backup format or a file written by a newer app, checks every file with the same schemas the app uses, and shows a preview: per file **Will be added / Will be replaced / Same as now** with counts before and after, and the files it will leave alone. Nothing changes until you confirm. The running app keeps its settings in memory and would write them back over a restored file, so a confirmed restore is **staged** in `restore-staged\` and applied **at the next start**, before any file is opened: each current file is first copied to `<name>.bak` (an older `.bak` is never overwritten; a newer one is `<name>.<time>.bak`), then replaced atomically. The app restarts for you (not in safe mode). A staged restore can be cancelled from the Doctor page, and if applying it fails the current files are left untouched, a dialog says why, and the staged folder is renamed `restore-staged.failed-<time>`.

**Diagnostics report.** **Save a diagnostics report** writes a text file to a place you choose: app, Electron, Node and Windows versions, every check result, and the last 200 lines of `helper.log` (the shared app and helper log, with `helper.log.1` when needed). It masks your Windows user name, your profile folder (as `%USERPROFILE%`), other profile names under `C:\Users`, the computer name, e-mail addresses, `password`/`token`/`secret`/`api_key` values, `Bearer` tokens and long hex or Base64-like strings. It is only written to that file; nothing is uploaded or sent anywhere. Read it before you share it.

**Safe mode.** The checks still read this PC. `GCC_DOCTOR_DIR=<folder>` (safe mode only) replaces the Save and Open dialogs: backups and reports are written into that folder and a restore reads `restore.gcc-backup.json` from it. Without it, safe mode refuses the dialogs like the crosshair export does.
### Hardware health (Doctor)

A **Hardware health** card on the Doctor page warns early about things that make games crash or stutter. It only reads; nothing is fixed, started or changed for you. Each item has a verdict (**OK**, **Watch**, **Act soon**, or **Not available**), what it means for games, and what you can do.

| Item | Where it is read from | Needs administrator rights? |
| --- | --- | --- |
| Drive health, wear %, temperature, read/write error counters, hours | `Get-PhysicalDisk` and `Get-StorageReliabilityCounter` | The health status does not; the wear, temperature and error counters often come back empty without it (and on drives that do not report them). The card says so. |
| Free space on the drives that hold your games (the Windows drive when no game folder is known) | The game folders the Games page already found (Steam, Epic, the folders you confirmed) and the free space of each drive | No |
| WHEA hardware errors, Kernel-Power 41 unexpected shutdowns, disk / NTFS / stornvme / storahci errors, Display 4101 graphics driver resets, last 30 days | `Get-WinEvent` on the System log, by provider name and event id (never message text, so it works in any Windows language) | No |
| Laptop battery wear | `BatteryStaticData` and `BatteryFullChargedCapacity` in `root\wmi` | No. A desktop has none: "no battery was found" |
| Board temperature (ACPI thermal zone) | `MSAcpi_ThermalZoneTemperature` in `root\wmi` | Yes. Processor and graphics temperatures need a driver or a vendor tool this app does not install, so they are not shown |

**Read-only and rate limited.** Every query is a `Get-*` or a free-space read. Each PowerShell call has a 30-second limit and the three calls run one after another. The app reads automatically at most once a day (when the Doctor is opened, or 45 seconds after the app starts when the last read is a day old). **Read again** is allowed once a minute; inside that minute it shows the stored read and says so. `GCC_HEALTH_NO_AUTO=1` turns the start-up read off.

**Honest about gaps.** A part Windows will not give, or that fails or times out, is shown as **Not available** with the reason (and "needs administrator rights" where that is the reason). It is never counted as fine and never stored as zero.

**The trend.** One reading per UTC day goes into `health.json` (at most 90 days, the oldest dropped; a second read the same day replaces the first). It keeps only the drive model name, wear %, temperature, error counters, free-space %, the four event counts and battery wear, never a serial number or a path. From it the card says things like "Samsung SSD 870 EVO 500GB: wear went from 3% to 5% in a month" (it compares with a reading about 30 days back and needs at least 7 days of history), and it treats a temperature as sustained after three warm days in a row.

**PC Black Box.** When an item moves between OK, Watch and Act soon, one `health.change` line (item, from, to, one reading) goes into the Black Box, behind its on/off switch. Nothing is written when nothing changed. A first read writes lines only for items that are not OK.

**Safe mode and tests.** `GCC_HEALTH_FIXTURE=<file>` (safe mode only) replaces the three queries with canned text (`{ storage, events, power, fail?, drives? }`, the same text the scripts print) so every verdict can be shown without touching this PC; the card then says "test data". `node scripts/health-probe.mjs` drives the card both with a fixture and with the real read-only queries.

### Restore points (Doctor, History tab)

One timeline of everything the app has changed on this PC, in `journal.json` (versioned, at most 2,000 entries / 2 MB; only old, already-restored entries are ever dropped). Each feature writes its line BEFORE it changes anything: what, the target, the value before, the value set, whether it can be undone, and the game session it belongs to. Each feature keeps its own restore path as the source of truth; the journal records how it ended.

- **Journalled:** the basic boost (power plan, priority, paused and closed apps), the advanced boost (every step), start-up toggles, refresh rate per game, DNS, screen colours (gamma) and the microphone preset per game. The overlay and crosshair are windows, not settings, so they are not journalled; starting and stopping the bypass is a process, not a changed setting.
- **Undo** always goes through the feature's own restore function, never a raw write. If the value now is no longer what the app set, the undo is refused with the three values (before / now / after) and "Restore anyway" is offered per entry.
- **Put my PC back** previews what will be restored, what changed since (left alone) and what cannot be undone (for example an app the boost closed), then restores the rest. A failure on one entry does not stop the others.
- **Persistent changes** (start-up choices, DNS, fullscreen flags) are listed in one card with their age and a Revert button.
- A change whose outcome was never written (the app stopped mid-way) is settled at the next start from the owning feature's record.
- "Save the history as text" writes a masked report (also included in the diagnostics report). `journal.json` is part of the backup. A missing journal is simply empty. If `journal.json` is damaged the app refuses to change anything until it is moved aside from the History tab, because it could not write the change down first.
- Screenshots and the probe use `GCC_RESTORE_FIXTURE=1` with `GCC_SAFE_MODE=1` (a made-up history over in-memory owners): `node scripts/restore-probe.mjs`.

### Sessions

![Sessions](docs/screenshots/sessions-page.png)

Every time a game from the Games page starts and ends, the app writes one record: the game, when it started and ended, how long it ran, **what was on** while it ran, and whether everything was **put back**.

| | |
|---|---|
| ![One session opened](docs/screenshots/sessions-detail.png) | ![Recovered after a crash](docs/screenshots/sessions-recovered.png) |

- **What is recorded.** For each session the app looks at what is on when the game starts (after its automatic steps) and again when it exits (before anything is put back) and keeps everything it saw: the bypass profile (and whether it was started for this game), game boost, gamma light and its preset, the crosshair and the overlay. This is "what was on while the game ran", not "what this game switched on": if the overlay was already on, or another game was running at the same time, it counts for both.
- **Restored.** *Restored cleanly*: every restore step worked. *Restore had problems*: a step failed, and its text is in the record (it is also on the Dashboard as "Last problem"). *Recovered at next start*: the app was killed or crashed while the game ran; the next start closed the session at the last time the app saw it running (a heartbeat written about once a minute, so up to a minute of play can be missing) and says what that start put back (gamma, boost).
- **The page.** Time per game (this week from Monday, this month from the 1st, the longest session and the number of sessions), the longest session overall, and the history with filters (game, last 7 or 30 days, restore state, what was on). A row opens to a detail with the times, the program and what was on. Games that are running now are listed under "Playing now".
- **Clear and export.** *Clear history* asks first, says how many sessions it will delete and that it cannot be undone, and never touches a game that is running. *Export as CSV* opens the Save dialog; the file (UTF-8 with a byte-order mark, CRLF line ends, one row per session, oldest first) is written where you choose. A cell that a spreadsheet would read as a formula (starting with `=`, `+`, `-` or `@`) gets a leading apostrophe.
- **Two games at once** are two sessions with their own lengths. A game with a shared or generic program name that was recognised inside its own folder is counted as played and the app applies nothing for it (the record still lists what happened to be on); one that was not recognised is not recorded at all.
- **A clock set back** while a game runs never gives a negative or invented length: the session keeps what was seen before the step back and carries a warning.
- **Frame summary (sessions.json version 2).** When the overlay was shown and the admin helper captured frames (PresentMon), the record also keeps: average FPS, the 1% low and 0.1% low (only from at least 100 / 1000 frames), the number of frame spikes and the longest frame, and the mean CPU and GPU load. All of it is empty when there was no frame data, and the detail says "No frame data for this session" instead of showing zeros. The CSV gets seven more columns for it. Files from before (version 1) are upgraded at the next start with every old session getting no summary, and a copy of the old file is kept as `sessions.json.v1.bak`.

### Bottleneck coach

| Sessions detail (GPU-bound) | Not sure (unclear) |
| --- | --- |
| ![GPU-bound](docs/screenshots/bottleneck-sessions-gpu-bound.png) | ![Unclear](docs/screenshots/bottleneck-sessions-unclear.png) |
| ![CPU main thread](docs/screenshots/bottleneck-sessions-cpu-main.png) | ![No frames captured](docs/screenshots/bottleneck-sessions-no-frames.png) |
| ![Game boost page](docs/screenshots/bottleneck-boost-card.png) | ![Dashboard line](docs/screenshots/bottleneck-dashboard-line.png) |

A **Why is my game limited?** card tells you what limited a game and what would, and would not, help. It shows in the Sessions detail of every finished session, on the **Game boost** page for the selected game (its latest finished session), and as one line on the Dashboard ("Last session (Valorant): GPU-bound").

- **What it looks at.** While the overlay is shown, once a second: the frames of the game (PresentMon), total CPU and the busiest logical processor (one extra typeperf, `\Processor Information(*)\% Processor Utility`, only while the overlay is on), GPU load, free and committed memory, disk activity (`\PhysicalDisk(_Total)\% Disk Time`), GPU and CPU temperature where readable, the GPU clock and its maximum (nvidia-smi), and the first ping target. At the end of the session the readings are classified and the verdict is kept in the session's frame summary.
- **Which seconds count.** The first 20 seconds, seconds under 10 FPS (loading, a black screen), and seconds where everything that was read is low (a menu, a launcher) are dropped. Under one minute of what is left the answer is "unclear: too short". Full confidence needs five minutes.
- **The verdicts.** GPU-bound (GPU at 93% or more with CPU headroom), CPU main-thread-bound (one logical processor near its maximum while the whole CPU is moderate and the GPU is not busy; with no per-core reading it is *inferred* from the total and the core count, and the confidence is capped), CPU-wide, memory pressure (free RAM under 8% or commit over 92%), frame-cap / V-Sync (flat frame times on a common refresh multiple while nothing is saturated), thermal / power throttled (GPU clock under 85% of its maximum while the GPU is 80 degrees or hotter; or a CPU at its limit), disk / streaming stalls (frame spikes that line up with a busy disk), network (ping or jitter poor for a third of the session and no clear hardware limit: described, no FPS claim) and **unclear**. A mixed run (half GPU-bound, half CPU-bound) and a run with mid loads is *unclear*, never a guess. The numbers that led there are shown ("GPU 97% on average, at 93% or more for 47 min; busiest CPU core up to 61%").
- **The advice.** Each verdict has a short list of suggestions with a *class* of effect (likely big / small / none), never an exact FPS number, and a list of what would **not** help ("a faster CPU will not help while you are GPU-bound"). Where GCC has the action there is a button: Game boost, show the overlay, Doctor.
- **Missing data.** A session with no frame capture says so and how to enable it (show the overlay, set up the admin helper). A verdict lists what it could not read (per-core load, GPU load, clocks, temperatures, ping) and how to get it.
- **Stored data.** `sessions.json` is now version 3: a frame summary may carry a `bottleneck` verdict (class, confidence, the evidence numbers, what was missing: about 600 bytes). Version 2 files are upgraded at the next start, every old summary getting `bottleneck: null`. The samples themselves are kept in memory only, at most 3600 per run (a longer run is merged pairwise), and are gone when the session ends.
- **Code.** The classifier is pure: `src/shared/bottleneck.ts`; the advice and wording: `src/shared/bottleneck-advice.ts`; per-core and disk counters: `src/main/overlay/core-counters.ts`; the card: `src/renderer/src/components/BottleneckCard.tsx`. Tests: `tests/bottleneck-*.test.ts`. `node scripts/bottleneck-probe.mjs` drives the cards in a safe-mode dev run with made-up sessions and saves `docs/screenshots/bottleneck-*.png`.

- **Limits.** The history keeps the last 500 sessions, so "this week" and "this month" cannot count play that fell off the end. Play time is wall-clock time between the game's program appearing and disappearing (the process list is checked every 2 seconds), so sleep or a clock moved forward counts as play. A game that was already running when the app started is timed from the app's start.

### Throttle and power-limit view

| Live (heat) | Live (power cap) | Live (idle, normal) |
| --- | --- | --- |
| ![Live thermal](docs/screenshots/throttle-live-thermal.png) | ![Live power cap](docs/screenshots/throttle-live-power-cap.png) | ![Live idle](docs/screenshots/throttle-live-idle.png) |
| ![Session: heat](docs/screenshots/throttle-sessions-thermal.png) | ![Session: battery](docs/screenshots/throttle-sessions-battery.png) | ![Session: fine](docs/screenshots/throttle-sessions-fine.png) |
| ![Game boost line](docs/screenshots/throttle-boost-line.png) | | |

A **Throttling** card explains, in plain words, why clocks fall during a game: heat, a power limit, battery or the Windows power mode, a driver or app holding the clocks, or simply nothing to do (low load, which is normal and is never shown as a problem). It is on the **Overlay** page (live, while the overlay is shown), in the **Sessions** detail (share of the session held back, the worst stretch with its time and what it was, a timeline strip) and as one line in the coach card on the **Game boost** page.

- **It extends the Bottleneck coach, it is not a second tool.** The same once-a-second readings feed both. The coach's old rule for "thermal" (clocks under 85% of maximum while hot) is gone: the coach asks the explainer (`classifyThrottle`), which uses the reported reasons first and the same clock-and-temperature inference only when the driver reports no reasons. No second poller was added: the CPU counters ride on the existing per-core typeperf, and the extra `nvidia-smi` fields are in the existing GPU query.
- **GPU (NVIDIA only).** `clocks_throttle_reasons.active` and the individual reasons (software and hardware thermal slowdown, power cap, hardware slowdown, external power brake, idle, application clocks, sync boost), plus power draw, power limit, `temperature.gpu.tlimit`, fan speed and the SM clocks. The field names differ by driver (`clocks_throttle_reasons.*` or the newer `clocks_event_reasons.*`), so `nvidia-smi --help-query-gpu` is read once and only the names the driver lists are asked for (asking for an unknown field would make the whole query fail). A field the driver does not report is shown as "not reported by this driver", never as zero or "not active". AMD and Intel GPUs get only what Windows counters give (load; temperature through LibreHardwareMonitor): the card says so.
- **CPU.** `% of Maximum Frequency`, `% Processor Performance` and `% Performance Limit` from the `Processor Information(_Total)` counter set, AC or battery (Electron's power monitor) and the active power plan name (`powercfg /getactivescheme`, read only, once a minute). "Below its maximum frequency under high load" is flagged; below maximum at low load is shown as power saving and is not counted. CPU temperature stays LibreHardwareMonitor-only, with the existing honest text.
- **Classes.** not throttled, thermal, power limit (board or cap), power saving (not a problem), battery or Windows power mode, set by an application/driver, and "clocks low, no reason reported" (often a normal voltage or reliability limit of GPU Boost). Every verdict carries its evidence numbers ("GPU at 83 C, clocks 1710 of 2520 MHz, reason: power cap"). A power cap with clocks within 10% of the maximum is "at its cap", not held back.
- **Advice is text only.** Clean dust, raise the fan curve in the vendor tool, raise the power limit if the card allows it, plug in, set Windows Power mode to Best performance. Game Control Center never changes a GPU, BIOS or power setting.
- **Stored data.** `sessions.json` is version 4: a frame summary may carry a `throttle` object (share, seconds per cause, worst stretch, 60-character timeline, evidence numbers, what was missing; about 700 bytes). Older files are upgraded at the next start, every old summary getting `throttle: null`.
- **Code.** Pure explainer: `src/shared/throttle.ts`; nvidia-smi field probe and parsing and the reader: `src/main/overlay/sensors.ts`; CPU counters: `src/main/overlay/core-counters.ts`; card: `src/renderer/src/components/ThrottleCard.tsx`. Tests: `tests/throttle-*.test.ts`. `node scripts/throttle-probe.mjs` drives the views in a safe-mode dev run with made-up readings (`GCC_THROTTLE_FIXTURE=1`, safe mode only) and saves `docs/screenshots/throttle-*.png`.
- **Limits.** The reasons are what the driver reports once a second; a short spike can fall between two reads. The CPU counters say the processor is limited but not whether by heat or power (a hot CPU is only called heat with a LibreHardwareMonitor reading). "% of Maximum Frequency" is relative to what Windows allows, so a power plan that lowers the maximum hides itself there (the plan name is shown). The total over all cores is used, so one busy core on a many-core CPU does not trigger it. Desktops report "plugged in" always. Voltage and reliability limits have no reported flag; they show as "no reason reported". Verified live on one NVIDIA desktop only.

### Frame times, refresh rate per game and notifications

| | |
|---|---|
| ![Frame-time graph](docs/screenshots/extras-frametime.png) | ![Session summary](docs/screenshots/extras-session-summary.png) |
| ![Refresh rate per game](docs/screenshots/extras-display.png) | ![Game readiness](docs/screenshots/extras-doctor-game-ready.png) |

**Frame-time graph (Overlay page).** A live graph of the last 300 frames from the same PresentMon frames the overlay's FPS comes from, with the 16.7 ms and 33.3 ms (60 and 30 FPS) lines, and underneath the average FPS, 1% low, 0.1% low, longest frame and spike count of the last 1200 frames. A spike is a frame that took over 3 times the recent average and over 20 ms. The lows show "collecting" until there are enough frames (100 and 1000). Nothing is stored by the graph; the totals of a whole play session go into the session record (see [Sessions](#sessions)). No frames means a sentence saying what is missing (a running game, the overlay shown, the admin helper), not a flat line.

**Refresh rate per game (Games page, *Display refresh rate*).** Lists the refresh rates the main display itself offers at its current resolution and colour depth (`EnumDisplaySettings` through koffi). When a game with a chosen rate starts, the app switches to it with `ChangeDisplaySettingsEx` and the `CDS_FULLSCREEN` flag, which Windows treats as temporary (the saved display settings are not written, and Windows drops it if the app ends). The request names the width, height and depth Windows just reported, so **only the refresh rate changes**, never resolution or colour depth, and only for the primary display. It is checked with `CDS_TEST` first, and a rate the display does not list is refused with a sentence. The mode from before is written to `display.json` before anything changes, and put back when the game exits, when the app quits, and at the next start if the app was closed in a crash (the history then says "The display refresh rate was put back to N Hz at the next start"). If a second game with its own rate starts while the first holds the change, the display is left alone and the first game restores it. Safe mode and the tests use an in-memory display.

**Game readiness (Doctor).** Four read-only rows: Windows *Background apps* (informational: allowed is the Windows default), the graphics driver's version and date from Windows' video controller record (more than 12 months old gives "consider updating"; NVIDIA's own number such as 560.94 is worked out from Windows' version string; nothing is downloaded), the main display's current refresh rate against the highest it offers, and, for each game on the Games page, its *Settings > Graphics* preference (`HKCU\Software\Microsoft\DirectX\UserGpuPreferences`, matched by file name; it warns only on a PC with two graphics adapters where a game is set to power saving). Nothing is changed.

**Notification centre (bell in the title bar).** The last 50 events the app already tells you about elsewhere: a restore that was not clean, the admin helper going away and coming back, a clean-up that finished, a boost that was applied, background problems and the toasts. A number on the bell counts the unread ones; the panel marks one or all as read and clears the list. The same event inside 10 minutes is kept once. It is kept in `notifications.json` (version 1) and never leaves this PC.

### PC Black Box

One private, append-only timeline of what happened on this PC while you played. It is a folder of plain text files, `%LOCALAPPDATA%\PCBlackBox\events-YYYY-MM-DD.ndjson` (one file per UTC day), that Game Control Center and, later, Vex both write to. It is a **file format and a small library**, not a service: nothing runs in the background, there is no daemon, no network and no timer.

- **What is recorded.** Eleven kinds, a closed and versioned list: game start and stop, a change made and put back, a network doctor or DNS benchmark verdict, a hitch or a throttled program (the Lag detective and Throttle view will write these when they merge; nothing in this version emits them), an OS build / graphics driver / app version change noticed at start, a finished download and sleeping tabs (Vex), and a note. A line is small (`{v, id, t, src, kind, game?, sessionId?, data, ref?}`, under 4 KB).
- **One source of truth.** Where another file already owns the facts, the line only points at it. A game start/stop carries the session id of `sessions.json`, a change carries the entry id of `journal.json`, a notice carries its id in `notifications.json`. The frame summary, the bottleneck verdict and the before/after values are **not** copied. Network verdicts have no other home (`netq.json` keeps settings only), so those lines are the record.
- **The Timeline** is at the bottom of the Sessions page: newest first, filtered by day, game and kind. A row that points into the history says so ("Show this session", "Open the change history") and takes you there.
- **Settings > PC Black Box**: the switch (on by default), how long to keep events (default 90 days or 200 MB, oldest days go first), Open the folder, and Clear the Black Box (asks first; the play history and the change history are not touched).
- **Doctor and backup.** The Doctor has a row (on/off, size, a write problem). The diagnostics report carries counts and the latest kinds and times, never event payloads. A backup holds `blackbox.json` (the switch and retention) only; events are never part of a backup.
- **Privacy.** Local only: no network, no screen or keystroke capture, no web page content, no URLs and no paths beyond file names (both are removed before a line is written). You can delete the folder at any time. In safe mode and in tests `PCBB_DIR` points elsewhere (safe mode without it uses a folder inside the data folder, never the real one).
- **For Vex.** `node scripts/export-pcbb.mjs <folder>` writes `pcbb.cjs`, `pcbb.d.ts` and the library's README (format, atomicity limits, retention, examples). The library's source and README are in `src/shared/pcbb`.

![Timeline](docs/screenshots/blackbox-timeline.png)

| ![Settings](docs/screenshots/blackbox-settings.png) | ![Clear](docs/screenshots/blackbox-clear-confirm.png) |
|---|---|

### Quick actions

![Quick actions](docs/screenshots/sessions-quick-strip.png)

The Dashboard has a strip of the things the app already does, each with its current state, one button and its hotkey. The tray menu already had the same actions with their state; it now also shows the hotkey beside an item. Nothing new can be done from here that a page could not do: the buttons, the hotkeys and the tray call the same code.

| Action | What the button does | Hotkey |
|---|---|---|
| Bypass | Starts the chosen bypass profile (first profile unless you choose another in the strip), or stops the app's own winws. Not offered while a winws started outside the app runs, or in safe mode. | new (Settings) |
| Restore boost | Puts a running game boost back now. Only while a boost is active. | new (Settings) |
| Gamma light | Turns the gamma light on or off. | the existing gamma hotkey |
| Crosshair | Shows or hides the default crosshair. | the existing crosshair hotkey |
| Overlay | Shows or hides the stats overlay. | the existing overlay hotkey |
| Stop all sounds | Stops every sound. | the "Stop all" hotkey on the Audio page (Hotkeys tab) |
| Microphone | Starts or stops the microphone engine. Only listed when the engine file exists. | new (Settings) |

- **New hotkeys.** Three optional hotkeys (bypass, restore boost, microphone) are set in Settings > Hotkeys and saved in `quick.json`. They use the same rules as the Sounds hotkeys: a key Windows or every program owns (Alt+F4, Ctrl+C/V/X/A/Z/Y, anything with the Windows key) is refused, and so is a key the overlay, gamma, crosshair, a sound or another quick action already uses, each time with the reason. When Windows refuses a key because another app has it, the strip and Settings say "already taken by another app" for that key only; the others keep working. A press that fails (for example the bypass without the admin helper) is shown as the Dashboard's "Last problem".
- **The sounds and the crosshair.** A sound can no longer be given the crosshair hotkey or a quick-action key (before, Windows simply refused it later).
- **Limits.** Safe mode registers no hotkey at all, so "taken by another app" was only exercised by unit tests with a fake Windows registration, not live. The microphone action calls the real engine start, so the probe never clicks it.

### Anti-cheat gate and risky-driver scan

![Anti-cheat section of a game](docs/screenshots/acgate-game.png)
![Library detail](docs/screenshots/acgate-library.png)
![Doctor rows](docs/screenshots/acgate-doctor.png)

- **What it shows.** For each game: "Anti-cheat: <name>, kernel-level" and, per Control Center feature (overlay window, crosshair window, boost priority/cores/efficiency mode, boost suspending apps, bypass, gamma, microphone engine, refresh rate), one of three labels: "documented as OK", "documented as risky", "not documented", with the source and the day it was reviewed. Evidence comes from the game's research data (`antiCheat.gccConcerns`, still the data the Library shows) and the bundled table `resources/anti-cheat-table.json` (versioned, with a review date). "Not documented" means no source says either way; it is never a statement that something is fine.
- **The gate (Games page > Anti-cheat).** Per game: "Warn me" (default; also what a data file without the setting means), "Block risky actions for this game" or "Off". It only looks at games with a kernel-level anti-cheat. Warn shows a notice whose click, or the "Skip risky actions this session" button, skips what is documented as risky for the rest of the run and puts back what already started through the same paths the game's exit uses. Block skips those actions by themselves and says which in a notification and in the session record. The game is never stopped or delayed; the app sees a game when its program appears (within a couple of seconds), so "before it starts" means "as soon as it is seen". Manual boost previews and the advanced boost honor the skips too; hotkeys you press yourself are not blocked.
- **Stop the bypass before this game.** A per-game switch. When the game is seen and the bypass is running, it is stopped through the bypass's own stop path, and not started for that game.
- **Risky-driver scan (Doctor > Game readiness, and at the start of such a game).** Read-only: installed drivers and running tools matched against the table (WinDivert via Zapret or GoodbyeDPI, WinRing0, MSI Afterburner's RTCore driver, RTSS hooks, Cheat Engine, Process Hacker / System Informer) plus test-signing mode (`bcdedit /enum {current}`), Secure Boot and the vulnerable-driver block list. Each row says why it matters, for which anti-cheats, and what this app does about it. Nothing is loaded, stopped or elevated; `bcdedit` needs an admin session, so on a normal session the test-signing row says "Not checked" with the reason.
- **Limits.** The table is documentation drafted from general knowledge of the vendors' public pages and not re-verified by the app; it is not proof and not a promise either way. The "documented as OK" label exists but the table currently has no OK line, because none could be sourced. A game with no preset is "not documented". The older per-section concern notices in the Library detail still read the same research data.

### Battery (wireless headset and mouse)

![Battery page](docs/screenshots/battery-page.png)

- **What it shows.** For each wireless device: the level, whether it charges, an estimate of the hours of use left, and a chart of the last 24 hours or 7 days (move the pointer over it for the level at a time). A device that is off, asleep or not plugged in keeps its last level and says when it was read. The levels are also in the tray icon's tooltip and menu.
- **Devices.** SteelSeries Arctis Nova 5 (2.4 GHz receiver `1038:2232`) and Wraith W1 / W1 Freestyle (receiver `093A:522C`, cable `093A:622C`). Both were checked on the real devices through the receiver; the W1 on its cable follows the same protocol but was not tried. Adding a device is one reader in `src/main/battery/drivers.ts`.
- **How it reads.** Read-only, over USB HID through koffi (`src/main/battery/hid-win.ts`; nothing blocks the main process). A round runs every 10 seconds, and at once when a device reports a change or when a receiver or charging cable is plugged in or pulled out (the list of plugged-in devices is looked at every 2 seconds, which takes under a millisecond). The headset is asked at each round with the status query its own software sends (`00 B0`, as documented by [HeadsetControl](https://github.com/Sapd/HeadsetControl)). The mouse sends its status by itself every 6 seconds while it is being moved and stops within seconds of lying still, so its collection is kept open and listened to all the time; when it stays quiet it is asked the way Wraith's driver does (as documented by [HaloBattery](https://github.com/HeyOkay/HaloBattery)): once after it is plugged in, then every five minutes on its receiver and every minute on its cable. A cable that is pulled out is passed on as "not charging any more" at once. Because silence is normal for a mouse nobody touched for a moment, a device stays shown as on for five minutes after its last level and only then reads "Asleep or switched off". Other mice share the W1's USB ids, so a device must first name itself a W1. No setting is ever written to a device.
- **On the taskbar.** An icon and the level for each plugged-in device, just left of the clock's icons (a green bolt while it charges, red at or below your low line, faint with its last level while it is asleep or off). It is a small window of the app's own placed over the taskbar: transparent, never focused, and clicks go through it to the taskbar; nothing is put inside Explorer. A click on the taskbar puts the taskbar above every always-on-top window, so a 0.3-second timer puts the bar back on top (it can vanish for that long after such a click), follows the taskbar when its icons move, uses dark text on a light taskbar, and hides the bar while a game or a video fills the screen. Primary taskbar only, horizontal only. Switch: Battery > Notices > "Show the levels on the taskbar". Code: `src/main/battery/taskbar-bar.ts` (logic, tested with a fake window), `taskbar-win.ts` (the Windows calls), `src/renderer/taskbar.html`.
- **Time left.** Learned from how fast the level drops while the device is in use: only stretches where it was on, on battery and read at least every 15 minutes count, over the last 30 hours of use. A drop while the PC was off (the headset used on a console) is left out, because its time is not known. Until an hour of use and a 3% drop were seen, the page says it is still learning.
- **Notices.** A Windows notification (also kept in the notification centre) when a level reaches the line you pick (10, 15, 20 or 30%), once more at 5%, and optionally when a device is fully charged. Each comes once per crossing; a click opens the page.
- **Stored data.** `battery.json` (its own version): the settings and up to 14 days of history per device. It is part of the Doctor's backup.
- **Safe mode and tests.** Safe mode asks no device. `GCC_BATTERY_FIXTURE=<file>` (safe mode only) shows made-up devices from `{ "readings": [...] }`, read again at every round; `GCC_BATTERY_POLL_MS` shortens the round for probes. `node scripts/battery-probe.mjs` drives the page that way and takes `docs/screenshots/battery-*.png`.
- **Idea and credit.** The feature follows [ZETX BATTERY](https://github.com/wolkansezer/ZETX-BATTERY) (MIT), which shows such levels next to the Windows clock. No code was taken from it.

## Limits and honesty notes

- **FPS.** The only FPS source is [PresentMon](https://github.com/GameTechDev/PresentMon) 2.x. It reads Windows' own ETW frame events. It needs admin rights, so it runs through the helper from a verified copy (see the helper table). Without the helper the overlay says "set up helper first". The FPS path has been unit tested (CSV lines with the 2.x header, frame statistics, the hash and signature gate, the capture lifecycle with a fake helper); a real ETW capture needs the elevated helper and a game, and has not been run against one. What was checked against the real PresentMon 2.6.0 file: its `--help` (every flag used here is listed) and the column names in its binary (`Application`, `ProcessID`, `SwapChainAddress` and `FrameTime` in the 2.x CSV; the 1.x name is spelled `msBetweenPresents`). The diagnostics on the Doctor and Overlay pages exist so that the first real run says exactly where it stopped. Exclusive-fullscreen games, and games that do not present through DXGI or Vulkan, give no frames. PresentMon's Authenticode certificate expires 2027-08-02; the signature stays valid through its timestamp.
- **PresentMon licence.** `resources\presentmon\PresentMon.exe` is Intel's PresentMon 2.6.0 (MIT licence), unmodified; source, SHA-256 and signer are in `resources\presentmon\NOTICE.txt`. The full licence text has not been re-verified here and should be confirmed (and included) before a public release.
- **Anti-cheat.** Nothing is injected into any game. There are no hooks and no DLLs, and the app does not read or write game memory. The overlay is a separate window on the desktop. The only things the app does to a game process are look up its PID and, when the boost is on, change its priority class.
- **Temperatures.** Windows does not give normal apps the CPU temperature. The app reads it from LibreHardwareMonitor's WMI namespace when LibreHardwareMonitor is running, and shows "n/a" otherwise. GPU load and temperature come from `nvidia-smi` (NVIDIA only). CPU load comes from systeminformation.
- **One display.** Gamma changes the primary display only.
- **Hotkeys.** If another app already uses a hotkey, the app shows that instead of failing silently.
- **Doctor.** It reads only, and a PASS means "this reading looked right at this moment", not that a feature works end to end. "Elevated" is known only while the helper is connected. The cable check looks for VB-Audio's endpoint names; another virtual cable product is reported as missing. Game Mode is read from the current user's registry only.
- **Advanced boost.** Evidence labels are the author's reading of public measurements and Microsoft's documentation, not a guarantee for this PC; the Compare panel is the way to check. See [Advanced game boost](#advanced-game-boost) for what is and is not verified.
- **Backup.** It covers the app's own JSON data files only: not the sound files in `sounds\files`, not the app's Zapret copy (import it again), not `mic-engine.json` (the app rewrites it) and not micboost's own settings. A restored `bypass-extra.json` describes an import that has to exist on that PC. The hash catches damage, not a forged file; a forged file still has to pass the same schemas.
- **Diagnostics masking.** It is pattern based and errs on hiding too much. It cannot know every private word: a short user name (under 3 letters) is not replaced as a word (the profile folder path still is), and a profile name with a space under `C:\Users` is only masked up to the space.
- **Sessions.** Play time is the time the game's program was seen running, in 2-second steps; it does not know whether you were in a menu, paused or asleep. A crash costs at most about a minute of the last session. Nothing in the history is sent anywhere.
- **PC Black Box.** Appends are one write call per line without a lock. That is atomic for short lines on a local NTFS volume (two processes appending 5,000 lines each were checked), and is not promised on network shares, cloud-synced folders, FAT or when the OS completes a write only partly: such a torn line is skipped by readers and the next writer starts a fresh row. A failed append is reported once per run and never blocks a game. The GPU driver version is read once at start with one PowerShell call (not in safe mode), so it is unit-tested and not exercised in the probe. `perf.hitch` and `perf.throttle` have a schema but no emitter yet. Game "applied" lists only what was on at the start; later changes appear as their own change lines. Unknown kinds from a newer writer are kept and shown as such.
- **Crosshair.** It is a window, not part of the game's picture: exclusive fullscreen may hide it, and some games, anti-cheats and tournaments forbid crosshair overlays whatever the technique. The research data lists no overlay concern for most games but says "not documented" for most anti-cheats; that is not a permission. Check the game's rules.
- **Network quality.** There is no per-game in-session packet capture: the monitor probes the servers you type, with a TCP connect or a ping, and cannot see the loss or the delay of your game's own packets. A server that ignores ping and has no open TCP port cannot be measured. `ping.exe` prints whole milliseconds. TCP "loss" is lost connection set-up packets. The monitor's rolling window is in memory only; the ISP evidence log keeps only per-minute summaries. The verdict limits are rules of thumb for fast online games, not a guarantee. The unit tests cover the maths, verdicts, ping parsing (English, French, Russian, Turkish, German, Chinese) and the DNS benchmark against a fake resolver and a loopback UDP DNS server; the page was driven against loopback fakes only, so how the numbers look on your real line is for you to see. Probes to public servers happen only on your click (benchmark, doctor) or while you are looking at the Quality tab (or have turned on monitoring while a game runs).
- **ISP report and route check.** The evidence exists only for times the Quality monitor was measuring (its tab open, or "monitor while a game runs" with a game running); a gap means nothing was measured, not that all was well, and the report says so. The probes are TCP connect timings and pings from one PC, so they include your Wi-Fi, cables and router, not only your provider; the home-network checks in the report help tell them apart, they do not prove it. Loss is probe loss, not your game's packets. tracert's 3 probes per hop are weak evidence (the app calls one lost probe a suspicion); pathping's 25 are better but still a sample. Mid-route routers rate-limit ICMP, which is why only a persistent tail counts. Zones (home / provider / internet) are guessed from address ranges and can be wrong (a provider-owned modem in your house reads as "home"; some providers use ordinary public addresses inside their network, and the first two public hops are assumed to be theirs). The lag detective's per-session ping incidents are not copied into the log; the log is built only from the monitor so there is one measurement source. The report is evidence from your PC, not a certified measurement. The unit tests cover the parsers (English, German, Russian samples and garbage), the verdict rules, address classes, retention, migration refusal, report content and masking; the route check was driven live only against canned output, and one real `tracert -d 127.0.0.1` was read by the same parser, so how a real multi-hop trace on your line prints is untested here.

## Data

Everything is stored in `%APPDATA%\game-control-center\`:

| File | What it holds |
|---|---|
| `mic.json`, `mic-engine.json` | The Audio page's microphone: its own record (version 1: start-up options, last known settings, a preset per game, the settings kept while a game's preset is on) and the settings file handed to the engine. Never micboost's own files. Files from before per-game presets read with none chosen (no migration needed). |
| `data.json` | Settings, bypass profiles, games, the Library's confirmed program names and your saved crosshairs (version 3). It is validated with zod. If it cannot be read, the app asks whether to quit or to keep a copy and start fresh. It never overwrites the file silently. |
| `data.json.v1.bak`, `data.json.v2.bak` | The older file, copied byte for byte the first time a newer app upgraded `data.json` (version 1 before the library, version 2 before the crosshair section). A second backup of the same version is kept as `data.json.v<N>-<time>.bak`. Going back to an older app means putting that file back as `data.json`. |
| `bypass-extra.json` | The Zapret-in-the-app data, in its own file and version (1): what was imported (files, SHA-256, where from), the last 10 hostlist edits for undo, and the profile chosen for sign-in autostart. |
| `tools.json` | The Tools page's own record (version 1): the clean-up log shown under **What was removed**. It does not touch `data.json`. |
| `zapret\` | The app's own copy of winws.exe, WinDivert, cygwin1.dll and the hostlists (`binaries\windows-x86_64`), plus `NOTICE.txt`. |
| `sounds.json` | The Audio page's soundboard: the sound list (with each sound's path, volume, hotkey, trim, colour, route and favourite flag), categories (with colours) and the sound settings (outputs, ducking amount and speed). Files from before routing, favourites, colours and ducking amounts read with the defaults (no migration needed); the file keeps its name and version. It has its **own version** (1) and its own validation and never touches `data.json`. If it cannot be read, or was written by a newer app, the page says so, nothing is overwritten, and you can choose "Keep a copy and start fresh" (the old file is renamed `sounds.json.broken-<time>`). |
| `mixer.json` | The Audio page's App volumes tab: a rule per game (program file names with a volume 0 to 100 and/or a mute; at most 100 games, 20 lines each) and `held`: the exact volume and mute each changed app had before GCC changed it, written before the change so a crash is repaired at the next start (at most 200). It has its **own version** (1), is validated and bounded, never touches `data.json`, and a file that cannot be read or was written by a newer app is left untouched and the tab says so. |
| `sounds\files\` | The app's own copies of sounds you chose to copy in. |
| `netq.json` | The network quality tooling, with its **own version** (1) and its own validation: the monitor targets, the servers you typed per game and the "monitor while a game runs" setting. It never touches `data.json`. If it cannot be read, or was written by a newer app, the Network page says so and nothing is overwritten. |
| `blackbox.json` | The PC Black Box's settings (see [PC Black Box](#pc-black-box)): on/off, days and megabytes kept. Its **own version** (1). The events themselves are NOT here: they are in `%LOCALAPPDATA%\PCBlackBox\` (`events-YYYY-MM-DD.ndjson`, plus `state-gcc.json`, the small OS/driver/version baseline), shared with Vex. |
| `isp-evidence.json` | The ISP evidence log, with its **own version** (1) and validation: the retention choice (7 to 90 days), at most 5000 problem minutes (time, target, loss, 95th percentile, jitter, average, sample counts) and per-day counts of measured and problem minutes. Lives next to `netq.json` so a damaged log never takes your targets with it; a file that cannot be read or is newer than the app is reported and not overwritten. It is part of the Doctor's data-file check and of the backup. |
| `sessions.json` | Play-session history (see [Sessions](#sessions)): the last 500 finished sessions (with their frame summary when there was one) and the games running right now (for crash recovery). Its **own version** (2; `sessions.json.v1.bak` is the copy made when version 1 was upgraded) and its own validation; it never touches `data.json`. A file that cannot be read, or was written by a newer app, is not overwritten: the Sessions page says so and offers "Keep a copy and start fresh" (the old file is renamed `sessions.json.broken-<time>`). |
| `diary.json` | The Play diary (see [Play diary](#play-diary)): your one-line notes, tags and 1-5 feel per session, plus the few facts read when a session started (driver, refresh rate, power plan, boost preset). At most 2,000 entries, a note at most 280 characters. Its **own version** (1); never part of `sessions.json`. A damaged or newer file is handled like `sessions.json`. The Doctor lists it and its backup includes it. |
| `health.json` | The Hardware health card's daily trend (see [Hardware health](#hardware-health-doctor)): the last read's items, the verdict per item (to tell what changed) and at most 90 daily readings (drive wear and temperature by model name, free space %, event counts, battery wear). Its **own version** (1) and validation; a damaged file is not overwritten and a newer one is refused. The Doctor lists it and its backup includes it. |
| `runcards.json` | The Run Cards you imported (see [Run Card and Friend exchange](#run-card-and-friend-exchange)): at most 50, each with its hash. Its **own version** (1), same handling of a damaged or newer file as `sessions.json`. The Doctor lists it and its backup includes it. |
| `coach.json` | The local AI coach: only the name of the model you chose (`{ "version": 1, "model": null }` while it is off). Its **own version** (1), same handling of a damaged or newer file as `sessions.json`. The Doctor lists it and its backup includes it. |
| `storage-history.json` | The storage chat's compact scan totals (see [Storage chat](#storage-chat-tools--space-viewer)): bytes per category and file type, free space and time for at most 30 scans, never a file or folder name. Its **own version** (1), same handling of a damaged or newer file as `sessions.json`. The Doctor lists it and its backup includes it. |
| `scenes.json` | Your scenes (see [Scenes](#scenes)): at most 30 scenes of at most 40 steps, which game has which scene, and which scene is on right now. Its **own version** (1), same handling of a damaged or newer file as `sessions.json`. The Doctor lists it and its backup includes it; it is never in `data.json`. |
| `saferun.json` | The runs of Safe Run (see [Safe Run](#safe-run)): at most 20, each with its file name, SHA-256, options and a one-line result. Its **own version** (1), same handling of a damaged or newer file as `sessions.json`. The recorded results live in `saferun<id>
esults`. The Doctor lists it and its backup includes it. |
| `startup.json` | The Startup tab's change history (see [Tools](#tools)): the last 100 on/off changes with the bytes that were there before, for undo. Its **own version** (1), same handling of a damaged or newer file as `sessions.json`. |
| `conductor.json` | The Game Conductor (see [Game Conductor](#game-conductor)): per game, the steps switched off, the order of the movable steps and the record of the last run. Its **own version** (1). |
| `display.json` | The refresh rate chosen per game and, while a game holds a change, the display mode from before it (so a crash can be undone at the next start). Its **own version** (1). |
| `notifications.json` | The notification centre: the last 50 notices and whether each was read. Its **own version** (1). |
| `quick.json` | The quick actions' own settings (see [Quick actions](#quick-actions)): the three new hotkeys and the bypass profile the strip starts. Its **own version** (1), same handling of a damaged or newer file as `sessions.json`. |
| `voice.json` | Voice commands (Settings > Voice commands): off by default, mode (press a key or wake phrase), the push key, the wake phrase and the sureness threshold. Own version (1). Holds settings only; what was heard is kept in memory for the open window and never written. |
| `battery.json` | The Battery page (see [Battery](#battery-wireless-headset-and-mouse)), with its **own version** (2; version 1 had no taskbar switch and is upgraded at the next start, with a `.v1.bak` copy): the reading switch, the taskbar switch, the low-battery line and the two notice switches, and per device its name and up to 14 days of level history (at most 4000 points). |
| `gamma-restore.json`, `boost-session.json`, `dns-snapshot.json` | Restore records. They exist only while something is changed. |
| `boost2.json` | The advanced boost's switches per game, the ticked background apps and the last seen game path. Own version (1). |
| `guide.json` | The getting-started help (see [How to use the Game boost page](#how-to-use-the-game-boost-page)): whether the checklist is open, which tour you have seen, and the Dashboard's Set up card (skipped steps, closed, overlay seen on). Its **own version** (1), same handling of a damaged or newer file as `sessions.json`. The Doctor lists it and its backup includes it. |
| `boost2-session.json` | The advanced boost's restore record (each item holds the value that was there before). Exists only while something is changed. |
| `boost-compare.json` | The A/B runs (10-second block means per metric, what was on). Own schema and version (1). |
| `autotune.json` | Auto-tune per game: switch, mode, the seed, per tweak the session summaries of the on and off arms (bounded: at most 20 per arm, 60 log lines, 60 games), the decision with its reason and the owner's override. Own schema, migration table and version (1); same handling of a damaged or newer file as `sessions.json`. The Doctor lists it and its backup includes it. |
| `helper.log`, `helper.log.1` | What the helper and the app's helper connection did, with error codes. The helper has no window, so this is where its failures go. |
| `electron\` | Chromium caches. |
| `*.bak`, `restore-staged\` | A `.bak` of each file a restore replaced, and (only until the next start) the files a confirmed restore is going to put in place. See [Doctor, backup and diagnostics](#doctor-backup-and-diagnostics). |

## Code map

| Path | What is there |
|---|---|
| `src/shared` | The app name, zod schemas, shared types, the IPC contract and the gamma curve math. `crosshair-*.ts` hold the crosshair schema, stock presets, geometry and window-bounds maths, share codes and the in-game helpers (CS2, VALORANT). `preset-schema.ts` is the game preset schema; `library.ts` is the Library's search, program-name, label and profile-building logic; `weak-names.ts` holds the weak (shared or generic) program-name rules. |
| `src/main` | The app's main process: `controller.ts` (what happens when games start and exit), the managers (bypass, helper connection, ping), `ipc.ts` (allow-list, trusted-sender check, argument validation), windows, tray and hotkeys. |
| `src/main/crosshair` | The crosshair service: what shows, on which display, and when (tested with a fake window and displays). |
| `src/main/battery`, `src/shared/battery.ts`, `src/renderer/src/pages/Battery.tsx` | The Battery page: `battery.ts` (reading a device's reply, the history, the time-left estimate, when a notice is due; pure and tested), `hid-win.ts` (USB HID through koffi, non-blocking), `drivers.ts` (one reader per device family, tested against a fake device), `service.ts` (the 30-second round, `battery.json`, notices), `fixture.ts` (made-up devices for safe mode). Registered at the places marked `// battery`. |
| `src/main/audio`, `src/shared/audio-*.ts`, `src/renderer/src/pages/Audio` | The Audio page: the hub that connects the microphone and the soundboard (ducking, a preset per game, Test my mic; per-app volume rules in `src/main/mixer`), the pure rules (`audio-duck.ts` the ramp, `audio-test.ts` the verdict, `audio-hub.ts` tabs, old page ids, routes, normalising) and the page's tabs. Registered at the places marked `// audio: begin` / `// audio: end`. |
| `src/main/mic` | The Microphone engine: engine discovery and SHA-256 check, the child-process manager and its JSON protocol, the settings store (`mic.json`), the tray entries and the service behind the `mic:*` IPC handlers. `src/shared/mic.ts` holds its types and presets. |
| `src/main/library` | Loads the presets, reads Steam's VDF/ACF files and the other launchers' manifests, lists program files, and builds profiles from ticked choices. |
| `src/main/netq`, `src/shared/netq.ts`, `src/renderer/src/pages/netq` | Network quality: `stats.ts` (percentiles, jitter, loss, verdict), `probes.ts` (ping.exe parsing and TCP connect timing), `monitor.ts` (the rolling-window monitor and its demand rules), `dns-bench.ts`, `doctor.ts` (checks and advice), `store.ts` (`netq.json`), `service.ts`, `fixture.ts` (loopback test fixture, safe mode only; also the canned route output), and for the ISP report: `isp-store.ts` (`isp-evidence.json`, per-minute rules, retention), `route.ts` (tracert / pathping parsing, address classes, verdict, the one spawned process), `isp-report.ts` (the document and its masking), `isp-service.ts`, `isp-handlers.ts`, `src/shared/isp.ts`, `pages/netq/IspReport.tsx`. The tabs are on the Network page; the switch is also in Settings. Registered at the places marked `// netq: begin` / `// netq: end`. |
| `src/main/boost2/tune-*.ts`, `src/shared/autotune.ts`, `src/renderer/src/pages/AutoTune.tsx` | Auto-tune: `tune-logic.ts` (schedule, steady-state filter, decision), `tune-service.ts` (files, game start / exit hooks, log), the schema and rules in `src/shared/autotune.ts`. Registered at the places marked `// tune: begin` / `// tune: end`. |
| `src/main/boost2`, `src/shared/boost2.ts`, `src/renderer/src/pages/Boost2.tsx` | The advanced boost: `logic.ts` (parsers, topology, the allow-list and the plan), `executor.ts` (snapshot-first apply and restore), `real-ops.ts` (reg.exe, powercfg, native calls), `compare.ts` (recorder and statistics), `service.ts` (files, crash recovery, IPC). The catalog, presets and file schemas are in `src/shared/boost2.ts`. Registered at the places marked `// boost2: begin` / `// boost2: end`. |
| `src/main/tools` | The Tools page: the path allow-list, the cleaner, the space scanner and tree, the memory list and trim, the launcher detection, the `tools.json` store, and the `tools:*` IPC handlers. `src/shared/tools.ts` and `src/shared/treemap.ts` hold its types and the squarified treemap. |
| `resources/game-presets` | One JSON file per game and `index.json` (see [Game library](#game-library)). |
| `src/helper` | The elevated helper: its argument parsing and command handlers, and `standalone.ts` (the `--start-bypass` sign-in mode). |
| `src/main/zapret` | Zapret in the app: `bundle.ts` (import with hash confirmation), `hostlist.ts` (editor and undo), `autostart.ts` (the sign-in task), `legacy.ts` (the read-only other-starters scan), `extra-store.ts` (`bypass-extra.json`), `service.ts` (the IPC glue). |
| `src/main/sounds`, `src/shared/sound*.ts`, `src/shared/soundpad.ts`, `src/renderer/src/pages/Sounds` | The soundboard: library file, hotkeys, hidden player window, Soundpad bridge, and the soundboard views that the Audio page shows. Registered in the app at the places marked `// sounds: begin` / `// sounds: end`. |
| `src/main/doctor`, `src/shared/doctor.ts`, `src/renderer/src/pages/Doctor.tsx` | The Doctor: `checks.ts` (pure check rules and the small parsers), `data-files.ts` (the app's own data files and how each is validated), `backup.ts` (backup file, preview, staging and applying a restore), `redact.ts` and `diagnostics.ts` (the masked report), `service.ts` (the readers and dialogs are injected), `handlers.ts` and `ipc-schemas.ts`. Registered at the places marked `// doctor: begin` / `// doctor: end`. |
| `src/main/sessions`, `src/shared/sessions*.ts`, `src/renderer/src/pages/Sessions.tsx` | Play-session history: the pure state machine (`tracker.ts`, fake clock in the tests), the service and `sessions.json`, aggregation and CSV (`sessions-logic.ts`), and the page. The controller reports to it through `SessionHooks`. Registered at the places marked `// sessions: begin` / `// sessions: end`. |
| `src/shared/pcbb`, `src/main/blackbox`, `src/shared/blackbox*.ts`, `src/renderer/src/components/BlackBox*.tsx` | The PC Black Box: the Node-only library (`types`, `registry` zod schema per kind, `writer`, `reader`, `retention`, `fingerprint`; README for Vex), the GCC service and settings (`service.ts`), the one adapter that turns existing hooks into lines (`adapter.ts`), the Doctor row and the Timeline/Settings components. Registered at the places marked `// blackbox: begin` / `// blackbox: end`. `scripts/export-pcbb.mjs` exports the library; `scripts/blackbox-probe.mjs` drives it in a real safe-mode window. |
| `src/main/guide`, `src/shared/guide.ts`, `src/renderer/src/pages/BoostGuide.tsx`, `guide-logic.ts`, `src/renderer/src/components/Tour.tsx` | The getting-started help: `guide.json` and its service, the tour text, the Game boost checklist and the wording of its steps and banner (pure functions, tested in `tests/guide-*.test.ts`). Marked `// guide: begin` / `// guide: end`. `scripts/guide-probe.mjs` drives it in a real safe-mode window. |
| `src/main/quick`, `src/shared/quick-actions.ts`, `src/renderer/src/components/QuickStrip.tsx`, `QuickHotkeys.tsx` | Quick actions: one pure view builder shared by the main process and the page, the service that runs the actions and registers the three new hotkeys (`quick.json`), the strip and the Settings rows. Marked `// quick: begin` / `// quick: end`. `src/main/versioned-store.ts` is the small own-version file store `sessions.json` and `quick.json` share. |
| `src/shared/friendly.ts`, `src/renderer/src/components/{Term,CommandPalette,ReadySetup}.tsx` | The friendly layer: Simple/Advanced rules, the Ready check and Set up card derivation, quick-find ranking, plain error text and the glossary (all pure, tested in `tests/friendly-*.test.ts`), and the components that show them. `EmptyState` is in `ui.tsx`. |
| `src/main/extras`, `src/shared/extras.ts`, `src/shared/frame-stats.ts` | Startup manager (`startup.ts` bytes and service, `startup-real.ts` reg.exe/PowerShell reader and the in-memory fake, `startup-table.ts` impact hints), per-game refresh rate (`display.ts` service and fake, `display-real.ts` koffi backend), frame recorder (`frames.ts`), Doctor game-readiness rows (`game-ready.ts`), notification centre (`notifications.ts`) and the `startup:*`, `display:*`, `notifications:*` handlers. Registered at the places marked `// extras: begin` / `// extras: end`. `scripts/extras-probe.mjs` drives it in a real safe-mode window. |
| `src/preload` | The sandboxed preload. It exposes `window.gcc.invoke/on` for the allowed channels only. |
| `src/renderer` | The React UI and the overlay page. |
| `tests` | Unit tests. `boost-real-dummies.test.ts` runs the real close, suspend, resume and priority code, but only on dummy `ping.exe`/`node` processes that the test starts and kills by PID. |

Electron security settings: `contextIsolation` on, `nodeIntegration` off, `sandbox` on. The pages have a strict CSP. Every permission request is denied. Navigation and new windows are blocked. IPC is accepted only from the app's own page, on allow-listed channels, with each argument checked against a schema.

**Why React?** It is the most widely used choice with Electron and TypeScript, and lucide has first-class React icons. The UI is plain CSS with design tokens; no CSS framework.

## Lag detective

Explains why a lag spike happened, in plain language. While a game from your list runs, a recorder keeps the last 90 seconds of once-a-second readings in memory: CPU (total and busiest core), GPU load, free memory and commit charge, disk busy time and queue, network bytes and link fill, Windows' performance limit, the game's frame time and FPS (the existing PresentMon capture), ping (the Network monitor) and the busiest programs by CPU and disk traffic. All of it comes from Windows performance counters through the same long-lived typeperf helper the overlay uses; nothing is installed or injected.

A long frame (over 3 times usual and over 50 ms), an FPS drop episode or a ping spike (over 3 times usual and over 80 ms) freezes 10 seconds before and 5 seconds after as an **incident**: a one-line verdict, a mini timeline, the busiest programs (names only, never paths or command lines) and, where there is a safe one, a suggestion such as "Windows Update ran during the game: pause updates while gaming". It is only ever text; the app changes nothing because of it. The wording follows the evidence: one clear cause is stated as the most likely reason, several candidates are "probably" with the others as "coincided with", and when nothing readable moved it says **Nothing obvious**.

Incidents are listed in a session's detail on the **Sessions** page (stored in that session's record in sessions.json version 3: at most 30 per session and 1000 in the whole history). The **Overlay** page shows a live "N lag events this session" badge. Settings are on the Sessions page: on or off (default on), sensitivity Low / Normal / High, and **Clear incidents**.

What it cannot know: which program used the network or the memory (no per-program counter is read), a game's own loading or a server-side problem, temperatures without LibreHardwareMonitor, or anything while a reading is missing. Frame-time and FPS events need the existing FPS capture (overlay shown, admin helper set up); without it only ping events can fire. A program that started less than 30 seconds before an event may not be named (the program list is refreshed every 30 s). Measured cost: about 0.2 ms of this app's time per second, plus roughly 1.6% of one CPU core for the three typeperf readers in steady state and about 4% of a core for their restarts, only while a game runs.

![Incident](docs/screenshots/lag-incident-open.png)
![Settings](docs/screenshots/lag-settings.png)
![Overlay badge](docs/screenshots/lag-overlay-badge.png)

## Play diary

The **Play diary** is a card on the **Sessions** page: a private diary per game, built from what the app already knows and what you add.

- **Timeline.** Every session of the chosen game, newest first, with its length and average FPS, and a note, a tag and a 1-5 "how it felt" rating that you type (**Add a note**). Notes are at most 280 characters and tags 24.
- **What changed since last time.** Under each session the app lists what differs from the game's session before it: graphics driver version, display refresh rate, power plan, the game's Advanced boost preset and switches, and what the app had switched on (game boost, gamma, crosshair, overlay, bypass profile). The first four are read **once when a session starts** (the driver is the one value the Black Box already reads at app start, the refresh rate is the display's current mode, the power plan is one `powercfg /getactivescheme`, the boost preset is the game's saved configuration). A value that could not be read is left out of the comparison, never guessed.
- **Best and worst.** The best and worst session of the game by average FPS and what differed between them, and hours played per week for the last eight weeks.
- **Save as Markdown.** Writes the diary where you choose. User name, computer name, paths, addresses and e-mails are masked, and no program path or file name is included.

Notes live in their own file, `diary.json` (own version, at most 2,000 entries). They are never written into `sessions.json`, so the history's 500-session cap does not take them: when a session with a note, tag or rating ages out of the history, the diary keeps a short stub (game, date, length, FPS and your text) marked **Kept note**. Entries with nothing written on them are dropped with the session. Nothing is sent anywhere.

## Lag culprits

The **Culprits** card on the **Sessions** page adds up the lag detective's verdicts over your last 30 sessions: which program (or cause, such as the disk) ranked first in how many lag events, how many sessions it showed up in, the two-hour window it mostly happened in, and the games it coincided with most. Each entry has one plain-English suggestion; where an existing page can help it has a button that only opens that page (Game boost, Tools, Network). Nothing is changed for you.

- **Needs enough data.** Lag events in at least 5 sessions, otherwise it says "Not enough data yet".
- **Counts only.** It says "ranked first in 7 of 12 lag events" and "coincided with", never that something caused the lag. A time of day is named only for a culprit with at least 3 events when one two-hour window holds at least 60% of them.
- **Left out.** The game and this app (already excluded when the event was recorded) and the helpers this app starts (Zapret's winws, PowerShell, typeperf, PresentMon).
- **Nothing new is stored.** It reads the ranked causes and busiest program names already kept with each incident in `sessions.json` (no version change). **Save as Markdown** writes the same list; program names pass a character allow-list and user name, computer name, paths and addresses are masked. Nothing is sent anywhere.

## Local AI coach ("Explain this")

An **Explain this** button sits on a Doctor finding that is not a pass, a lag incident and each cause the flight recorder found for it, a throttling verdict, a bottleneck verdict and a failed advanced-boost step. It opens a dialog with a short plain-English explanation and a ranked list of things to try, written by a model **you run yourself in Ollama on this PC**.

- **Off until you choose a model.** The dialog lists the models your Ollama has; "Use this model" turns the coach on and "Turn the coach off" turns it off. Only the model's name is stored (`coach.json`). With no model, or with Ollama not running, the dialog says so in one sentence and still shows the plain explanation the app already had for the finding (it is not AI and is labelled as the app's own).
- **You see what it sees.** "What the coach sees" shows the exact question and the exact instructions that are sent, before you click **Ask the coach**, and keeps showing them next to the answer. Nothing is sent until you click.
- **Only masked facts.** The question holds only text the page already shows for that finding. It is masked by the same redactor the Doctor export uses (user name, profile folder, computer name, e-mail, tokens) plus a second pass for paths, IP addresses and MAC addresses. It is capped at 3,500 characters; facts are dropped from the end first.
- **It cannot change anything.** The service has no way to apply anything. A suggestion is text; where it matches an existing page it carries a button that **opens that page** (Game boost, Doctor, Overlay, Network, Sessions, Settings, Tools, Bypass), and that page asks you before it changes anything. Page names the model invents are dropped.
- **Labelled and traceable.** Every answer says "AI-written by a model on this PC. It may be wrong." and lists the exact lines it is based on.
- **Bounded.** One question at a time, a 90 s timeout, at most 400 answer tokens, a reply over 256 KB is ignored, a **Cancel** button, no streaming to disk. The last five answers are kept in memory only, until the app closes.

**Privacy.** The only address used is Ollama's default on this PC (`http://127.0.0.1:11434`); the service refuses any address that is not 127.x.x.x, localhost or ::1. (Probes may set `GCC_COACH_OLLAMA_URL`, honoured in safe mode only.) Nothing goes to any cloud model, and the app makes no other outbound request because of it. It sends the question only when you click **Ask the coach**. The probe is `node scripts/coach-probe.mjs` (a stub Ollama on a random localhost port).

![The coach, off](docs/screenshots/coach-off.png)
![The coach's answer](docs/screenshots/coach-answer.png)
![Ollama not running](docs/screenshots/coach-no-ollama.png)

## Storage chat (Tools > Space viewer)

Under the Space viewer's drive picker there is an **Ask about your storage** panel. It answers "what is taking the most space?", "how many GB are my games?", "what is in AppData?", "why is this drive nearly full?", "what can I safely delete?", "which game is biggest?" and "what changed since the last scan?" from the scan you made, never from guesses.

- **Facts first.** Everything numeric is computed from the scan tree: the drive's total and free space, Windows (and its component store when readable), Program Files, ProgramData, your user folders (Documents, Downloads, Pictures, Videos, Music, Desktop), AppData Local, Roaming and LocalLow with their biggest folders, the usual cache and temporary folders, hibernation, page and swap files (found by name), archives and disc images, the Recycle Bin (read by a Disk cleaner scan, when there is one), your game folders, the largest folders and files and the file-type totals.
- **One-click questions, no AI.** The seven questions above are answered by fixed rules from those facts. They work with no model and with Ollama not running; the chat box says in one sentence that it is off.
- **A model, if you choose one.** With a local Ollama model chosen (the same choice the coach uses, through the coach's own loopback-only client), you can type a question. The model cannot see the disk: it may only ask for a closed set of read-only queries (`largestFolders`, `categoryTotals`, `fileTypeTotals`, `folderSize`, `gameSizes`, `changesSince`, `cleanerCandidates`) in a strict JSON format that is validated. A path must be inside the scanned folder (`..`, UNC, device paths, other drives and alternate streams are refused), at most 6 queries run per question, and each result is capped. Answers quote the numbers the queries returned; any number the results do not hold gets "(could not verify this number)" after it. Every answer shows **Based on:** the queries and the numbers they returned.
- **It cannot change anything.** The chat module imports nothing that can delete, move or run a program (a test checks that). Its suggestions are buttons that open the Space viewer on a folder or open the Disk cleaner; those have their own confirmations. For "what can I safely delete?" it names only what the Disk cleaner lists (temporary files and caches); a sentence that advises deleting game saves, Documents, Windows, Program Files or other system folders is removed and explained.
- **You see what is sent.** "What is sent to the model" shows the exact instructions and a real sample result; you tick that you have seen it before the first question. Your question and every result are masked with the Doctor's redactor (user name, computer name, e-mail, tokens), and your profile folder is shown as `%USERPROFILE%`. No file contents are ever sent.
- **Bounded.** One question at a time, a 90 s limit per model reply and 150 s per question, a **Cancel** button, and at most the last six questions and answers kept in memory (this session only; **Clear chat** forgets them). Answers carry "AI-written, may be wrong".
- **It never scans by itself.** With no scan, or a scan more than a day old, the panel says so and offers a Scan button.
- **Honest limits.** Sizes are file sizes, not the space Windows has reserved; folders Windows will not open for this account are counted but not sized; this is a normal folder walk, not an administrator scan of the file table.

`storage-history.json` keeps only compact totals per scan (bytes per category and per file type, the drive's free space, the time and a drive letter or a hash of the folder), at most 30 scans, never a file or folder name, so "what changed since the last scan" has something to compare with. Own version (1), same handling of a damaged or newer file as `sessions.json`. The Doctor lists it and its backup includes it.

**Privacy.** Nothing leaves the PC: the only network address is the coach's loopback Ollama address, used only when you press Ask. Probes may set `GCC_STORAGE_GAMES` (extra game folders, safe mode only).

![The storage chat, dark](docs/screenshots/storage-chat-dark.png)
![The storage chat, light](docs/screenshots/storage-chat-light.png)

## Scenes

A scene is a named bundle of settings the app already has, switched on and off as one unit (for example "Competitive": 240 Hz, the High performance plan, light screen colours). It lives on the Dashboard under the quick strip, and each game's card on the Games page has a **Scene** row.

- **Steps.** One step per setting, at most one of each: refresh rate, power plan, screen colours, Discord bypass profile, stats overlay, microphone preset. A step is only a value for a setting the app already controls; a scene cannot run a program or a command.
- **Review first.** "Review and apply" lists every step as now -> scene value, and says which are already as wanted, unavailable (a refresh rate the display does not offer, safe mode, no helper) or blocked.
- **Restore points.** Each step is written to the History tab before it is made. "Leave scene" puts every step back exactly as it was, newest first. Leaving also happens when the game the scene was applied for exits, and when the app quits or starts after a crash.
- **A failed step.** The scene stops, what was applied before it is put back, and the result names the step that failed. A step that cannot be put back stays listed as on so "Leave scene" can try again.
- **Anti-cheat.** For a running game (and for the game the scene is applied for) steps its anti-cheat documents as risky (refresh rate, screen colours, bypass, overlay, microphone engine) are left alone, as in the anti-cheat gate. Setting a game's gate to "off" turns this off for that game.
- **Games.** A scene bound to a game is offered in a notice when it starts. It is applied without asking only if you tick "Apply it automatically when the game starts".
- **Data.** `scenes.json`, own version (1), validated, at most 30 scenes x 40 steps. Nothing leaves the PC. Not included: per-game boost presets, notification muting and the soundboard (they have no setting a scene could switch and restore).

## Run Card and Friend exchange

A **Run Card** is a small report of one play session that you can hand to someone, and **Friend exchange** reads one a friend handed you and compares it with one of your own runs. Both live on the **Sessions** page: **Share this run** is in a session's detail, and the **Friend exchange** card is above the history.

**What is on a card** (a fixed list; the app refuses a card with anything else): the game's name (the library preset's name when the profile came from one), the date (no time of day), the length, the average FPS and the 1% / 0.1% lows, a 24-bin frame-time histogram, the Bottleneck coach's verdict and confidence, the share of lag events that throttling explains, the lag events by kind, the resolution and in-game preset **you type**, the Game boost preset and tweak names (names only), the hardware class (graphics card model, processor model, memory size, Windows build) and a note of up to 280 characters. **Never** on a card: file paths, your Windows user name, the computer name, program lists, the game's program name, window titles, addresses, e-mail or links. Text you type goes through the Doctor's masking (user name, profile folder, computer name, e-mail, tokens) and then paths, addresses, e-mails and links are replaced by `<removed>`. A card read from someone else is refused if its text still has any of those.

**Making a card.** The dialog previews exactly what will be written. Every optional field has a checkbox, all on by default, so the hardware can be left out one field at a time. **Save as file** writes `<game>-<date>.gcc-runcard.json`; **Copy as code** puts a `GCC-RC1-` code on the clipboard (the card's JSON, deflated, base64url, with the same CRC-16 as the crosshair share codes). A code over 8192 characters is refused with a sentence (a card in practice is under 2000). 

**Reading a card.** Paste a code or open a file. The app checks the format name and version, then the field list (unknown fields are refused, even when the hash was recomputed), the shape and size limits, that the text has no path or address in it, and last the hash. A card file over 64 KB or a code over 8 KB is refused unread, and a code that unpacks to more than 64 KB is refused. Imported cards are kept in `runcards.json` (at most 50, the oldest dropped), can be deleted, are listed in the Doctor and its backup, and never change your settings.

**The comparison** puts your run next to theirs: FPS and lows, the verdicts, lag, hardware, settings, an overlay of the two frame-time histograms and what differs in settings. The wording is cautious on purpose: different or missing hardware is "not a fair comparison" and the FPS differences are then labelled for reference only; a difference under 5% is "inside normal run-to-run noise"; runs under 5 minutes are flagged; and every comparison says one run each is noisy.

**Privacy.** Nothing is uploaded, no account is made, nothing is fetched: a card travels only as the file or text you send yourself. The hash only catches damage and hand edits; it is not a signature, so a card cannot prove who made it or that its numbers are true. A later, optional "share through my own Vex sync worker" step would plug in at `RunCardDeps` in `src/main/runcard/service.ts` without changing the card format; it is not built.

Histograms are kept from now on: a session finished by an earlier version has no histogram, and its card says so. The histogram is an optional field of the session summary (no version bump of `sessions.json`).

![Share this run](docs/screenshots/runcard-share.png)
![Comparison](docs/screenshots/runcard-compare.png)
![A refused card](docs/screenshots/runcard-refused.png)

### Voice commands

Opt-in, fully local. Say one of a closed set of phrases (mute mic, unmute mic, play sound <name>, stop sound, boost on, boost off, what is my ping) with the speech recogniser that ships with Windows (System.Speech, driven by PowerShell). No cloud, no download, no audio saved, no keystrokes sent to games. The microphone is open only while the red Listening mark shows in the title bar. Start with a push key (one press listens for 8 seconds; a global key cannot report release) or a wake phrase (microphone stays open). Phrases below the sureness threshold are refused with "Didn't catch that". Every command goes through an existing path (the Dashboard quick actions, the Sounds service, the boost apply/restore with its anti-cheat gate and change journal), and each is shown in the Heard list. Mute/unmute mic start and stop GCC's own microphone engine; Windows' microphone mute is not touched. If Windows has no English speech recogniser it says so and stays off. Scenes do not exist in this build, so there is no scene command.

## What changed? (regression finder)

On the **Sessions** page the **What changed?** card answers "my game got worse, what changed?" for one game. It compares that game's sessions before and after each change it can detect, and says how sure it is. Read only, no new background work, nothing leaves the PC.

**Change points.** A graphics driver or Windows build change (from each session's recorded start facts and from PC Black Box `system.update` lines), a changed game program file (size or modified time), a different power plan or refresh rate, game boost / bypass / overlay switched on or off for good (at least 3 sessions each way), an Advanced boost tweak or refresh-rate change kept in `journal.json`, and a tweak Auto-tune decided to keep (`autotune.json`).

**Recording going forward.** Each time a game starts the app reads, once, the Windows build, the driver version it already read at start-up, the refresh rate, the active power plan and the game file's size and modified time, and stores them in an optional `context` field of that session in `sessions.json`. `sessions.json` stays at version 5: the field is optional, so older sessions simply have none. A fact that cannot be read is left out and reported, never guessed. (An older Game Control Center cannot open a `sessions.json` written with this field; downgrading needs "Keep a copy and start fresh" or removing the field.)

**Statistics.** Sessions under 5 minutes, with a clock warning or without frame data are left out. Each side has at most the nearest 12 sessions and stops at the next change point, so two changes are not blamed on each other. The typical value is a median; the difference is tested with an exact rank-sum test (no normal approximation, outlier robust), and with several measures tested at once the bar is raised. Fewer than 3 usable sessions on a side is "Not enough sessions yet". Lag events per hour are not compared once the history has hit its lag-event keeping limit (older sessions may have lost theirs). Wording is always "coincides with"; it never says a change caused anything.

![What changed?](docs/screenshots/regress-dark.png)

## Before you play (pre-game forecast)

Each game on the **Games** page has a **Before you play** row, the **Dashboard** Ready check shows one line per game, and **Quick find** (Ctrl+K, "Before you play: <game>") shows the full list. It says what is likely to go wrong, from this PC's own history and its state right now, in three groups: **Fix before playing**, **Watch** and **Likely fine**. Each item has its evidence (the same wording the other pages use) and a button that opens the existing page that addresses it. Nothing is fixed for you and there is no FPS prediction number: only risks.

**What it composes (no engine of its own).** Free space on the game's drive (the health watchdog's stored read), a graphics driver or Windows build change since the game's last sessions (each session's recorded start facts, the PC Black Box `system.update` lines, and the "What changed?" finder's own sentence when an earlier change already looked worse), clocks held back by heat or a power limit in recent sessions (the Throttle summaries) and a hot board temperature (health), a program that was named as the busiest in this game's lag incidents and is running now, little free memory right now, changes from an earlier session never put back (`journal.json`), a weak or busy Wi-Fi link (the Wi-Fi shield, only when it is measuring), the anti-cheat gate (kernel anti-cheat games: a flagged driver or a feature documented as risky), and a missing recent session with frame data.

**Honesty.** With fewer than 3 sessions of that game the card says "Not enough history yet" and lists only what is true about the PC right now. A reading that could not be taken is listed under "Not checked", never as fine. One cause is shown once, however many sources show it.

**Cost.** Read only. It reuses stored files and caches; the few live readings (running program names, free memory, the anti-cheat driver scan) are made at most once a minute for all games together, and only when a game card, the Ready check or Quick find asks. No new timer, no new file, no network. Safe mode never reads this PC's programs (`GCC_FORECAST_FIXTURE=<file>` supplies them for probes).

![Before you play](docs/screenshots/forecast-card-light.png)
## Safe Run

**Tools > Safe Run** tries a file you do not trust (a cheat-looking tool, a mod loader, an "FPS booster", an installer) inside **Windows Sandbox**, Microsoft's built-in disposable virtual machine, instead of on your PC, and writes down what it did.

**Needs.** Windows 11 Pro, Enterprise or Education with the optional feature "Windows Sandbox" turned on and virtualization enabled in the BIOS. The page looks for `System32WindowsSandbox.exe` (no admin rights needed). When it is missing the page explains, in words, how you turn it on yourself (Turn Windows features on or off, Windows Sandbox, restart). The app never turns a feature on and never asks for admin.

**What happens.** Choose a file (exe, msi, bat, cmd, ps1, vbs, js, jar, scr; archives are refused). The page shows its SHA-256 and what Windows says about its signature. The file is copied once into `saferun<id>guestsample`, which the sandbox sees **read-only**, together with a recorder script and its settings. The `.wsb` file turns **networking off** (a checkbox allows it), and turns off the clipboard, printer, audio, video input and GPU sharing and turns protected client mode on. Inside the sandbox the recorder copies the file to the sandbox desktop, starts it, and every few seconds writes down: new processes (name, path, command line), connection attempts and DNS names, new or changed files under the desktop, Documents, AppData, Temp, ProgramData and Program Files, the Startup folder, Run keys, scheduled tasks and services; it takes screenshots at 5, 30 and 60 seconds. It ends at the time limit you chose (1, 2, 5 or 10 minutes) or when the program and everything it started have ended and gone quiet, then shuts the sandbox down. The host never starts the file.

**The report** answers: did it start, did it ask to start with Windows, did it create tasks or services, which other programs did it start, who did it try to contact, what files did it write. Each answer is "nothing seen", "seen" or "worth a closer look". *A quiet run does not prove a file is safe: some malware waits, or checks whether it is inside a virtual machine.* "Save masked report" writes a text file with your user name, profile folder and computer name masked.

**Limits worth knowing.**
- The results folder is the one folder the sandbox can write to, so what comes out of it is untrusted. It is read only from five known file names, with size and line caps, never as a link, never executed.
- Closing: the sandbox shuts itself down at the end. If it has not finished by the limit plus about 2.5 minutes, or you press Stop, the app closes the one WindowsSandbox.exe process it started, through its own handle. It never closes anything by name. If that launcher process has already handed over to the sandbox, you may need to close the sandbox window yourself; the page says when the sandbox did not report back.
- Only one Windows Sandbox can run at a time. With "Allow internet" on, the sandbox can also reach other devices on your home network.
- It cannot run real games or anti-cheat (they need the graphics card and refuse to start in a virtual machine). Anti-cheat program names are refused.
- The newest 20 runs are kept under `saferun<id>`; each has a Delete button. Nothing persists on your PC from the sandbox itself.
- The signature check asks Windows (`Get-AuthenticodeSignature`), which may check certificate revocation online as it does anywhere else in the app.

![Safe Run report](docs/screenshots/saferun-report.png)
![Windows Sandbox not turned on](docs/screenshots/saferun-not-enabled.png)
