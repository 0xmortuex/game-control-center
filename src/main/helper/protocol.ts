/**
 * The admin helper's wire protocol: newline-delimited JSON over a named pipe.
 * The helper accepts ONLY the commands in helperCommandSchema; each one is a
 * strict object, so unknown commands and unknown fields are rejected.
 */
import { z } from 'zod'
import { ipv4Schema } from '../../shared/schemas'
import { GUID_RE } from '../power/powercfg'
import { priorityLevels } from '../boost/executor'

/** Lines longer than this close the connection. */
export const MAX_LINE_BYTES = 64 * 1024

const pidSchema = z.number().int().min(5).max(0x7fffffff)
const ifIndexSchema = z.number().int().positive().max(100000)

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
  z.object({ type: z.literal('fps.stop') }).strict()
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
  zapretDir: string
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
  'fps.start': { pid: number }
  'fps.stop': { stopped: boolean }
}

export type HelperEvent =
  | { type: 'winws.output'; stream: 'stdout' | 'stderr'; line: string }
  | { type: 'winws.exit'; pid: number; code: number | null }
  | { type: 'fps.frames'; frametimesMs: number[] }
  | { type: 'fps.exit'; code: number | null; reason: string | null }

export const clientMessageSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('auth'), token: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
  z.object({ kind: z.literal('request'), id: z.number().int().nonnegative(), command: z.unknown() }).strict()
])
export type ClientMessage = z.infer<typeof clientMessageSchema>

export type ServerMessage =
  | { kind: 'auth-ok' }
  | { kind: 'response'; id: number; ok: true; result: unknown }
  | { kind: 'response'; id: number; ok: false; error: string }
  | { kind: 'event'; event: HelperEvent }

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

export function encodeMessage(msg: ClientMessage | ServerMessage): string {
  return JSON.stringify(msg) + '\n'
}
