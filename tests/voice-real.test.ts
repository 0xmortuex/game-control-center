import { describe, expect, it } from 'vitest'
import { WindowsRecogniser } from '../src/main/voice/recogniser'

// The one real check: can the Windows speech recogniser class be created on this PC?
// It only creates the engine and lists the installed languages; no microphone capture is started.
describe.skipIf(process.platform !== 'win32')('Windows speech recogniser (real, no microphone)', () => {
  it('can be created, or says plainly why not', async () => {
    const why = await new WindowsRecogniser().check()
    console.log('recogniser check result:', why === null ? 'AVAILABLE' : why)
    if (why !== null) expect(why.length).toBeGreaterThan(10)
  }, 60000)
})
