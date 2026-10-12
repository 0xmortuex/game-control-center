/**
 * A fake Soundpad: a named-pipe server that answers the remote-control commands the way
 * Leppsoft's official Java client expects ("R-200" replies, XML lists, plain numbers).
 * The tests (and the page's screenshot probe) use it; the real Soundpad is never started.
 */
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

export function uniquePipePath(): string {
  const name = `gcc-fake-soundpad-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  return process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), `${name}.sock`)
}

export const FAKE_SOUNDLIST = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<Soundlist>',
  '<Sound index="1" url="C:\\Sounds\\airhorn.mp3" artist="" title="Air horn" duration="00:02" addedOn="2026-01-02" lastPlayedOn="" playCount="4"/>',
  '<Sound index="2" url="C:\\Sounds\\rimshot.wav" artist="Band &amp; Co" title="Rimshot &quot;ba-dum&quot;" duration="00:01" addedOn="2026-01-03" lastPlayedOn="" playCount="0"/>',
  '<Sound index="3" url="C:\\Sounds\\sad.ogg" artist="" title="Sad trombone" duration="00:05" addedOn="2026-01-04" lastPlayedOn="" playCount="1"/>',
  '</Soundlist>'
].join('')

export const FAKE_CATEGORIES = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<Categories>',
  '<Category index="0" name="All sounds" hidden="false" type="1">',
  '<Sound index="1" title="Air horn"/><Sound index="2" title="Rimshot"/><Sound index="3" title="Sad trombone"/>',
  '</Category>',
  '<Category index="1" name="Memes" hidden="false" type="0"><Sound index="1" title="Air horn"/><Sound index="3" title="Sad trombone"/>',
  '<Category index="2" name="Nested" hidden="true" type="0"/>',
  '</Category>',
  '</Categories>'
].join('')

export interface FakeSoundpadOptions {
  /** Answer a command differently (return undefined to use the default answer). */
  override?: (command: string) => string | undefined
  /** Split every reply into pieces of this many bytes, with a pause between them. */
  chunkBytes?: number
  /** Never answer (for the timeout test). */
  silent?: boolean
}

export class FakeSoundpad {
  readonly commands: string[] = []
  volume = 80
  muted = false
  status: 'STOPPED' | 'PLAYING' | 'PAUSED' = 'STOPPED'
  private server: net.Server | null = null
  private sockets = new Set<net.Socket>()

  constructor(
    readonly pipePath: string,
    private readonly options: FakeSoundpadOptions = {}
  ) {}

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => {
        this.sockets.add(socket)
        socket.on('close', () => this.sockets.delete(socket))
        socket.on('error', () => undefined)
        socket.on('data', (buf) => void this.onCommand(socket, buf.toString('utf8')))
      })
      server.once('error', reject)
      server.listen(this.pipePath, () => {
        this.server = server
        resolve()
      })
    })
  }

  stop(): Promise<void> {
    for (const s of this.sockets) s.destroy()
    return new Promise((resolve) => {
      if (!this.server) return resolve()
      this.server.close(() => resolve())
      this.server = null
    })
  }

  private answer(command: string): string {
    const custom = this.options.override?.(command)
    if (custom !== undefined) return custom
    if (command === 'IsAlive()') return 'R-200'
    if (command === 'GetVersion()') return '4.0.35'
    if (command === 'GetRemoteControlVersion()') return '1.1.2'
    if (command === 'IsTrial()') return '0'
    if (command === 'GetPlayStatus()') return this.status
    if (command === 'GetVolume()') return String(this.volume)
    if (command === 'IsMuted()') return this.muted ? '1' : '0'
    if (command === 'GetSoundlist()') return FAKE_SOUNDLIST
    if (command.startsWith('GetCategories(')) return FAKE_CATEGORIES
    let m = /^SetVolume\((\d+)\)$/.exec(command)
    if (m) {
      this.volume = Number(m[1])
      return 'R-200'
    }
    if (command === 'DoToggleMute()') {
      this.muted = !this.muted
      return 'R-200'
    }
    m = /^DoPlaySound\((\d+)(?:, (true|false), (true|false))?\)$/.exec(command)
    if (m) {
      if (Number(m[1]) > 3) return 'R-404 sound not found'
      this.status = 'PLAYING'
      return 'R-200'
    }
    if (/^DoPlayRandomSound(?:FromCategory)?\(/.test(command) || command === 'DoPlayNextSound()' || command === 'DoPlayPreviousSound()') {
      this.status = 'PLAYING'
      return 'R-200'
    }
    if (command === 'DoStopSound()') {
      this.status = 'STOPPED'
      return 'R-200'
    }
    if (command === 'DoTogglePause()') {
      this.status = this.status === 'PAUSED' ? 'PLAYING' : 'PAUSED'
      return 'R-200'
    }
    return 'R-400 unknown command'
  }

  private async onCommand(socket: net.Socket, command: string): Promise<void> {
    this.commands.push(command)
    if (this.options.silent) return
    const reply = Buffer.from(this.answer(command), 'utf8')
    const size = this.options.chunkBytes ?? reply.length
    for (let at = 0; at < reply.length; at += size) {
      socket.write(reply.subarray(at, at + size))
      if (size < reply.length) await new Promise((r) => setTimeout(r, 15))
    }
  }
}
