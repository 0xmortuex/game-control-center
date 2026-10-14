/**
 * PC Black Box library. One append-only event timeline (newline-delimited JSON, one file per UTC
 * day) that Game Control Center and Vex both write to. No Electron, no network, no timers.
 * Copy it out with `node scripts/export-pcbb.mjs` (see README.md next to this file).
 */
export * from './types'
export * from './registry'
export * from './files'
export * from './writer'
export * from './reader'
export * from './retention'
export * from './fingerprint'
export { newEventId } from './ulid'
