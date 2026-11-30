/**
 * The "friendly" layer: pure rules the interface uses to stay calm and plain. Nothing here touches
 * the system; every function takes what it needs and returns data, so it is unit tested
 * (tests/friendly-*.test.ts).
 *
 *  - Simple / Advanced mode: which sidebar pages are shown directly and which sit under "More tools".
 *  - The Dashboard "Ready check": Ready / Almost / Needs attention, with one next step.
 *  - The "Set up" card: three first-run steps, each done, skipped or open.
 *  - The quick find (Ctrl+K): ranking of pages and actions for a typed query.
 *  - Plain-language error text: "what happened / what to do", technical detail kept apart.
 *  - The glossary for the <Term> helper.
 */

// ---- Simple / Advanced -------------------------------------------------------------------------

export type UiMode = 'simple' | 'advanced'

/**
 * The mode in effect. A settings file written before the mode existed has no `uiMode`; those people
 * keep the full interface they know. Only a brand-new install is written with `uiMode: 'simple'`.
 */
export function effectiveUiMode(settings: { uiMode?: UiMode | undefined }): UiMode {
  return settings.uiMode ?? 'advanced'
}

/**
 * Pages that sit under "More tools" in Simple mode. Every other page (including ones added later)
 * stays in the main list. Advanced mode shows everything in one list, as before.
 */
export const MORE_TOOLS_PAGES: readonly string[] = ['library', 'bypass', 'network', 'crosshair', 'gamma', 'tools', 'sessions']

export interface NavSplit {
  primary: string[]
  more: string[]
  /** The "More tools" group must be open: the page being shown lives in it. */
  moreForcedOpen: boolean
}

export function splitNav(mode: UiMode, ids: readonly string[], current: string): NavSplit {
  if (mode === 'advanced') return { primary: [...ids], more: [], moreForcedOpen: false }
  const more = ids.filter((id) => MORE_TOOLS_PAGES.includes(id))
  return { primary: ids.filter((id) => !MORE_TOOLS_PAGES.includes(id)), more, moreForcedOpen: more.includes(current) }
}

// ---- Sidebar favourites (Advanced mode) --------------------------------------------------------

/**
 * Advanced mode: the pages that stay as plain buttons, in this order. Every other page (also one
 * added later) sits under one folded "More". Simple mode does not use this; it keeps its own short
 * list and "More tools". This is the list until the owner stars or unstars a page; from then on
 * their own list is kept in the settings (navFavourites).
 */
export const NAV_FAVOURITES: readonly string[] = ['dashboard', 'games', 'audio', 'bypass', 'overlay', 'settings']

export function effectiveFavourites(settings: { navFavourites?: readonly string[] | undefined }): readonly string[] {
  return settings.navFavourites ?? NAV_FAVOURITES
}

/** Star or unstar a page. A new favourite goes to the end of the list. */
export function toggleFavourite(favourites: readonly string[], id: string): string[] {
  return favourites.includes(id) ? favourites.filter((f) => f !== id) : [...favourites, id]
}

export interface NavFavourites {
  main: string[]
  more: string[]
  moreOpen: boolean
  /** The page being shown lives under More, so More cannot be folded. */
  moreForcedOpen: boolean
  /** Something under More is switched on (shown as a dot while More is folded). */
  moreActive: boolean
}

export function favouriteNav(ids: readonly string[], current: string, opened: boolean, activePages: readonly string[], favourites: readonly string[] = NAV_FAVOURITES): NavFavourites {
  const more = ids.filter((id) => !favourites.includes(id))
  const moreForcedOpen = more.includes(current)
  return {
    // a saved list may name a page twice, or a page this version does not have
    main: [...new Set(favourites)].filter((id) => ids.includes(id)),
    more,
    moreOpen: moreForcedOpen || opened,
    moreForcedOpen,
    moreActive: more.some((id) => activePages.includes(id))
  }
}

// ---- Ready check -------------------------------------------------------------------------------

