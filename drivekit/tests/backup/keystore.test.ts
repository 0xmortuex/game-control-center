// DPAPI round trip through PowerShell. Encrypts a random test key for the current user only;
// nothing is changed on the system. Windows only.

import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { deleteKey, hasKey, loadKey, saveKey } from '../../src/engine/backup'
import { cleanup, tempDir } from './helpers'

const ID = '0123456789abcdef'
const dirs: string[] = []
afterEach(() => cleanup(dirs))

describe.skipIf(process.platform !== 'win32')('keystore (DPAPI)', () => {
  it('saves a key protected by DPAPI and loads it back', async () => {
    const dataDir = await tempDir()
    dirs.push(dataDir)
    const key = randomBytes(32)
    expect(await loadKey(dataDir, ID)).toBeNull()
    await saveKey(dataDir, ID, key)
    expect(await hasKey(dataDir, ID)).toBe(true)
    const stored = await readFile(join(dataDir, 'keys', `${ID}.key`), 'utf8')
    expect(Buffer.from(stored, 'base64').includes(key)).toBe(false)
    expect((await loadKey(dataDir, ID))!.equals(key)).toBe(true)
    await deleteKey(dataDir, ID)
    expect(await hasKey(dataDir, ID)).toBe(false)
  }, 60000)
})
