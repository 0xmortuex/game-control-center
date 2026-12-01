/**
 * Argument validation for every IPC channel. A channel without a schema
 * here cannot be registered (the mapped type forces one per channel).
 */
import { z } from 'zod'
import type { InvokeChannel, InvokeMap } from '../shared/ipc'
import {
  acceleratorSchema,
  bypassProfileSchema,
  crosshairIdSchema,
  crosshairSpecSchema,
  userCrosshairSchema,
  exeNameSchema,
  gameProfileSchema,
  gammaPresetIdSchema,
  gammaSettingsSchema,
  hostSchema,
  idSchema,
  presetSelectionSchema,
  settingsSchema
} from '../shared/schemas'
import { EDIT_COMMANDS } from '../shared/types'
import { MS_SETTINGS_URI_PATTERN } from '../shared/library'
import { dnsPresetIds } from './network/dns'
// mixer: begin
import { mixerRuleEntrySchema, MIXER_MAX_ENTRIES_PER_RULE } from '../shared/mixer'
// mixer: end
// mic: begin
import { MIC_PRESET_NAMES, micAppOptionsPatchSchema, micSettingsPatchSchema } from '../shared/mic'
// mic: end
// zapret: begin
import { zapretIpcArgSchemas } from './zapret/ipc-schemas'
// zapret: end
import { toolsIpcArgSchemas } from './tools/ipc-schemas' // tools: import
import { extrasIpcArgSchemas } from './extras/ipc-schemas' // extras: import
import { acgateIpcArgSchemas } from './acgate/ipc-schemas' // acgate: import
import { setupIpcArgSchemas } from './setup/ipc-schemas' // setup: import
import { conductorIpcArgSchemas } from './conductor/ipc-schemas' // conductor: import
import { doctorIpcArgSchemas } from './doctor/ipc-schemas' // doctor: import
import { restoreIpcArgSchemas } from './restore/ipc-schemas' // restore: import
import { nlIpcArgSchemas } from './nlcontrol/ipc-schemas' // nlcontrol: import
import { blackboxIpcArgSchemas } from './blackbox/ipc-schemas' // blackbox: import
import { saferunIpcArgSchemas } from './saferun/ipc-schemas' // saferun: import
import { batteryIpcArgSchemas } from './battery/ipc-schemas' // battery: import
import { depsIpcArgSchemas } from './deps/ipc-schemas' // deps: import
// netq: begin
import { netqGameServerSchema, netqSettingsSchema, netqTargetInputSchema } from '../shared/netq'
// netq: end
// isp: begin
import { ispReportOptionsSchema, routeRequestSchema } from '../shared/isp'
// isp: end
// sounds: begin
import { soundpadCommandSchema } from '../shared/soundpad'
import { addOptionsSchema, categoryOrderSchema, categoryPatchSchema, playInCategorySchema, soundPatchSchema, soundsSettingsPatchSchema } from '../shared/sounds'
// sounds: end
// sessions: begin
import { quickActionIdSchema, quickOwnIdSchema } from '../shared/quick-actions'
import { guidePatchSchema } from '../shared/guide' // guide: import
import { voicePatchSchema } from '../shared/voice' // voice: import
// sessions: end
import { lagExportRequestSchema, lagNeighbourhoodRequestSchema, lagSettingsSchema } from '../shared/lag' // lag: import (flight: export + neighbourhood)
import { diaryEditSchema, diaryExportRequestSchema } from '../shared/diary' // diary: import
import { bindingSchema, sceneInputSchema } from '../shared/scenes' // scenes: import
import { cardIncludeSchema, cardUserInputSchema } from '../shared/runcard' // runcard: import
import { coachModelSchema, coachSubjectSchema } from '../shared/coach' // coach: import
import { ruleQuestionIdSchema, storageQuestionSchema } from '../shared/storage-chat' // storagechat: import
// boost2: begin
import { configPatchSchema } from '../shared/boost2'
// boost2: end
// tune: begin
import { tuneGamePatchSchema, tuneOverrideSchema } from '../shared/autotune'
// tune: end

const none = z.tuple([])

