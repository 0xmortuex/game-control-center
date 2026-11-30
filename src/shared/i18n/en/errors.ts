/** English texts of the "errors" area. The files it covers are listed in docs/I18N.md. */
import type { AreaCatalog } from '../types'

export const errors = {
  // renderer/src/errors.ts: a value the main process refused (the field and the problem are data)
  valueRejected: 'That value was not accepted.',
  valueRejectedField: 'That value was not accepted ({field}: {problem}).',
  valueRejectedProblem: 'That value was not accepted ({problem}).',
  // shared/friendly.ts: plain-language errors
  failed: '{subject} did not work.',
  failedNoLabel: 'That did not work.',
  genericTodo: 'Try again. If it keeps happening, open the Doctor.',
  'rule.micSystems.what':
    'Your microphone and the device your voice is sent to are on different Windows audio systems, and the microphone engine cannot open the two together.',
  'rule.micSystems.todo': 'On the Audio page, under Send your voice to, pick a device whose name begins with the same [...] label as your microphone.',
  'rule.processList.what': 'The app could not read the list of running programs for a while.',
  'rule.processList.todo': 'It keeps trying by itself. If this keeps happening, close heavy programs or run the Doctor.',
  'rule.protected.what': 'Windows does not allow changing that program; it is probably protected by an anti-cheat.',
  'rule.protected.todo': 'Nothing is wrong with the app. Leave that setting off for this game.',
  'rule.signature.what': "The check of the FPS tool's signature could not run.",
  'rule.signature.todo': 'Open the Doctor to see the details; the tool itself was still checked by its fingerprint.',
  'rule.access.what': 'Windows did not allow that.',
  'rule.access.todo': 'Set up the admin helper in Settings, then try again.',
  'rule.missing.what': 'A file or folder the app needs is missing.',
  'rule.missing.todo': 'Check that the folder still exists, then try again.',
  'rule.helper.what': 'The admin helper is not connected.',
  'rule.helper.todo': 'Open Settings and set up the admin helper.',
  'rule.timeout.what': 'That took too long and was stopped.',
  'rule.timeout.todo': 'Try again. If it keeps happening, run the Doctor.',
  'rule.network.what': 'The app could not reach the network.',
  'rule.network.todo': 'Check your connection, then try again.',
  'rule.busy.what': 'Another program is using that file.',
  'rule.busy.todo': 'Close the other program, then try again.'
} as const satisfies AreaCatalog
