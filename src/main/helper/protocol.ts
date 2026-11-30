/**
 * The admin helper's wire protocol: newline-delimited JSON over a named pipe.
 * The app is the pipe server; the elevated helper is the client.
 * The helper accepts ONLY the commands in helperCommandSchema; each one is a
 * strict object, so unknown commands and unknown fields are rejected.
 */
import { z } from 'zod'
import type { FpsCaptureStats, FpsTestRaw } from '../../shared/fps-diag'
import type { MftBigFile, MftDir } from '../../shared/space-mft'
import { FILE_TYPE_IDS } from '../../shared/tools'
import { idSchema, ipv4Schema } from '../../shared/schemas'
import { GUID_RE } from '../power/powercfg'
import { priorityLevels } from '../boost/executor'
// boost2: begin
import { POWER_SETTINGS, powerSettingKeySchema } from '../../shared/boost2'
// boost2: end

/** Lines longer than this close the connection. */
export const MAX_LINE_BYTES = 64 * 1024

const pidSchema = z.number().int().min(5).max(0x7fffffff)
const ifIndexSchema = z.number().int().positive().max(100000)
const jobSchema = z.number().int().positive().max(0x7fffffff)

export const helperCommandSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello') }).strict(),
  z.object({ type: z.literal('winws.start'), args: z.array(z.string().max(300)).min(1).max(60) }).strict(),
  z.object({ type: z.literal('winws.stop') }).strict(),
  z.object({ type: z.literal('winws.status') }).strict(),
  z.object({ type: z.literal('power.setActive'), guid: z.string().regex(GUID_RE) }).strict(),
  z.object({ type: z.literal('process.setPriority'), pid: pidSchema, level: z.enum(priorityLevels) }).strict(),
  z.object({ type: z.literal('dns.set'), interfaceIndex: ifIndexSchema, servers: z.array(ipv4Schema).min(1).max(4) }).strict(),
  z.object({ type: z.literal('dns.reset'), interfaceIndex: ifIndexSchema }).strict(),
  z.object({ type: z.literal('fps.start'), pid: pidSchema }).strict(),
  z.object({ type: z.literal('fps.stop') }).strict(),
  // A bounded test capture of one running program (fixed length, own trace session). The program name is read by the helper from the PID.
  z.object({ type: z.literal('fps.test'), pid: pidSchema }).strict(),
  // boost2: begin (advanced boost: fixed, typed commands; the power setting is a name from a table, never a GUID from the app)
  z
    .object({ type: z.literal('process.setThrottling'), pid: pidSchema, controlMask: z.number().int().min(0).max(7), stateMask: z.number().int().min(0).max(7) })
    .strict()
    .refine((c) => (c.stateMask & ~c.controlMask) === 0, { message: 'stateMask may only use bits that controlMask sets' }),
  z.object({ type: z.literal('process.setCpuSets'), pid: pidSchema, ids: z.array(z.number().int().min(0).max(4096)).max(256) }).strict(),
  z
    .object({ type: z.literal('power.setSetting'), scheme: z.string().regex(GUID_RE), setting: powerSettingKeySchema, value: z.number().int().min(0).max(100) })
    .strict()
    .refine((c) => POWER_SETTINGS[c.setting].allowed.includes(c.value), { message: 'value is not allowed for this power setting' }),
  // boost2: end
  // zapret: begin
  z.object({ type: z.literal('bypass.autostart.enable'), profileId: idSchema }).strict(),
  z.object({ type: z.literal('bypass.autostart.disable') }).strict(),
  // zapret: end
  // diskindex: begin (read-only: the helper reads one drive's NTFS file table and sends the per-folder totals back as events)
  z.object({ type: z.literal('space.mft'), job: jobSchema, drive: z.string().regex(/^[A-Za-z]$/) }).strict(),
  z.object({ type: z.literal('space.cancel'), job: jobSchema }).strict()
  // diskindex: end
])
export type HelperCommand = z.infer<typeof helperCommandSchema>
export type HelperCommandType = HelperCommand['type']

export interface WinwsStatus {
  running: boolean
  pid: number | null
  startedAt: string | null
}

export interface HelloResult {
  elevated: boolean
  /** The Zapret folder pinned in the helper task; null when the helper was set up without Zapret. */
  zapretDir: string | null
  /** Where the PresentMon.exe shipped with the app is (it is verified and copied on the first FPS capture), null when missing. */
  presentMon: string | null
  pid: number
}

export interface HelperResults {
  hello: HelloResult
  'winws.start': { pid: number }
  'winws.stop': { stopped: boolean }
  'winws.status': WinwsStatus
  'power.setActive': Record<string, never>
  'process.setPriority': Record<string, never>
  'dns.set': Record<string, never>
  'dns.reset': Record<string, never>
  /** `cancelled`: a stop or a newer start arrived while it was being verified; nothing was started. */
  'fps.start': { pid: number; exe: string; cancelled?: true }
  'fps.stop': { stopped: boolean }
  'fps.test': FpsTestRaw
  // boost2: begin
  'process.setThrottling': Record<string, never>
  'process.setCpuSets': Record<string, never>
  'power.setSetting': Record<string, never>
  // boost2: end
  // zapret: begin
  'bypass.autostart.enable': { taskName: string; profileId: string }
  'bypass.autostart.disable': { removed: boolean }
  // zapret: end
  // diskindex: begin
  'space.mft': { records: number; files: number; dirs: number; elapsedMs: number }
  'space.cancel': { cancelled: boolean }
  // diskindex: end
}

/** Frames of one swap chain of one process, newest last. */
export interface FpsFrameStream {
  pid: number
  swapChain: string
  frametimesMs: number[]
}

