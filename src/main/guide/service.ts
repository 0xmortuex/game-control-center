/**
 * What the getting-started help remembers (guide.json): whether the Game boost checklist is open
 * and which tour the owner has seen. A file that cannot be read is never overwritten: changes raise
 * until `resetBroken` moves it aside (same rules as quick.json and sessions.json).
 */
import {
  applyGuidePatch,
  createDefaultGuideFile,
  GUIDE_FILE_VERSION,
  guideFileSchema,
  shouldOfferTour,
  type GuideFile,
  type GuidePatch,
  type GuideState
} from '../../shared/guide'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'

/** Upgrade steps from older guide.json versions. Empty while version 1 is the only one. */
export const GUIDE_MIGRATIONS: Record<number, (raw: unknown) => unknown> = {}

export const GUIDE_SPEC: VersionedFileSpec<GuideFile> = {
  label: 'guide.json',
  version: GUIDE_FILE_VERSION,
  schema: guideFileSchema,
  migrations: GUIDE_MIGRATIONS,
  createDefault: createDefaultGuideFile
}

export interface GuideDeps {
  filePath: string
  safeMode: boolean
  /** The tour opens by itself even in safe mode (for the screenshot and check scripts). */
  forceTour: boolean
}

export class GuideService {
  private readonly store: VersionedStore<GuideFile>

  constructor(private readonly d: GuideDeps) {
    this.store = VersionedStore.open(d.filePath, GUIDE_SPEC)
  }

  state(): GuideState {
    const file = this.store.get()
    // A file that could not be read must not re-open the tour at every start.
    const offerTour = this.store.loadError === null && shouldOfferTour(file, { safeMode: this.d.safeMode, force: this.d.forceTour })
    return { file, offerTour, loadError: this.store.loadError }
  }

  update(patch: GuidePatch): GuideState {
    this.store.update((f) => applyGuidePatch(f, patch))
    return this.state()
  }

  resetBroken(): GuideState {
    this.store.resetBroken()
    return this.state()
  }
}