export type ReadyState = 'ready' | 'almost' | 'attention'

export interface ReadyInput {
  helper: 'safe-mode' | 'not-installed' | 'installed' | 'starting' | 'connected' | 'error'
  /** Number of games the person configured (the seeded Roblox profile counts). */
  gameCount: number
  /** What the overlay's FPS source reports. */
  overlayFps: 'presentmon' | 'unavailable'
  /** A hotkey the app could not register (taken by another program), or null. */
  hotkeyProblem: string | null
  /** Counts from the Doctor, or null while they have not been read yet or could not be read. */
  doctor: { fail: number; warn: number; audioFail: number; audioWarn: number } | null
  /** A background problem the app recorded, or null. */
  lastError: string | null
  safeMode: boolean
}

export type ReadyTarget =
  | { kind: 'page'; page: 'settings' | 'doctor' | 'library' | 'games' | 'overlay' | 'microphone' | 'boost' }
  | { kind: 'none' }

export interface ReadyReason {
  id: string
  severity: 'attention' | 'almost'
  text: string
}

export interface ReadyResult {
  state: ReadyState
  headline: string
  reasons: ReadyReason[]
  /** The single most useful next step, or null when everything is ready. */
  next: { label: string; target: ReadyTarget } | null
}

export function deriveReadyCheck(i: ReadyInput): ReadyResult {
  // Ordered by how useful the fix is: the first reason decides the one button.
  const reasons: (ReadyReason & { label: string; target: ReadyTarget })[] = []
  const add = (r: ReadyReason & { label: string; target: ReadyTarget }): void => {
    reasons.push(r)
  }

  if (i.helper === 'error') {
    add({ id: 'helper-error', severity: 'attention', text: 'The admin helper could not start, so the bypass, power plan and DNS do not work.', label: 'Fix the admin helper', target: { kind: 'page', page: 'settings' } })
  }
  if (i.doctor && i.doctor.audioFail > 0) {
    add({ id: 'mic-engine', severity: 'attention', text: 'The microphone engine is not working.', label: 'Open the microphone page', target: { kind: 'page', page: 'microphone' } })
  }
  if (i.doctor && i.doctor.fail - i.doctor.audioFail > 0) {
    add({ id: 'doctor-fail', severity: 'attention', text: 'The Doctor found something that is not working.', label: 'Open the Doctor', target: { kind: 'page', page: 'doctor' } })
  }
  if (i.lastError) {
    add({ id: 'last-error', severity: 'attention', text: 'The app recorded a problem in the background.', label: 'Open the Doctor', target: { kind: 'page', page: 'doctor' } })
  }
  if (i.helper === 'not-installed') {
    add({ id: 'helper-missing', severity: 'almost', text: 'The admin helper is not set up yet. It is needed for the bypass, power plan, priority and DNS.', label: 'Set up the admin helper', target: { kind: 'page', page: 'settings' } })
  }
  if (i.gameCount === 0) {
    add({ id: 'no-games', severity: 'almost', text: 'No game is set up yet.', label: 'Add a game', target: { kind: 'page', page: 'library' } })
  }
  // Safe mode switches every global hotkey off by design; that is not a problem to fix.
  if (i.hotkeyProblem && !i.safeMode) {
    add({ id: 'hotkey', severity: 'almost', text: 'A hotkey is already used by another program.', label: 'Change the hotkey', target: { kind: 'page', page: 'settings' } })
  }
  if (i.overlayFps === 'unavailable' && i.helper !== 'not-installed' && i.helper !== 'safe-mode') {
    add({ id: 'fps', severity: 'almost', text: 'The overlay cannot read FPS yet.', label: 'Test FPS capture', target: { kind: 'page', page: 'doctor' } })
  }
  if (i.doctor && i.doctor.warn - i.doctor.audioWarn > 0) {
    add({ id: 'doctor-warn', severity: 'almost', text: 'The Doctor has a few things worth a look.', label: 'Open the Doctor', target: { kind: 'page', page: 'doctor' } })
  }

  const attention = reasons.some((r) => r.severity === 'attention')
  const first = reasons[0]
  if (!first) {
    return { state: 'ready', headline: 'Ready to play', reasons: [], next: null }
  }
  return {
    state: attention ? 'attention' : 'almost',
    headline: attention ? 'Needs attention' : 'Almost ready',
    reasons: reasons.map(({ id, severity, text }) => ({ id, severity, text })),
    next: { label: first.label, target: first.target }
  }
}

