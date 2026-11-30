/**
 * English texts of the "palette" area: Quick find, Ctrl+K (components/CommandPalette.tsx).
 * `keywords.*` are comma-separated search words. In another language the English keywords are searched as
 * well, so a translation lists the words people would type in that language.
 */
import type { AreaCatalog } from '../types'

export const palette = {
  dialog: 'Quick find',
  searchLabel: 'Search pages and actions',
  placeholder: 'Search, or type a sentence such as: get my PC ready for Valorant',
  reading: 'Reading your sentence...',
  noMatch: 'Nothing matches "{query}". Try a shorter word, such as "ping" or "mic".',
  results: 'Results',
  groupPage: 'Page',
  groupAction: 'Action',
  'act.overlay': 'Show or hide the overlay',
  'act.restore': 'Restore after a boost',
  'act.restoreDone': 'Boost restored',
  'act.gammaOff': 'Gamma light off',
  'act.gammaLight': 'Gamma light: light',
  'act.gammaStrong': 'Gamma light: strong',
  'act.tour': 'Show the getting-started tour',
  'act.modeAdvanced': 'Show every page (Advanced mode)',
  'act.modeSimple': 'Show only everyday pages (Simple mode)',
  'act.forecast': 'Before you play: {game}',
  'act.sentence': 'Do this: {text}',
  'run.restore': 'Restore',
  'run.mode': 'Mode',
  'keywords.dashboard': 'home, ready, status',
  'keywords.games': 'add game, profiles',
  'keywords.library': 'presets, suggestions, catalog',
  'keywords.bypass': 'zapret, winws, unblock, discord, roblox',
  'keywords.boost': 'speed, close apps, priority, power plan, performance',
  'keywords.network': 'ping, dns, jitter, packet loss, latency, connection',
  'keywords.overlay': 'fps, frame rate, presentmon, stats',
  'keywords.crosshair': 'aim, reticle',
  'keywords.gamma': 'brightness, dark games, contrast',
  'keywords.audio': 'mic, microphone, voice, noise, input, sounds, soundpad, clips, hotkey sounds',
  'keywords.battery': 'headset, mouse, charge, charging, wireless, low battery',
  'keywords.tools': 'clean, junk, disk, space, memory, launchers',
  'keywords.doctor': 'check, problems, backup, restore, diagnostics, fix',
  'keywords.sessions': 'history, play time, crash',
  'keywords.settings': 'theme, hotkeys, admin helper, zapret folder, simple, advanced, mode, language',
  'keywords.actOverlay': 'fps, stats',
  'keywords.actRestore': 'undo, boost',
  'keywords.actGamma': 'brightness',
  'keywords.actTour': 'help, guide',
  'keywords.actMode': 'simple, advanced, mode, more tools',
  'keywords.actForecast': 'forecast, ready, risk, what could go wrong, will it run'
} as const satisfies AreaCatalog
