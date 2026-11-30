/**
 * Run Card service: makes a card from one finished session, reads a card someone sent, keeps the
 * imported ones (runcards.json, its own file), and writes/reads files.
 *
 * Never network. A card leaves the PC only as a file the person saves or text they copy; one comes
 * in only as a file they open or text they paste. The place a later optional "share through my own
 * sync worker" step would plug in is `RunCardDeps`: add a `send` dependency there and call it from
 * `make`/`saveFile`; nothing in the card format needs to change. It is deliberately not built.
 */
import fs from 'node:fs'
import { t } from '../i18n'
import path from 'node:path'
import {
  buildCard,
  applyInclude,
  createDefaultRunCardsFile,
  MAX_CARD_FILE_BYTES,
  MAX_STORED_CARDS,
  RUNCARD_FILE_SUFFIX,
  RUNCARDS_FILE,
  RUNCARDS_FILE_VERSION,
  runcardsFileSchema,
  type CardInclude,
  type CardMade,
  type CardPrepared,
  type CardUserInput,
  type HardwareInfo,
  type CardImportResult,
  type RunCardsFile,
  type StoredCard,
  APPLIED_BYPASS_PREFIX,
  APPLIED_GAMMA_PREFIX,
  APPLIED_NAMES
} from '../../shared/runcard'
import type { SessionRecord } from '../../shared/sessions'
import { VersionedStore, type VersionedFileSpec } from '../versioned-store'
import { encodeCode, envelopeToFileText, parseCardInput, RunCardError, sealCard } from './codec'

// runcard: begin

export const RUNCARDS_SPEC: VersionedFileSpec<RunCardsFile> = {
  label: RUNCARDS_FILE,
  version: RUNCARDS_FILE_VERSION,
  schema: runcardsFileSchema,
  migrations: {},
  createDefault: createDefaultRunCardsFile
}

export interface RunCardDeps {
  filePath: string
  appVersion: string
  now: () => Date
  newId: () => string
  sessions: () => readonly SessionRecord[]
  /** The library preset's name for a profile that came from one, else null. */
  gameLabel: (gameId: string) => string | null
  /** The game's current Advanced boost preset title and tweak titles (names only). */
  boostFor: (gameId: string) => { preset: string | null; tweaks: string[] }
  /** Hardware strings; `problems` say what could not be read (the card then has that field empty). */
  hardware: () => Promise<{ hardware: HardwareInfo; problems: string[] }>
  /** The Doctor's redactor: user name, profile folder, computer name, e-mail, tokens. */
  redact: (text: string) => string
  chooseSavePath: (defaultName: string) => Promise<string | null>
  chooseOpenPath: () => Promise<string | null>
  copyText: (text: string) => void
}

export class RunCardService {
  private readonly store: VersionedStore<RunCardsFile>

  constructor(private readonly d: RunCardDeps) {
    this.store = VersionedStore.open(d.filePath, RUNCARDS_SPEC)
  }

  get loadError(): string | null {
    return this.store.loadError
  }

  private hw: { at: number; value: Promise<{ hardware: HardwareInfo; problems: string[] }> } | null = null

  /** Reading the graphics card takes a moment, and the preview asks again on every keystroke: keep the answer for a minute. */
  private hardwareCached(): Promise<{ hardware: HardwareInfo; problems: string[] }> {
    const t = this.d.now().getTime()
    if (this.hw && t - this.hw.at < 60_000) return this.hw.value
    const value = this.d.hardware()
    this.hw = { at: t, value }
    // A failed read is not kept, so the next ask tries again.
    value.catch(() => {
      if (this.hw?.value === value) this.hw = null
    })
    return value
  }

  private session(id: string): SessionRecord {
    const s = this.d.sessions().find((x) => x.id === id)
    if (!s) throw new RunCardError(t('runcard.err.sessionGone'))
    return s
  }

  private async fullCard(sessionId: string, user: CardUserInput): Promise<{ card: ReturnType<typeof buildCard>; notes: string[] }> {
    const s = this.session(sessionId)
    const hw = await this.hardwareCached()
    const boost = this.d.boostFor(s.gameId)
    const card = buildCard({
      session: s,
      gameLabel: this.d.gameLabel(s.gameId),
      hardware: hw.hardware,
      user,
      boostPreset: boost.preset,
      tweaks: [...boost.tweaks, ...appliedNames(s)],
      histogram: s.summary?.histogram ?? null,
      redact: this.d.redact
    })
    const notes = [...hw.problems]
    if (!s.summary) notes.push(t('runcard.note.noFrameData'))
    else if (!s.summary.histogram) notes.push(t('runcard.note.noHistogram'))
    return { card, notes }
  }