// ---- "Set up" card -----------------------------------------------------------------------------

export type SetupStepId = 'helper' | 'game' | 'overlay'
export const SETUP_STEP_IDS: readonly SetupStepId[] = ['helper', 'game', 'overlay']

export interface SetupInput {
  helper: ReadyInput['helper']
  games: readonly { id: string; presetId?: string | null; overlay: boolean; gammaPreset: string; boost: { enabled: boolean } }[]
  overlayVisibleNow: boolean
  /** The overlay was on at least once while the card was showing (remembered in guide.json). */
  overlayEverOn: boolean
  /** Steps the person chose to skip. */
  skipped: readonly SetupStepId[]
}

export interface SetupStep {
  id: SetupStepId
  title: string
  text: string
  state: 'done' | 'skipped' | 'open'
  button: string
}

/** The seeded Roblox profile that a new install starts with only counts once the person has touched it. */
export function hasOwnGame(games: SetupInput['games']): boolean {
  return games.some((g) => {
    if (g.id !== 'roblox') return true
    return g.presetId != null || g.overlay || g.gammaPreset !== 'off' || g.boost.enabled
  })
}

export function deriveSetupSteps(i: SetupInput): SetupStep[] {
  const done: Record<SetupStepId, boolean> = {
    helper: i.helper === 'connected' || i.helper === 'installed' || i.helper === 'starting',
    game: hasOwnGame(i.games),
    overlay: i.overlayVisibleNow || i.overlayEverOn
  }
  const meta: Record<SetupStepId, { title: string; text: string; button: string }> = {
    helper: { title: 'Connect the admin helper', text: 'One admin prompt, once. It lets the app capture FPS, start the bypass and change power plan, priority and DNS.', button: 'Set up the helper' },
    game: { title: 'Add your first game', text: 'Pick it from the Library, or from the games the app found on this PC.', button: 'Add a game' },
    overlay: { title: 'Turn on the overlay', text: 'Shows FPS, ping and load on top of your game. You can turn it off with a hotkey.', button: 'Open the overlay page' }
  }
  return SETUP_STEP_IDS.map((id) => ({
    id,
    ...meta[id],
    state: done[id] ? 'done' : i.skipped.includes(id) ? 'skipped' : 'open'
  }))
}

/** The card stays until every step is done or skipped, or the person closes it. */
export function setupCardVisible(steps: readonly SetupStep[], dismissed: boolean): boolean {
  if (dismissed) return false
  return steps.some((s) => s.state === 'open')
}

// ---- Quick find (Ctrl+K) -----------------------------------------------------------------------

export interface PaletteEntry {
  id: string
  label: string
  /** Extra words that should find this entry ("dns" finds Network). */
  keywords: readonly string[]
  group: 'Pages' | 'Actions'
}

/** Higher is better; 0 = no match. Prefix of the label beats a word start beats a substring beats a keyword. */
export function scorePaletteEntry(entry: PaletteEntry, query: string): number {
  const q = query.trim().toLowerCase()
  if (q === '') return 1
  const label = entry.label.toLowerCase()
  if (label === q) return 100
  if (label.startsWith(q)) return 80
  if (label.split(/[\s/-]+/).some((w) => w.startsWith(q))) return 60
  if (label.includes(q)) return 40
  if (entry.keywords.some((k) => k.toLowerCase().startsWith(q))) return 30
  if (entry.keywords.some((k) => k.toLowerCase().includes(q))) return 15
  return 0
}

