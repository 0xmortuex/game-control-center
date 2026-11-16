// Bundles the rescue command-line tool (used on the WinPE boot media) into one CommonJS file
// that runs on plain Node 18+ with no dependencies.
import { build } from 'esbuild'

await build({
  entryPoints: ['src/cli/main.ts'],
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  outfile: 'out/cli/drivekit-cli.js',
  logLevel: 'warning'
})
console.log('built out/cli/drivekit-cli.js')
