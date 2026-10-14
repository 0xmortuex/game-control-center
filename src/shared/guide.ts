/**
 * The getting-started help: what the app remembers (guide.json, with its own version) and the
 * words of the app tour. Nothing here touches the system.
 *
 * guide.json holds two small things:
 *  - whether the "How to use this page" list on Game boost is open (open until the owner closes it);
 *  - the newest tour the owner has seen. A newer tour (a higher CURRENT_TOUR_VERSION) is offered
 *    again once; the same tour is never forced twice.
 */
import { z } from 'zod'

export const GUIDE_FILE = 'guide.json'
export const GUIDE_FILE_VERSION = 1
/** Bump this when the tour gains steps worth showing again to people who finished the old one. */
export const CURRENT_TOUR_VERSION = 1

export const guideFileSchema = z
  .object({
    version: z.literal(GUIDE_FILE_VERSION),
    /** The Game boost "How to use this page" list. Open until the owner closes it. */
    boostGuideOpen: z.boolean(),
    /** The newest tour the owner finished or skipped; 0 = never. */
    tourSeenVersion: z.number().int().min(0).max(1_000_000),
    /** "Set up" card on the Dashboard: steps the person skipped. Absent in older files = none. */
    setupSkipped: z.array(z.enum(['helper', 'game', 'overlay'])).max(3).optional(),
    /** The person closed the "Set up" card. */
    setupClosed: z.boolean().optional(),
    /** The overlay was on at least once while the "Set up" card was showing. */
    overlayEverOn: z.boolean().optional()
  })
  .strict()
export type GuideFile = z.infer<typeof guideFileSchema>

export function createDefaultGuideFile(): GuideFile {
  return { version: GUIDE_FILE_VERSION, boostGuideOpen: true, tourSeenVersion: 0 }
}

export const guidePatchSchema = z
  .object({
    boostGuideOpen: z.boolean().optional(),
    tourSeenVersion: z.number().int().min(0).max(1_000_000).optional(),
    setupSkipped: z.array(z.enum(['helper', 'game', 'overlay'])).max(3).optional(),
    setupClosed: z.boolean().optional(),
    overlayEverOn: z.boolean().optional()
  })
  .strict()
export type GuidePatch = z.infer<typeof guidePatchSchema>

export interface GuideState {
  file: GuideFile
  /** The tour should open by itself now (a newer tour than the one last seen, and not safe mode). */
  offerTour: boolean
  /** Why changes are refused (guide.json could not be read), or null. */
  loadError: string | null
}

/**
 * Whether the tour opens by itself. Safe mode (the demo / diagnostics mode every automated check
 * runs in) only opens it when `force` is set; the tour is always one click away from the title bar
 * and Settings.
 */
export function shouldOfferTour(file: GuideFile, opts: { safeMode: boolean; force: boolean; current?: number }): boolean {
  const current = opts.current ?? CURRENT_TOUR_VERSION
  if (file.tourSeenVersion >= current) return false
  if (opts.safeMode && !opts.force) return false
  return true
}

/** Apply a patch to the file; a tour version can only move forward. */
export function applyGuidePatch(file: GuideFile, patch: GuidePatch): GuideFile {
  const next: GuideFile = { ...file }
  if (patch.boostGuideOpen !== undefined) next.boostGuideOpen = patch.boostGuideOpen
  if (patch.tourSeenVersion !== undefined) next.tourSeenVersion = Math.max(file.tourSeenVersion, patch.tourSeenVersion)
  if (patch.setupSkipped !== undefined) next.setupSkipped = [...new Set(patch.setupSkipped)]
  if (patch.setupClosed !== undefined) next.setupClosed = patch.setupClosed
  if (patch.overlayEverOn !== undefined) next.overlayEverOn = patch.overlayEverOn
  return next
}

export type TourPage = 'dashboard' | 'games' | 'library' | 'bypass' | 'boost' | 'network' | 'overlay' | 'doctor' | 'sounds' | 'microphone' | 'tools' | 'settings'

export interface TourStep {
  id: string
  title: string
  text: string
  /** Sidebar items to highlight (none for the welcome and the last step). */
  pages: readonly TourPage[]
}

export const TOUR_STEPS: readonly TourStep[] = [
  {
    id: 'welcome',
    title: 'Welcome to Game Control Center',
    text: 'This short tour shows where things are. It takes about a minute. You can leave at any time with Esc, and open it again from the ? button at the top or from Settings.',
    pages: []
  },
  {
    id: 'dashboard',
    title: 'Dashboard',
    text: 'The home page. It shows what is running right now and has one-click buttons for the things you use most.',
    pages: ['dashboard']
  },
  {
    id: 'games',
    title: 'Games',
    text: 'Your games live here. Each game remembers its own boost, overlay and bypass choices, and the app notices when it starts.',
    pages: ['games']
  },
  {
    id: 'library',
    title: 'Library',
    text: 'Ready-made suggestions for each game: what the app can do for it. Tick what you like and add the game in one step.',
    pages: ['library']
  },
  {
    id: 'bypass',
    title: 'Bypass',
    text: 'Starts and stops the Zapret connection bypass for games and sites that your network blocks.',
    pages: ['bypass']
  },
  {
    id: 'boost',
    title: 'Game boost',
    text: 'Frees up your PC while a game runs and puts everything back when it exits. The page has its own short checklist at the top: pick the game, choose a preset, preview, apply, compare.',
    pages: ['boost']
  },
  {
    id: 'overlay',
    title: 'Overlay',
    text: 'Shows FPS, ping and load on top of your game. Turn it on before you compare a boost, because the comparison reads its numbers.',
    pages: ['overlay']
  },
  {
    id: 'network',
    title: 'Network',
    text: 'Shows your connection quality live, so you can tell a bad connection from a slow game.',
    pages: ['network']
  },
  {
    id: 'doctor',
    title: 'Doctor',
    text: 'Checks that this PC and the app are set up the way each feature expects. It only reads and fixes nothing by itself. It can also save a backup of your settings.',
    pages: ['doctor']
  },
  {
    id: 'extras',
    title: 'Sounds, Microphone and Tools',
    text: 'Sounds plays clips on a hotkey. Microphone cleans up and lifts your voice. Tools cleans junk files and shows what fills a drive.',
    pages: ['sounds', 'microphone', 'tools']
  },
  {
    id: 'done',
    title: 'You are set',
    text: 'Start with the Games page, or open Game boost and follow its checklist. Settings has the admin helper, which some tweaks need.',
    pages: ['settings']
  }
]
