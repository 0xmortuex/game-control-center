/** Checks for the "Add a game" dialog, in plain words, before anything is sent to the main process. */
import type { Translate } from '../../../shared/i18n'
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

export function checkNewGame(name: string, exe: string, games: readonly Pick<GameProfile, 'id' | 'name' | 'exe'>[], t: Translate): NewGameCheck {
  const n = name.trim()
  const e = exe.trim()
  let nameProblem: string | null = null
  let exeProblem: string | null = null
  let listProblem: string | null = null

  if (games.length >= MAX_GAMES) listProblem = t('games.check.listFull', { max: MAX_GAMES })

  if (n.length > MAX_GAME_NAME) {
    nameProblem = t('games.check.nameLong', { length: n.length, max: MAX_GAME_NAME })
  } else if (n !== '') {
    // A new game that shares the id of an existing one would REPLACE that game, so a same-looking name is refused.
    const id = slug(n)
    const same = games.find((g) => g.name.trim().toLowerCase() === n.toLowerCase() || g.id === id)
    if (same) nameProblem = t('games.check.nameTaken', { name: same.name })
  }

  if (e !== '') {
    if (e.length > MAX_GAME_EXE) exeProblem = t('games.check.exeLong', { length: e.length, max: MAX_GAME_EXE })
    else if (!/^[^\\/:*?"<>|\r\n]+\.exe$/i.test(e)) exeProblem = t('games.check.exeForm')
    else {
      const clash = games.find((g) => g.exe.toLowerCase() === e.toLowerCase())
      if (clash) exeProblem = t('games.check.exeTaken', { exe: clash.exe, name: clash.name })
    }
  }

  const ok = n !== '' && e !== '' && nameProblem === null && exeProblem === null && listProblem === null
  return { ok, nameProblem, exeProblem, listProblem }
}