  /** Everything that could go on the card, for the preview. Nothing is written. */
  async prepare(sessionId: string, user: CardUserInput): Promise<CardPrepared> {
    const { card, notes } = await this.fullCard(sessionId, user)
    return { sessionId, card, user, notes }
  }

  async make(sessionId: string, user: CardUserInput, include: CardInclude): Promise<CardMade> {
    const { card } = await this.fullCard(sessionId, user)
    const envelope = sealCard(applyInclude(card, include), this.d.appVersion, this.d.now())
    let code: string | null = null
    let codeProblem: string | null = null
    try {
      code = encodeCode(envelope)
    } catch (err) {
      if (!(err instanceof RunCardError)) throw err
      codeProblem = err.message
    }
    return { envelope, code, codeProblem, fileText: envelopeToFileText(envelope) }
  }

  /** Ask where to save and write the card file; the path, or null when the person cancelled. */
  async saveFile(sessionId: string, user: CardUserInput, include: CardInclude): Promise<string | null> {
    const made = await this.make(sessionId, user, include)
    const base = `${made.envelope.card.game}-${made.envelope.card.date}`.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/-+/g, '-').slice(0, 60)
    const target = await this.d.chooseSavePath(`${base}${RUNCARD_FILE_SUFFIX}`)
    if (target === null) return null
    const tmp = `${target}.${process.pid}.tmp`
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(tmp, made.fileText, 'utf8')
    fs.renameSync(tmp, target)
    return target
  }

  /** Put the compact code on the clipboard. Refuses (with the sentence) when the code is over the limit. */
  async copyCode(sessionId: string, user: CardUserInput, include: CardInclude): Promise<string> {
    const made = await this.make(sessionId, user, include)
    if (made.code === null) throw new RunCardError(made.codeProblem ?? t('runcard.err.tooBigForCode'))
    this.d.copyText(made.code)
    return made.code
  }

  // ---- imported cards -------------------------------------------------------------------------

  list(): StoredCard[] {
    return [...this.store.get().cards].reverse()
  }

  private add(text: string): CardImportResult {
    const parsed = parseCardInput(text)
    const file = this.store.get()
    const existing = file.cards.find((c) => c.envelope.hash === parsed.envelope.hash)
    if (existing) return { card: existing, duplicate: true }
    const card: StoredCard = { id: this.d.newId(), importedAt: this.d.now().toISOString(), via: parsed.via, envelope: parsed.envelope }
    this.store.update((f) => ({ ...f, cards: [...f.cards, card].slice(-MAX_STORED_CARDS) }))
    return { card, duplicate: false }
  }

  importText(text: string): CardImportResult {
    return this.add(text)
  }

  /** Ask which file to open and read it; null when the person cancelled. */
  async importFile(): Promise<CardImportResult | null> {
    const p = await this.d.chooseOpenPath()
    if (p === null) return null
    const size = fs.statSync(p).size
    if (size > MAX_CARD_FILE_BYTES) throw new RunCardError(t('runcard.err.fileTooBig', { n: Math.round(size / 1024), max: MAX_CARD_FILE_BYTES / 1024 }))
    return this.add(fs.readFileSync(p, 'utf8'))
  }

  remove(id: string): StoredCard[] {
    this.store.update((f) => ({ ...f, cards: f.cards.filter((c) => c.id !== id) }))
    return this.list()
  }

  resetBroken(): StoredCard[] {
    this.store.resetBroken()
    return this.list()
  }
}

/** Names of what the app had on for the run (names only; the bypass profile's name is typed by the person and is masked like the rest). */
export function appliedNames(s: SessionRecord): string[] {
  const out: string[] = []
  // Stored in the card, so in the card's own (English) words; the reader's app shows them in its language (tweakShown).
  if (s.applied.boost) out.push(APPLIED_NAMES.boost)
  if (s.applied.gamma) out.push(`${APPLIED_GAMMA_PREFIX}${s.applied.gamma}`)
  if (s.applied.bypass) out.push(`${APPLIED_BYPASS_PREFIX}${s.applied.bypass.profileName}`)
  if (s.applied.crosshair) out.push(APPLIED_NAMES.crosshair)
  if (s.applied.overlay) out.push(APPLIED_NAMES.overlay)
  return out
}

// runcard: end
