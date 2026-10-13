/** Checks for the "Add a game" dialog, in plain words, before anything is sent to the main process. */
import type { GameProfile } from '../../../shared/schemas'
import { slug } from '../format'

export const MAX_GAME_NAME = 60
export const MAX_GAME_EXE = 128
export const MAX_GAMES = 50

export interface NewGameCheck {
  /** Ready to add. */
  ok: boolean
  /** Explanation for the name field, or null. Empty fields explain nothing: they only keep the button off. */
  nameProblem: string | null
  exeProblem: string | null
  /** Something that applies to the whole list (it is full). */
  listProblem: string | null
}

export function checkNewGame(name: string, exe: string, games: readonly Pick<GameProfile, 'id' | 'name' | 'exe'>[]): NewGameCheck {
  const n = name.trim()
  const e = exe.trim()
  let nameProblem: string | null = null
  let exeProblem: string | null = null
  let listProblem: string | null = null

  if (games.length >= MAX_GAMES) listProblem = `The list is full (${MAX_GAMES} games). Delete one you no longer play to add another.`

  if (n.length > MAX_GAME_NAME) {
    nameProblem = `The name is ${n.length} characters long; the most is ${MAX_GAME_NAME}.`
  } else if (n !== '') {
    // A new game that shares the id of an existing one would REPLACE that game, so a same-looking name is refused.
    const id = slug(n)
    const same = games.find((g) => g.name.trim().toLowerCase() === n.toLowerCase() || g.id === id)
    if (same) nameProblem = `"${same.name}" is already in the list. Give this one a different name, or change that game instead.`
  }

  if (e !== '') {
    if (e.length > MAX_GAME_EXE) exeProblem = `The file name is ${e.length} characters long; the most is ${MAX_GAME_EXE}.`
    else if (!/^[^\\/:*?"<>|\r\n]+\.exe$/i.test(e)) exeProblem = 'Use the file name only, ending in .exe (for example Game.exe), without a folder.'
    else {
      const clash = games.find((g) => g.exe.toLowerCase() === e.toLowerCase())
      if (clash) exeProblem = `${clash.exe} is already used by "${clash.name}".`
    }
  }

  const ok = n !== '' && e !== '' && nameProblem === null && exeProblem === null && listProblem === null
  return { ok, nameProblem, exeProblem, listProblem }
}