export const ipcArgSchemas: { [C in InvokeChannel]: z.ZodType<InvokeMap[C]['args']> } = {
  'app:info': none,
  'i18n:get': none,
  'window:minimize': none,
  'window:toggleMaximize': none,
  'window:hide': none,
  'data:get': none,
  'status:get': none,
  'settings:update': z.tuple([settingsSchema.partial().strict()]),
  'games:save': z.tuple([gameProfileSchema.strict()]),
  'games:delete': z.tuple([idSchema]),
  'bypass:saveProfile': z.tuple([bypassProfileSchema.strict()]),
  'bypass:deleteProfile': z.tuple([idSchema]),
  'bypass:addRobloxPreset': none,
  'bypass:readBat': z.tuple([z.string().regex(/^[A-Za-z0-9 _.-]{1,64}\.bat$/i, 'a .bat file name inside the Zapret folder')]),
  'bypass:start': z.tuple([idSchema]),
  'bypass:stop': none,
  'bypass:logs': none,
  'helper:install': none,
  'helper:uninstall': none,
  'helper:connect': none,
  'helper:openLog': none,
  'edit:run': z.tuple([z.enum(EDIT_COMMANDS)]),
  'processes:list': none,
  'boost:preview': z.tuple([idSchema]),
  'boost:apply': z.tuple([idSchema]),
  'boost:restore': none,
  'boost:dismiss': none,
  'network:subscribe': z.tuple([z.boolean()]),
  'network:dns': none,
  'network:setDns': z.tuple([z.number().int().positive().max(100000), z.enum(dnsPresetIds)]),
  'network:restoreDns': none,
  'power:plans': none,
  'gamma:apply': z.tuple([gammaPresetIdSchema]),
  'gamma:saveCustom': z.tuple([gammaSettingsSchema.strict()]),
  'overlay:toggle': none,
  'crosshair:toggle': none,
  'crosshair:show': z.tuple([crosshairIdSchema]),
  'crosshair:preview': z.tuple([crosshairSpecSchema]),
  'crosshair:hide': none,
  'crosshair:save': z.tuple([userCrosshairSchema]),
  'crosshair:delete': z.tuple([crosshairIdSchema]),
  'crosshair:displays': none,
  'crosshair:encode': z.tuple([crosshairSpecSchema]),
  'crosshair:decode': z.tuple([z.string().max(20000)]),
  'crosshair:copy': z.tuple([z.string().min(1).max(10000)]),
  'crosshair:exportFile': z.tuple([z.string().trim().min(1).max(40), crosshairSpecSchema]),
  'crosshair:importFile': none,
  'library:get': none,
  'library:detect': none,
  'library:candidates': z.tuple([idSchema]),
  'library:unmatchedCandidates': z.tuple([z.number().int().positive().max(4294967295)]),
  'library:createBasicProfile': z.tuple([z.number().int().positive().max(4294967295), exeNameSchema, z.string().min(1).max(60)]),
  'library:confirmExe': z.tuple([idSchema, exeNameSchema]),
  'library:clearExe': z.tuple([idSchema]),
  'library:createProfile': z.tuple([presetSelectionSchema]),
  'library:addPingTargets': z.tuple([idSchema, z.array(hostSchema).min(1).max(12)]),
  'library:openSettingsPage': z.tuple([z.string().max(80).regex(MS_SETTINGS_URI_PATTERN, 'only ms-settings:<page> addresses can be opened')]),
  'library:openSource': z.tuple([z.string().max(600).refine((u) => u.startsWith('https://') && URL.canParse(u), 'only https:// links can be opened')]),
  // mic: begin
  'mic:subscribe': z.tuple([z.boolean()]),
  'mic:start': none,
  'mic:stop': none,
  'mic:preset': z.tuple([z.enum(MIC_PRESET_NAMES)]),
  'mic:set': z.tuple([micSettingsPatchSchema]),
  'mic:monitor': z.tuple([z.boolean()]),
  'mic:refreshDevices': none,
  'mic:checkConflict': none,
  'mic:saveApp': z.tuple([micAppOptionsPatchSchema]),
  'mic:import': z.tuple([z.string().min(1).max(1000).nullable()]),
  'mic:browse': z.tuple([z.enum(['import', 'engine'])]),
  // mic: end
  // audio: begin
  'audio:testMic': none,
  // audio: end
  // mixer: begin
  'mixer:snapshot': none,
  'mixer:setApp': z.tuple([
    z
      .object({
        exe: z.string().min(1).max(80),
        volume: z.number().min(0).max(100).optional(),
        muted: z.boolean().optional()
      })
      .strict()
  ]),
  'mixer:saveRule': z.tuple([z.object({ gameId: z.string().min(1).max(100), entries: z.array(mixerRuleEntrySchema).max(MIXER_MAX_ENTRIES_PER_RULE).nullable() }).strict()]),
  'mixer:restoreAll': none,
  // mixer: end
  // zapret: begin
  ...zapretIpcArgSchemas,
  // zapret: end
  ...toolsIpcArgSchemas, // tools: registered here
  ...extrasIpcArgSchemas, // extras: registered here
  ...acgateIpcArgSchemas, // acgate: registered here
  ...setupIpcArgSchemas, // setup: registered here
  ...conductorIpcArgSchemas, // conductor: registered here
  ...doctorIpcArgSchemas, // doctor: registered here
  ...restoreIpcArgSchemas, // restore: registered here
  ...nlIpcArgSchemas, // nlcontrol: registered here
  ...blackboxIpcArgSchemas, // blackbox: registered here
  ...saferunIpcArgSchemas, // saferun: registered here
  ...batteryIpcArgSchemas, // battery: registered here
  ...depsIpcArgSchemas, // deps: registered here
  // netq: begin
  'netq:get': none,
  'netq:subscribe': z.tuple([z.boolean()]),
  'netq:focusGame': z.tuple([idSchema.nullable()]),
  'netq:addTarget': z.tuple([netqTargetInputSchema]),
  'netq:removeTarget': z.tuple([idSchema]),
  'netq:restoreTargets': none,
  'netq:setGameServers': z.tuple([idSchema, z.array(netqGameServerSchema).max(4)]),
  'netq:settings': z.tuple([netqSettingsSchema]),
  'netq:dnsBench': none,
  'netq:doctor': none,
  'netq:wifi': none, // wifi
  // netq: end
  // isp: begin
  'isp:get': none,
  'isp:setRetention': z.tuple([z.number().int().min(1).max(90)]),
  'isp:clear': none,
  'isp:route': z.tuple([routeRequestSchema]),
  'isp:routeCancel': none,
  'isp:report': z.tuple([ispReportOptionsSchema]),
  // isp: end
  // sounds: begin
  'sounds:get': none,
  'sounds:pickFiles': z.tuple([addOptionsSchema]),
  'sounds:addFiles': z.tuple([z.array(z.string().min(1).max(520)).min(1).max(200), addOptionsSchema]),
  'sounds:importFolder': z.tuple([addOptionsSchema]),
  'sounds:categoryReorder': z.tuple([categoryOrderSchema]),
  'sounds:update': z.tuple([idSchema, soundPatchSchema]),
  'sounds:remove': z.tuple([idSchema]),
  'sounds:reorder': z.tuple([z.array(idSchema).max(500)]),
  'sounds:copyIn': z.tuple([idSchema]),
  'sounds:categoryAdd': z.tuple([z.string().trim().min(1).max(40)]),
  'sounds:categoryUpdate': z.tuple([idSchema, categoryPatchSchema]),
  'sounds:categoryDelete': z.tuple([idSchema]),
  'sounds:settings': z.tuple([soundsSettingsPatchSchema]),
  'sounds:play': z.tuple([idSchema]),
  'sounds:playInCategory': z.tuple([idSchema.nullable(), playInCategorySchema]),
  'sounds:stop': z.tuple([idSchema.nullable()]),
  'sounds:outputs': none,
  'sounds:peaks': z.tuple([idSchema]),
  'sounds:resetBroken': none,
  'sounds:soundpad': z.tuple([soundpadCommandSchema]),
  'sounds:soundpadOpen': none,
  // sounds: end
  // sessions: begin
  'sessions:get': none,
  'sessions:clear': none,
  'sessions:export': none,
  'sessions:resetBroken': none,
  // diary: begin
  'diary:get': none,
  'diary:set': z.tuple([diaryEditSchema]),
  'diary:export': z.tuple([diaryExportRequestSchema]),
  'diary:resetBroken': none,
  // diary: end
  'culprits:export': none, // leaderboard
  'regression:get': z.tuple([idSchema]), // regress
  'forecast:get': z.tuple([idSchema]), // forecast
  // runcard: begin
  'runcard:prepare': z.tuple([idSchema, cardUserInputSchema]),
  'runcard:make': z.tuple([idSchema, cardUserInputSchema, cardIncludeSchema]),
  'runcard:saveFile': z.tuple([idSchema, cardUserInputSchema, cardIncludeSchema]),
  'runcard:copyCode': z.tuple([idSchema, cardUserInputSchema, cardIncludeSchema]),
  'runcard:list': none,
  'runcard:importText': z.tuple([z.string().max(70000)]),
  'runcard:importFile': none,
  'runcard:remove': z.tuple([z.string().min(1).max(64)]),
  // runcard: end
  // coach: begin
  'coach:status': none,
  'coach:setModel': z.tuple([coachModelSchema]),
  'coach:preview': z.tuple([coachSubjectSchema]),
  'coach:explain': z.tuple([coachSubjectSchema]),
  'coach:cancel': none,
  // coach: end
  // storagechat: begin
  'storage:status': none,
  'storage:preview': none,
  'storage:rule': z.tuple([ruleQuestionIdSchema]),
  'storage:ask': z.tuple([storageQuestionSchema]),
  'storage:cancel': none,
  'storage:clear': none,
  // storagechat: end
  // scenes: begin
  'scenes:get': none,
  'scenes:save': z.tuple([idSchema.nullable(), sceneInputSchema]),
  'scenes:remove': z.tuple([idSchema]),
  'scenes:bind': z.tuple([z.string().min(1).max(80), bindingSchema.nullable()]),
  'scenes:preview': z.tuple([idSchema, z.string().min(1).max(80).nullable()]),
  'scenes:apply': z.tuple([idSchema, z.string().min(1).max(80).nullable()]),
  'scenes:leave': none,
  'scenes:resetBroken': none,
  // scenes: end
  // lag: begin
  'lag:get': none,
  'lag:setSettings': z.tuple([lagSettingsSchema]),
  'lag:clear': none,
  'lag:export': z.tuple([lagExportRequestSchema]), // flight
  'lag:neighbourhood': z.tuple([lagNeighbourhoodRequestSchema]), // flight
  // lag: end
  'quick:state': none,
  'quick:run': z.tuple([quickActionIdSchema]),
  'quick:setHotkey': z.tuple([quickOwnIdSchema, acceleratorSchema.nullable()]),
  'quick:setBypassProfile': z.tuple([idSchema.nullable()]),
  'quick:resetBroken': none,
  // sessions: end
  // voice: begin
  'voice:state': none,
  'voice:set': z.tuple([voicePatchSchema]),
  'voice:setKey': z.tuple([acceleratorSchema.nullable()]),
  'voice:listen': none,
  'voice:resetBroken': none,
  'voice:simulate': z.tuple([z.string().min(1).max(200), z.number().min(0).max(1)]),
  // voice: end
  // boost2: begin
  'boost2:state': z.tuple([idSchema]),
  'boost2:setConfig': z.tuple([idSchema, configPatchSchema]),
  'boost2:preview': z.tuple([idSchema]),
  'boost2:apply': z.tuple([idSchema]),
  'boost2:restore': none,
  'boost2:compare': z.tuple([idSchema]),
  'boost2:compareStart': z.tuple([idSchema, z.number().int().min(30).max(3600)]),
  'boost2:compareStop': z.tuple([idSchema]),
  'boost2:compareDelete': z.tuple([idSchema, idSchema]),
  'boost2:compareClear': z.tuple([idSchema]),
  'boost2:quick': z.tuple([idSchema]), // quick
  'boost2:quickStart': z.tuple([idSchema]),
  'boost2:quickStop': z.tuple([idSchema]),
  'boost2:quickTurnOff': z.tuple([idSchema]),
  'boost2:quickUndo': z.tuple([idSchema]),
  // boost2: end
  // tune: begin
  'tune:state': z.tuple([idSchema]),
  'tune:setGame': z.tuple([idSchema, tuneGamePatchSchema]),
  'tune:pause': z.tuple([z.boolean()]),
  'tune:reset': z.tuple([idSchema]),
  'tune:override': z.tuple([idSchema, z.string().min(1).max(40), tuneOverrideSchema]),
  'tune:applyLearned': z.tuple([idSchema]),
  // tune: end
  // guide: begin
  'guide:get': none,
  'guide:update': z.tuple([guidePatchSchema]),
  'guide:resetBroken': none
  // guide: end
}

export class IpcValidationError extends Error {
  override name = 'IpcValidationError'
}

export function validateIpcArgs<C extends InvokeChannel>(channel: C, args: unknown[]): InvokeMap[C]['args'] {
  const schema = (ipcArgSchemas as Record<string, z.ZodType | undefined>)[channel]
  if (!schema) throw new IpcValidationError(`unknown IPC channel: ${String(channel)}`)
  const r = schema.safeParse(args)
  if (!r.success) {
    const issue = r.error.issues[0]
    throw new IpcValidationError(`invalid arguments for ${channel}: ${issue ? `${issue.path.join('.')} ${issue.message}` : 'rejected'}`)
  }
  return r.data as InvokeMap[C]['args']
}

/** Only our own page may call IPC: the dev server origin, or the bundled index.html. */
export function isTrustedSenderUrl(url: string, trusted: { devServerUrl: string | null; rendererIndexUrl: string }): boolean {
  if (trusted.devServerUrl) {
    const dev = new URL(trusted.devServerUrl)
    let u: URL
    try {
      u = new URL(url)
    } catch {
      return false
    }
    return u.origin === dev.origin && (u.pathname === '/' || u.pathname === '/index.html')
  }
  return url.split('#')[0] === trusted.rendererIndexUrl
}
