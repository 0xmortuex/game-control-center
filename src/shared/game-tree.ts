/**
 * What the app tells about the program tree of a running library game, shared by the main process
 * and the pages. Data and one sentence, no runtime dependencies.
 */

/** A program started by a running library game that is the one actually playing (it presents frames or owns the window). */
export interface GameChildView {
  pid: number
  name: string
  via: ('frames' | 'window')[]
  /** Another library entry already has this program as its exe. */
  inLibrary: boolean
}

/** The one-line suggestion for a library entry that is a launcher or a stub. */
export function libraryHint(gameExe: string, childName: string): string {
  return `${gameExe} starts ${childName}, which is the program that draws the game. GCC now follows it automatically; you can also add it to the entry.`
}
