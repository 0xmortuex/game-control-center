/** Every area's Turkish catalog. The check at the end fails when an area of ../en is not registered here. */
import type { AreaTranslation } from '../types'
import type { en } from '../en'
import { common } from './common'
import { shell } from './shell'
import { palette } from './palette'
import { settings } from './settings'
import { tray } from './tray'
import { taskbar } from './taskbar'
import { main } from './main'
import { errors } from './errors'
import { dashboard } from './dashboard'
import { games } from './games'
import { library } from './library'
import { bypass } from './bypass'
import { boost } from './boost'
import { tune } from './tune'
import { insights } from './insights'
import { network } from './network'
import { overlay } from './overlay'
import { crosshair } from './crosshair'
import { gamma } from './gamma'
import { audio } from './audio'
import { mic } from './mic'
import { sounds } from './sounds'
import { battery } from './battery'
import { tools } from './tools'
import { space } from './space'
import { saferun } from './saferun'
import { doctor } from './doctor'
import { sessions } from './sessions'
import { blackbox } from './blackbox'
import { runcard } from './runcard'
import { assist } from './assist'
import { deps } from './deps'

export const tr = {
  common,
  shell,
  palette,
  settings,
  tray,
  taskbar,
  main,
  errors,
  dashboard,
  games,
  library,
  bypass,
  boost,
  tune,
  insights,
  network,
  overlay,
  crosshair,
  gamma,
  audio,
  mic,
  sounds,
  battery,
  tools,
  space,
  saferun,
  doctor,
  sessions,
  blackbox,
  runcard,
  assist,
  deps
} satisfies { [A in keyof typeof en]: AreaTranslation<(typeof en)[A]> }
