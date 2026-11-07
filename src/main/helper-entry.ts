// Entry point when this executable is started as the scan helper (no window is created).

import { connect } from 'node:net'
import { isRawDevicePath } from '../engine/device'
import { serveHelper } from '../helper/core'
import { encodeFrame } from '../shared/frames'
import { PIPE_RE, TOKEN_RE } from './launcher'

export function runHelperProcess(argv: string[], exit: (code: number) => void): void {
  const i = argv.indexOf('--drivekit-helper')
  const pipe = argv[i + 1] ?? ''
  const token = argv[i + 2] ?? ''
  const rawOnly = argv.includes('--raw-only')
  if (!PIPE_RE.test(pipe) || !TOKEN_RE.test(token)) {
    process.stderr.write('drivekit helper: invalid pipe or token\n')
    exit(2)
    return
  }
  const sock = connect(pipe)
  sock.once('error', (e) => {
    process.stderr.write(`drivekit helper: ${e.message}\n`)
    exit(1)
  })
  sock.once('connect', () => {
    sock.write(encodeFrame({ auth: token }))
    serveHelper(sock, {
      // The elevated helper only opens raw disks; images are opened by the unelevated one.
      allowPath: (p) => {
        if (rawOnly && !isRawDevicePath(p)) throw new Error('The administrator helper only opens physical disks')
      }
    }).then(
      () => exit(0),
      (e: unknown) => {
        process.stderr.write(`drivekit helper: ${(e as Error).message}\n`)
        exit(1)
      }
    )
  })
}
