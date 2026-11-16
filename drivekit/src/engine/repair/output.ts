import { open } from 'node:fs/promises'
import { extname, join } from 'node:path'

/**
 * Writes `data` to `dir/name` without ever replacing an existing file: the 'wx' flag fails on
 * an existing name, and we then try "name (1).ext", "name (2).ext", ...
 */
export async function writeUnique(dir: string, name: string, data: Buffer): Promise<string> {
  const ext = extname(name)
  const stem = name.slice(0, name.length - ext.length)
  for (let n = 0; n < 10000; n++) {
    const path = join(dir, n === 0 ? name : `${stem} (${n})${ext}`)
    let fh
    try {
      fh = await open(path, 'wx')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue
      throw e
    }
    try {
      await fh.writeFile(data)
    } finally {
      await fh.close()
    }
    return path
  }
  throw new Error(`Too many files named like ${name} in ${dir}`)
}
