// Copies micboost-engine.exe into engine-bundle/ so electron-builder can ship it as
// resources\engine\micboost-engine.exe. Fails loudly when the file is missing or is not
// the build the Microphone page was tested against (KNOWN_ENGINE_SHA256).
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = process.env.MICBOOST_ENGINE ?? path.join(os.homedir(), 'mic-boost', 'dist', 'micboost-engine.exe')
const discovery = fs.readFileSync(path.join(root, 'src', 'main', 'mic', 'discovery.ts'), 'utf8')
const known = /KNOWN_ENGINE_SHA256\s*=\s*'([0-9A-Fa-f]{64})'/.exec(discovery)?.[1]
if (!known) throw new Error('KNOWN_ENGINE_SHA256 not found in src/main/mic/discovery.ts')
if (!fs.existsSync(source)) throw new Error(`micboost-engine.exe not found at ${source}. Set MICBOOST_ENGINE to its path.`)
const bytes = fs.readFileSync(source)
const sha = createHash('sha256').update(bytes).digest('hex').toUpperCase()
if (sha !== known.toUpperCase()) throw new Error(`micboost-engine.exe at ${source} has SHA-256 ${sha}, expected ${known.toUpperCase()}. Update KNOWN_ENGINE_SHA256 only after re-testing the engine.`)
const dest = path.join(root, 'engine-bundle')
fs.mkdirSync(dest, { recursive: true })
fs.writeFileSync(path.join(dest, 'micboost-engine.exe'), bytes)
console.log(`staged micboost-engine.exe (${bytes.length} bytes, SHA-256 ${sha.slice(0, 12)}...)`)