export function rankPalette(entries: readonly PaletteEntry[], query: string): PaletteEntry[] {
  return entries
    .map((e, order) => ({ e, order, s: scorePaletteEntry(e, query) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.order - b.order)
    .map((x) => x.e)
}

// ---- Plain-language errors ---------------------------------------------------------------------

export interface PlainError {
  /** What happened, in a short sentence. */
  what: string
  /** What to do about it. */
  todo: string
  /** The original technical text, shown behind a "Details" control. */
  detail: string
}

interface ErrorRule {
  test: RegExp
  what: string
  todo: string
}

/** PortAudio refusing a microphone and an output that are on different Windows audio systems. The Audio page shows the same thing with a Fix button. */
const MIC_SYSTEMS_RULE: ErrorRule = {
  test: /Illegal combination of I\/O devices|PaErrorCode -9993/i,
  what: 'Your microphone and the device your voice is sent to are on different Windows audio systems, and the microphone engine cannot open the two together.',
  todo: 'On the Audio page, under Send your voice to, pick a device whose name begins with the same [...] label as your microphone.'
}

/** The engine's own error text, for the places that show it without a label. Only the audio-systems refusal is reworded; any other text comes back as it is. */
export function plainMicEngineError(raw: string): string {
  return MIC_SYSTEMS_RULE.test.test(raw) ? `${MIC_SYSTEMS_RULE.what} ${MIC_SYSTEMS_RULE.todo}` : raw
}

const ERROR_RULES: readonly ErrorRule[] = [
  MIC_SYSTEMS_RULE,
  { test: /could not read the process list/i, what: 'The app could not read the list of running programs for a while.', todo: 'It keeps trying by itself. If this keeps happening, close heavy programs or run the Doctor.' },
  { test: /Win32 error 5(?!\d)|NTSTATUS 0xc0000022/i, what: 'Windows does not allow changing that program; it is probably protected by an anti-cheat.', todo: 'Nothing is wrong with the app. Leave that setting off for this game.' },
  { test: /signature not re-verified/i, what: "The check of the FPS tool's signature could not run.", todo: 'Open the Doctor to see the details; the tool itself was still checked by its fingerprint.' },
  { test: /\bEACCES\b|\bEPERM\b|access is denied|operation not permitted/i, what: 'Windows did not allow that.', todo: 'Set up the admin helper in Settings, then try again.' },
  { test: /\bENOENT\b|no such file or directory|cannot find the (?:file|path)/i, what: 'A file or folder the app needs is missing.', todo: 'Check that the folder still exists, then try again.' },
  { test: /helper (?:is )?not (?:connected|running|installed)/i, what: 'The admin helper is not connected.', todo: 'Open Settings and set up the admin helper.' },
  { test: /\bETIMEDOUT\b|operation timed out/i, what: 'That took too long and was stopped.', todo: 'Try again. If it keeps happening, run the Doctor.' },
  { test: /\bECONNREFUSED\b|\bECONNRESET\b|\bENETUNREACH\b|network is unreachable|\bgetaddrinfo\b/i, what: 'The app could not reach the network.', todo: 'Check your connection, then try again.' },
  { test: /\bEBUSY\b|being used by another process/i, what: 'Another program is using that file.', todo: 'Close the other program, then try again.' }
]

/** Text that was written for programmers: error codes, stack frames, Windows paths, HRESULTs. */
const TECHNICAL = /\bE[A-Z]{3,9}\b|\bERR_[A-Z_]+|0x[0-9a-f]{4,}|\bat \S+ \(|\b[A-Za-z]:\\|\bHRESULT\b|exit code \d+|\b\w*Error:|\bspawn\b/

/** Turn a technical message into a "what happened / what to do" pair; the original stays in `detail`. */
export function explainError(label: string, raw: string): PlainError {
  const detail = raw.trim()
  const rule = ERROR_RULES.find((r) => r.test.test(detail))
  const subject = label.trim() === '' ? 'That' : label.trim()
  if (rule) return { what: `${subject} did not work. ${rule.what}`, todo: rule.todo, detail }
  return { what: `${subject} did not work.`, todo: 'Try again. If it keeps happening, open the Doctor.', detail }
}

/**
 * The pair to show for a failure, or null when the message is already written for people (the
 * main process words most of its errors that way) and should be shown as it is.
 */
export function plainErrorOrNull(label: string, raw: string): PlainError | null {
  const known = ERROR_RULES.some((r) => r.test.test(raw))
  if (!known && !TECHNICAL.test(raw)) return null
  return explainError(label, raw)
}

// ---- Glossary ----------------------------------------------------------------------------------

export const GLOSSARY = {
  helper: { label: 'admin helper', text: 'A small background task you set up once with one admin prompt. It does the few things that need admin rights: the bypass, FPS capture, the power plan and a game\'s priority, DNS, power throttling and CPU sets, and the disk scan.' },
  bypass: { label: 'bypass', text: 'A program (Zapret) that changes how your connection is described to your network so blocked games and sites load. It does not change your IP address.' },
  bypassProfile: { label: 'bypass profile', text: 'A saved set of settings for the bypass. One profile can suit Roblox, another Discord.' },
  hostlist: { label: 'hostlist', text: 'A list of site names. The bypass only acts on traffic to the names on the list.' },
  windivert: { label: 'WinDivert', text: 'A Windows driver the bypass uses to look at network packets. It is why starting the bypass needs admin rights.' },
  dnsPreset: { label: 'DNS preset', text: 'DNS turns site names into addresses. A preset is a ready-made choice of DNS server, such as Cloudflare or Google. Your original setting can always be restored.' },
  dns: { label: 'DNS', text: 'The phone book of the internet: it turns a name like discord.com into the address your PC connects to.' },
  presentmon: { label: 'PresentMon', text: 'A small Intel tool that counts the frames a game shows. The overlay uses it to show FPS.' },
  etw: { label: 'ETW', text: 'Event Tracing for Windows: the part of Windows that PresentMon listens to for frame timings. Needs admin rights.' },
  fps: { label: 'FPS', text: 'Frames per second: how many pictures the game shows each second. Higher is smoother.' },
  low1: { label: '1% low', text: 'The FPS of the slowest 1% of frames. It shows stutter that the average hides. Close to your average is good.' },
  low01: { label: '0.1% low', text: 'The FPS of the very slowest frames. It catches rare, short freezes.' },
  ecoqos: { label: 'EcoQoS', text: 'A Windows power mode that runs a program on slower, energy-saving settings. Games should not be in it.' },
  jitter: { label: 'jitter', text: 'How much your ping jumps around. Low jitter feels steady even when ping is a little higher.' },
  packetLoss: { label: 'packet loss', text: 'The share of messages that never arrive. Even a small amount causes rubber-banding in online games.' },
  ping: { label: 'ping', text: 'How long a message takes to reach a server and come back, in milliseconds. Lower is better.' },
  gamma: { label: 'gamma', text: 'How bright the dark and middle tones look. Raising it makes dark games easier to see. Your original value always comes back.' },
  priority: { label: 'priority', text: 'How much attention Windows gives a program. The boost raises the game\'s priority while it runs.' },
  powerPlan: { label: 'power plan', text: 'A Windows setting that trades speed for energy saving. High performance keeps the CPU fast.' },
  safeMode: { label: 'safe mode', text: 'A mode used for demos and tests. Nothing on the PC is changed; the app only writes what it would have done.' },
  // acgate: begin
  kernelAntiCheat: { label: 'kernel-level anti-cheat', text: 'An anti-cheat that loads its own driver and watches the whole PC, not only the game. It is stricter about drivers and tools that touch other programs.' },
  testSigning: { label: 'test-signing mode', text: 'A Windows setting that lets unsigned drivers load. Several kernel anti-cheats refuse to run while it is on.' },
  secureBoot: { label: 'Secure Boot', text: 'A firmware setting that only lets trusted software start with Windows. Some newer games require it.' }
  // acgate: end
} as const

export type GlossaryId = keyof typeof GLOSSARY

// isp: begin (ISP evidence and route check wording)
// ---- ISP evidence and route check ----------------------------------------------------------------

export interface IspSummaryInput {
  measuredWindows: number
  problemWindows: number
  days: number
}

export interface IspSummaryText {
  tone: 'info' | 'ok' | 'warn'
  title: string
  text: string
}

/** One plain sentence for the top of the ISP report tab. Never says "your ISP is at fault". */
export function ispSummaryText(i: IspSummaryInput): IspSummaryText {
  if (i.measuredWindows === 0) {
    return {
      tone: 'info',
      title: 'No evidence collected yet',
      text: 'The app collects it while the Quality monitor tab is open, or in the background while a game runs if you turn that on. Nothing is collected while it is not measuring.'
    }
  }
  const share = (i.problemWindows / i.measuredWindows) * 100
  const span = `${i.days} ${i.days === 1 ? 'day' : 'days'}`
  if (i.problemWindows === 0) {
    return { tone: 'ok', title: 'No problems seen', text: `${i.measuredWindows} minutes were measured over ${span} and none of them showed loss, spikes or slowness.` }
  }
  const pct = share < 10 && share % 1 !== 0 ? share.toFixed(1) : share.toFixed(0)
  return {
    tone: 'warn',
    title: `${i.problemWindows} problem ${i.problemWindows === 1 ? 'minute' : 'minutes'} seen`,
    text: `${i.problemWindows} of ${i.measuredWindows} measured minutes (${pct}%) over ${span} showed loss, spikes or slowness. A report for your provider lists when.`
  }
}

/** The colour of a route verdict: real problems are red, hints yellow, "fine" green, the rest neutral. */
export function routeTone(kind: 'fine' | 'real-loss' | 'real-latency' | 'suspect-loss' | 'transient' | 'inconclusive'): 'ok' | 'warn' | 'danger' | 'info' {
  switch (kind) {
    case 'fine':
    case 'transient':
      return 'ok'
    case 'real-loss':
    case 'real-latency':
      return 'danger'
    case 'suspect-loss':
      return 'warn'
    case 'inconclusive':
      return 'info'
  }
}

export function routeZoneText(zone: 'home' | 'isp' | 'internet' | 'unknown'): string {
  switch (zone) {
    case 'home':
      return 'Your home network'
    case 'isp':
      return "Your provider's network (a guess)"
    case 'internet':
      return 'The wider internet'
    case 'unknown':
      return 'Unknown'
  }
}

/** A failed or stopped route check in words a person can act on. */
export function explainRouteFailure(raw: string): PlainError {
  const detail = raw.trim()
  if (/cancel/i.test(detail)) return { what: 'The route check was stopped.', todo: 'Run it again whenever you like.', detail }
  if (/already running/i.test(detail)) return { what: 'A route check is already running.', todo: 'Wait for it to finish, or cancel it.', detail }
  if (/could not be read|no hop table|no statistics table|not in order|no address|do not add up/i.test(detail)) {
    return {
      what: "The route check ran, but its answer could not be understood (Windows may print it in a form this app does not know yet).",
      todo: 'Nothing was changed and no guess was made. The Quality monitor and the Doctor still work.',
      detail
    }
  }
  if (/Unable to resolve|could not resolve|getaddrinfo/i.test(detail)) {
    return { what: 'The name of that target could not be looked up.', todo: 'Check your internet connection, or pick a target that is an IP address.', detail }
  }
  return { what: 'The route check did not work.', todo: 'Try again. If it keeps happening, open the Doctor.', detail }
}
// isp: end
