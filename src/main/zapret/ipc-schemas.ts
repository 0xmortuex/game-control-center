/** Argument schemas for the zapret:* IPC channels (spread into ipcArgSchemas). */
import { z } from 'zod'
import { idSchema } from '../../shared/schemas'
import type { InvokeMap } from '../../shared/ipc'

const none = z.tuple([])
const listFile = z.string().regex(/^[A-Za-z0-9._-]{1,64}\.txt$/, 'a hostlist file name such as list.txt')
const folder = z.string().min(3).max(260)

export const zapretIpcArgSchemas = {
  'zapret:overview': none,
  'zapret:browseFolder': none,
  'zapret:planImport': z.tuple([folder]),
  'zapret:import': z.tuple([
    folder,
    z
      .array(z.object({ name: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/), sha256: z.string().regex(/^[0-9a-fA-F]{64}$/) }).strict())
      .min(1)
      .max(60)
  ]),
  'zapret:verify': none,
  'zapret:hostlists': none,
  'zapret:hostlistView': z.tuple([listFile]),
  'zapret:hostlistEdit': z.tuple([
    listFile,
    z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('add'), inputs: z.array(z.string().min(1).max(300)).min(1).max(2000) }).strict(),
      z.object({ kind: z.literal('remove'), hosts: z.array(z.string().min(1).max(300)).min(1).max(2000) }).strict()
    ])
  ]),
  'zapret:hostlistUndo': none,
  'zapret:autostartSet': z.tuple([z.boolean(), idSchema.nullable()]),
  'zapret:legacyScan': none,
  'zapret:readClipboard': none,
  // Only the delete commands the legacy panel itself builds can be put on the clipboard.
  'zapret:copyText': z.tuple([
    z
      .string()
      .min(1)
      .max(20000)
      .refine(
        (t) => t.split(/\r?\n/).every((l) => /^schtasks \/delete \/tn "[^"\r\n]{1,200}" \/f$/.test(l)),
        'only schtasks /delete commands from the other-starters panel can be copied'
      )
  ])
} satisfies Partial<{ [C in keyof InvokeMap]: z.ZodType<InvokeMap[C]['args']> }>
