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

export type TourPage = 'dashboard' | 'games' | 'library' | 'bypass' | 'boost' | 'network' | 'overlay' | 'doctor' | 'audio' | 'tools' | 'settings'

export type TourStepId = 'welcome' | 'dashboard' | 'games' | 'library' | 'bypass' | 'boost' | 'overlay' | 'network' | 'doctor' | 'extras' | 'done'

/** One tour step. Its title and text are in the "assist" catalog: assist.tour.<id>.title / .text. */
export interface TourStep {
  id: TourStepId
  /** Sidebar items to highlight (none for the welcome and the last step). */
  pages: readonly TourPage[]
}

export const TOUR_STEPS: readonly TourStep[] = [
  { id: 'welcome', pages: [] },
  { id: 'dashboard', pages: ['dashboard'] },
  { id: 'games', pages: ['games'] },
  { id: 'library', pages: ['library'] },
  { id: 'bypass', pages: ['bypass'] },
  { id: 'boost', pages: ['boost'] },
  { id: 'overlay', pages: ['overlay'] },
  { id: 'network', pages: ['network'] },
  { id: 'doctor', pages: ['doctor'] },
  { id: 'extras', pages: ['audio', 'tools'] },
  { id: 'done', pages: ['settings'] }
]