export type HelperEvent =
  | { type: 'winws.output'; stream: 'stdout' | 'stderr'; line: string }
  | { type: 'winws.exit'; pid: number; code: number | null }
  | { type: 'fps.frames'; streams: FpsFrameStream[] }
  | { type: 'fps.exit'; code: number | null; reason: string | null }
  | { type: 'fps.stats'; stats: FpsCaptureStats }
  | { type: 'fps.log'; line: string }
  // diskindex: begin
  | { type: 'space.progress'; job: number; records: number; total: number; files: number }
  | { type: 'space.dirs'; job: number; dirs: MftDir[] }
  | { type: 'space.files'; job: number; files: MftBigFile[] }
  // diskindex: end

/**
 * Roles: the APP creates and owns the pipe (it runs as the normal user, and a
 * pipe made by an elevated process could not be opened by it). The elevated
 * HELPER connects as a client, proves itself with the session token, and then
 * only answers requests. Nothing the helper sends can make the app run
 * anything; the app only reads status, results and events.
 */
const sizeSchema = z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER)
const refSchema = z.number().int().nonnegative().max(2 ** 48)
const mftDirSchema = z
  .object({
    ref: refSchema,
    parent: refSchema,
    name: z.string().max(300),
    size: sizeSchema,
    files: z.number().int().nonnegative(),
    smallFiles: z.number().int().nonnegative(),
    smallBytes: sizeSchema,
    links: z.number().int().nonnegative(),
    types: z.array(sizeSchema).length(FILE_TYPE_IDS.length).nullable(),
    link: z.boolean()
  })
  .strict()
const mftBigFileSchema = z.object({ dir: refSchema, name: z.string().max(300), size: sizeSchema, ty: z.number().int().min(0).max(FILE_TYPE_IDS.length - 1) }).strict()

const helperEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('winws.output'), stream: z.enum(['stdout', 'stderr']), line: z.string() }).strict(),
  z.object({ type: z.literal('winws.exit'), pid: z.number().int(), code: z.number().int().nullable() }).strict(),
  z
    .object({
      type: z.literal('fps.frames'),
      streams: z
        .array(z.object({ pid: z.number().int().positive(), swapChain: z.string().max(64), frametimesMs: z.array(z.number()).max(4000) }).strict())
        .max(16)
    })
    .strict(),
  z.object({ type: z.literal('fps.exit'), code: z.number().int().nullable(), reason: z.string().nullable() }).strict(),
  z
    .object({
      type: z.literal('fps.stats'),
      stats: z
        .object({
          rows: z.number().int().nonnegative(),
          bytes: z.number().int().nonnegative(),
          headerSeen: z.boolean(),
          matchedRows: z.number().int().nonnegative(),
          usableFrames: z.number().int().nonnegative(),
          apps: z.array(z.object({ name: z.string().max(120), rows: z.number().int().nonnegative() }).strict()).max(12),
          appsOther: z.number().int().nonnegative(),
          process: z
            .object({
              pid: z.number().int().nullable(),
              alive: z.boolean(),
              exitCode: z.number().int().nullable(),
              signal: z.string().max(40).nullable(),
              firstByteMs: z.number().nonnegative().nullable(),
              ageMs: z.number().nonnegative()
            })
            .strict()
            .optional(),
          followed: z
            .array(z.object({ pid: z.number().int().positive(), name: z.string().max(120), parentName: z.string().max(120), rows: z.number().int().nonnegative() }).strict())
            .max(8)
            .optional()
        })
        .strict()
    })
    .strict(),
  z.object({ type: z.literal('fps.log'), line: z.string().max(600) }).strict(),
  // diskindex: begin
  z.object({ type: z.literal('space.progress'), job: jobSchema, records: z.number().int().nonnegative(), total: z.number().int().nonnegative(), files: z.number().int().nonnegative() }).strict(),
  z.object({ type: z.literal('space.dirs'), job: jobSchema, dirs: z.array(mftDirSchema).max(400) }).strict(),
  z.object({ type: z.literal('space.files'), job: jobSchema, files: z.array(mftBigFileSchema).max(400) }).strict()
  // diskindex: end
])

/** Messages the helper sends to the app. The first one must be `auth`. */
export const helperMessageSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('auth'), token: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
  z.object({ kind: z.literal('response'), id: z.number().int().nonnegative(), ok: z.boolean(), result: z.unknown().optional(), error: z.string().optional() }).strict(),
  z.object({ kind: z.literal('event'), event: helperEventSchema }).strict()
])
export type HelperMessage = z.infer<typeof helperMessageSchema>

/** Messages the app sends to the helper. */
export const appMessageSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('auth-ok') }).strict(),
  z.object({ kind: z.literal('request'), id: z.number().int().nonnegative(), command: z.unknown() }).strict(),
  /** The app is going away: stop what you started and exit. */
  z.object({ kind: z.literal('bye') }).strict()
])
export type AppMessage = z.infer<typeof appMessageSchema>

/** Splits a byte stream into lines; throws when a line exceeds the limit. */
export class LineSplitter {
  private buffer = ''
  feed(chunk: string): string[] {
    this.buffer += chunk
    const parts = this.buffer.split('\n')
    this.buffer = parts.pop() ?? ''
    if (Buffer.byteLength(this.buffer) > MAX_LINE_BYTES) throw new Error('message too long')
    return parts.filter((p) => p.trim() !== '')
  }
}

export function encodeMessage(msg: HelperMessage | AppMessage): string {
  return JSON.stringify(msg) + '\n'
}
